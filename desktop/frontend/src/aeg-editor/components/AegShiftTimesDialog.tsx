import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import {
  aegTimeInputKeyAction, aegTimePasteValue, applyAegTimePaste,
} from "../aegEventFields.ts";
import { copyAegTimeToClipboard, showAegTimeContextMenu } from "../aegTimeContextMenu.ts";
import {
  aegShiftFrameTableAvailable, aegShiftHistoryLabel, loadAegShiftHistoryPreferences,
  type AegShiftHistoryEntry, type AegShiftTimesOptions, type AegShiftTimesPreferences,
} from "../aegShiftTimes.ts";

export type AegShiftTimesDialogApplyResult =
  | { status: "applied" | "no-op" }
  | { status: "error"; message: string };

export interface AegShiftTimesDialogProps {
  preferences: AegShiftTimesPreferences;
  history: readonly AegShiftHistoryEntry[];
  hasSelection: boolean;
  frameTimes: readonly number[] | null;
  filename: string;
  onPreferencesPersist(preferences: AegShiftTimesPreferences): void;
  onClearHistory(): boolean;
  onApply(options: AegShiftTimesOptions): AegShiftTimesDialogApplyResult | Promise<AegShiftTimesDialogApplyResult>;
  onClose(): void;
  onHelp(): void;
}

function availablePreferences(
  preferences: AegShiftTimesPreferences,
  hasSelection: boolean,
  hasFrameTable: boolean,
): AegShiftTimesPreferences {
  return {
    ...preferences,
    unit: hasFrameTable ? preferences.unit : "time",
    scope: hasSelection ? preferences.scope : "all",
  };
}

function AegShiftTimeInput({ value, disabled, onChange, onEnter }: {
  value: string;
  disabled: boolean;
  onChange(value: string): void;
  onEnter(): void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const editHistoryRef = useRef<{ undo: string[]; redo: string[] }>({ undo: [], redo: [] });
  const expectedValueRef = useRef(value);
  useEffect(() => {
    if (expectedValueRef.current !== value) {
      expectedValueRef.current = value;
      editHistoryRef.current.undo.length = 0;
      editHistoryRef.current.redo.length = 0;
    }
  }, [value]);
  const changeValue = (next: string) => {
    if (next === value) return;
    editHistoryRef.current.undo.push(value);
    editHistoryRef.current.redo.length = 0;
    expectedValueRef.current = next;
    onChange(next);
  };
  const copy = (event: { preventDefault(): void }) => {
    event.preventDefault();
    void copyAegTimeToClipboard(value);
  };
  const paste = (incoming: string) => applyAegTimePaste(
    incoming,
    accepted => { changeValue(accepted); return true; },
    accepted => inputRef.current?.setSelectionRange(0, accepted.length),
  );
  const onContextMenu = (event: MouseEvent<HTMLInputElement>) => {
    showAegTimeContextMenu(event, event.currentTarget, value, accepted => { paste(accepted); });
  };

  return <input ref={inputRef} type="text" aria-label="时间" title="输入 h:mm:ss.cs 时间"
    data-aeg-time-field="shift" data-testid="aeg-shift-time-input" autoComplete="off"
    disabled={disabled} value={value}
    onChange={event => {
      const accepted = aegTimePasteValue(event.target.value);
      if (accepted !== null) onChange(accepted);
    }}
    onCopy={copy} onCut={copy}
    onPaste={event => { event.preventDefault(); paste(event.clipboardData.getData("text")); }}
    onContextMenu={onContextMenu}
    onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && ["z", "y"].includes(event.key.toLowerCase())) {
        event.preventDefault();
        event.stopPropagation();
        const history = editHistoryRef.current;
        const redo = event.key.toLowerCase() === "y" || event.shiftKey;
        const next = (redo ? history.redo : history.undo).pop();
        if (next !== undefined) {
          (redo ? history.undo : history.redo).push(value);
          expectedValueRef.current = next;
          onChange(next);
        }
        return;
      }
      const action = aegTimeInputKeyAction(value, event.currentTarget.selectionStart ?? 0, event.key, {
        ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey,
      });
      if (action.type === "copy") { copy(event); return; }
      if (action.type === "commit") { event.preventDefault(); onEnter(); return; }
      if (action.type === "overwrite") {
        event.preventDefault();
        changeValue(action.value);
        const input = event.currentTarget;
        queueMicrotask(() => input.setSelectionRange(action.caret, action.caret));
        return;
      }
      if (action.type === "block") event.preventDefault();
    }} />;
}

export function AegShiftTimesDialog({
  preferences, history, hasSelection, frameTimes, filename,
  onPreferencesPersist, onClearHistory, onApply, onClose, onHelp,
}: AegShiftTimesDialogProps) {
  const hasFrameTable = aegShiftFrameTableAvailable(frameTimes);
  const [draft, setDraft] = useState(() => availablePreferences(preferences, hasSelection, hasFrameTable));
  const options = availablePreferences(draft, hasSelection, hasFrameTable);
  const [visibleHistory, setVisibleHistory] = useState(history);
  const [selectedHistoryIndex, setSelectedHistoryIndex] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const firstFocusRef = useRef<HTMLInputElement>(null);
  const draftRef = useRef(options);
  const persistRef = useRef(onPreferencesPersist);
  const closeRef = useRef(onClose);
  const closedRef = useRef(false);
  draftRef.current = options;
  persistRef.current = onPreferencesPersist;
  closeRef.current = onClose;

  useEffect(() => {
    setDraft(current => availablePreferences(current, hasSelection, hasFrameTable));
  }, [hasSelection, hasFrameTable]);
  useEffect(() => {
    setVisibleHistory(history);
  }, [history]);
  useEffect(() => {
    firstFocusRef.current?.focus();
  }, []);
  useEffect(() => () => {
    if (!closedRef.current) persistRef.current(draftRef.current);
  }, []);

  const update = <K extends keyof AegShiftTimesPreferences>(key: K, value: AegShiftTimesPreferences[K]) => {
    setDraft(current => availablePreferences({ ...current, [key]: value }, hasSelection, hasFrameTable));
    setMessage("");
  };
  const close = () => {
    if (closedRef.current) return;
    closedRef.current = true;
    persistRef.current(options);
    closeRef.current();
  };
  const submit = async (event?: FormEvent | KeyboardEvent) => {
    event?.preventDefault();
    setMessage("");
    try {
      const result = await onApply(options);
      if (result.status === "error") setMessage(result.message);
      else close();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "平移时间失败");
    }
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  const clearHistory = () => {
    setMessage("");
    const saved = onClearHistory();
    setVisibleHistory([]);
    setSelectedHistoryIndex(null);
    if (!saved) setMessage("历史记录已在当前窗口清空，但无法写入本地存储。");
  };
  const loadHistoryEntry = (index: number) => {
    const entry = visibleHistory[index];
    if (!entry) return;
    setSelectedHistoryIndex(index);
    setDraft(current => loadAegShiftHistoryPreferences(current, entry, { hasSelection, hasFrameTable }));
    setMessage("");
  };

  return <section className="aeg-shift-times-dialog" role="dialog" aria-modal="false"
    aria-labelledby="aeg-shift-times-title" onKeyDown={handleKeyDown}>
    <header className="aeg-shift-times-header">
      <h2 id="aeg-shift-times-title">平移时间</h2>
      <button type="button" className="x-close" aria-label="关闭时间平移窗口" onClick={close}>×</button>
    </header>
    <form className="aeg-shift-times-body" onSubmit={event => { void submit(event); }}>
      <div className="aeg-shift-times-panels">
        <div className="aeg-shift-times-left">
          <fieldset className="aeg-shift-times-group aeg-shift-times-amount">
            <legend>平移方式</legend>
            <div className="aeg-shift-times-amount-grid">
              <label>
                <input ref={firstFocusRef} type="radio" name="aeg-shift-unit" value="time"
                  checked={options.unit === "time"} autoFocus onChange={() => update("unit", "time")} />
                <span>时间：</span>
              </label>
              <AegShiftTimeInput value={options.amount} disabled={options.unit !== "time"}
                onChange={value => update("amount", value)} onEnter={() => { void submit(); }} />
              <label>
                <input type="radio" name="aeg-shift-unit" value="frames" disabled={!hasFrameTable}
                  checked={options.unit === "frames"} onChange={() => update("unit", "frames")} />
                <span>帧：</span>
              </label>
              <input type="text" aria-label="帧数" title="输入要平移的帧数" data-testid="aeg-shift-frame-input"
                inputMode="numeric" autoComplete="off" value={options.frameAmount}
                disabled={!hasFrameTable || options.unit !== "frames"}
                onChange={event => update("frameAmount", event.target.value)}
                onKeyDown={event => { if (event.key === "Enter") void submit(event); }} />
            </div>
            <div className="aeg-shift-times-direction" role="group" aria-label="方向">
              <label><input type="radio" name="aeg-shift-direction" value="forward"
                checked={options.direction === "forward"} onChange={() => update("direction", "forward")} /><span>延后</span></label>
              <label><input type="radio" name="aeg-shift-direction" value="backward"
                checked={options.direction === "backward"} onChange={() => update("direction", "backward")} /><span>提前</span></label>
            </div>
          </fieldset>
          <fieldset className="aeg-shift-times-group aeg-shift-times-radio-group">
            <legend>影响行</legend>
            <label><input type="radio" name="aeg-shift-scope" value="all" checked={options.scope === "all"}
              onChange={() => update("scope", "all")} /><span>全部行</span></label>
            <label><input type="radio" name="aeg-shift-scope" value="selected" disabled={!hasSelection}
              checked={options.scope === "selected"} onChange={() => update("scope", "selected")} /><span>所选行</span></label>
            <label><input type="radio" name="aeg-shift-scope" value="onward" disabled={!hasSelection}
              checked={options.scope === "onward"} onChange={() => update("scope", "onward")} /><span>从选择行向后</span></label>
          </fieldset>
          <fieldset className="aeg-shift-times-group aeg-shift-times-radio-group">
            <legend>时间字段</legend>
            <label><input type="radio" name="aeg-shift-fields" value="both" checked={options.fields === "both"}
              onChange={() => update("fields", "both")} /><span>开始和结束时间</span></label>
            <label><input type="radio" name="aeg-shift-fields" value="start" checked={options.fields === "start"}
              onChange={() => update("fields", "start")} /><span>仅开始时间</span></label>
            <label><input type="radio" name="aeg-shift-fields" value="end" checked={options.fields === "end"}
              onChange={() => update("fields", "end")} /><span>仅结束时间</span></label>
          </fieldset>
        </div>
        <fieldset className="aeg-shift-times-group aeg-shift-times-history">
          <legend>从历史记录载入</legend>
          <div className="aeg-shift-history-list" role="listbox" aria-label="平移历史记录" aria-describedby="aeg-shift-history-hint">
            {visibleHistory.map((entry, index) => <button type="button" role="option" key={`${entry.filename}-${index}`}
              aria-selected={selectedHistoryIndex === index} className={selectedHistoryIndex === index ? "active" : ""}
              onClick={() => setSelectedHistoryIndex(index)} onDoubleClick={() => loadHistoryEntry(index)}>
              {aegShiftHistoryLabel(entry)}
            </button>)}
            {!visibleHistory.length && <span className="aeg-shift-history-empty">暂无历史记录</span>}
          </div>
          <span className="aeg-shift-history-hint" id="aeg-shift-history-hint">双击记录可载入参数，不会立即平移。</span>
          <button type="button" className="btn aeg-shift-history-clear" onClick={clearHistory}>清空</button>
        </fieldset>
      </div>
      <p className="aeg-shift-times-status" role="status" aria-live="polite">{message}</p>
      <footer className="aeg-shift-times-actions">
        <span>{filename}</span>
        <div>
          <button type="submit" className="btn primary">确定</button>
          <button type="button" className="btn" onClick={close}>取消</button>
          <button type="button" className="btn quiet" onClick={onHelp}>帮助</button>
        </div>
      </footer>
    </form>
  </section>;
}
