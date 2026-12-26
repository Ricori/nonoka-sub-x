import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CustomSelect, type SelectOption } from "../../components/CustomSelect.tsx";
import { floatingMenuPosition, type FloatingMenuPosition } from "../../components/floatingMenuPosition.ts";
import type { SharedAssEvent, SharedSubtitleDocument } from "../../subtitles/sharedDocument.ts";
import {
  aegEventCharacterCount, aegEventDuration, aegEventMetadataChoices, aegTimeInputKeyAction,
  findAegDefinedStyleName,
  applyAegTimePaste, normalizeAegEventIntegerInput, type AegEventField,
} from "../aegEventFields.ts";
import { copyAegTimeToClipboard, showAegTimeContextMenu } from "../aegTimeContextMenu.ts";
import { aegCharacterOptionsStore } from "../aegCharacterOptions.ts";
import { docStore } from "../store/docStore.ts";

function Field({ label, shortLabel = label, field, value, onEdit, className = "", choices, disabled = false, tooltip,
  ariaLabel, placeholder, hideLabel = false,
}: {
  label: string; shortLabel?: string; field: AegEventField; value: string;
  onEdit(field: AegEventField, value: string): boolean; className?: string; choices?: readonly string[];
  disabled?: boolean; tooltip?: string; ariaLabel?: string; placeholder?: string; hideLabel?: boolean;
}) {
  const [draft, setDraft] = useState(value);
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(0);
  const [popupPosition, setPopupPosition] = useState<FloatingMenuPosition | null>(null);
  const cancelBlurCommit = useRef(false);
  const lastSubmittedValue = useRef(value);
  const inputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  useEffect(() => { setDraft(value); lastSubmittedValue.current = value; }, [value]);
  useEffect(() => {
    if (!open) return;
    const activeOption = popupRef.current?.querySelector<HTMLElement>(`[data-index="${highlighted}"]`);
    activeOption?.scrollIntoView?.({ block: "nearest" });
  }, [highlighted, open]);
  useEffect(() => {
    if (!open) return;
    const closeOnScroll = (event: Event) => {
      if (event.target instanceof Node && popupRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const close = () => setOpen(false);
    window.addEventListener("scroll", closeOnScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", closeOnScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);
  const commit = () => {
    if (cancelBlurCommit.current) { cancelBlurCommit.current = false; return; }
    if (disabled || draft === value || draft === lastSubmittedValue.current) return;
    if (field === "layer" || field.startsWith("margin")) {
      const normalized = normalizeAegEventIntegerInput(field, draft);
      if (normalized === null) { setDraft(value); return; }
      if (!onEdit(field, normalized)) setDraft(value);
      else lastSubmittedValue.current = draft;
      return;
    }
    if (!onEdit(field, draft)) setDraft(value);
  };
  const submitTimeEdit = (next: string): boolean => {
    if (!onEdit(field, next)) return false;
    lastSubmittedValue.current = next;
    return true;
  };
  const copyTime = (event: { preventDefault(): void }) => {
    event.preventDefault();
    void copyAegTimeToClipboard(draft);
  };
  const pasteTime = (pasted: string) => applyAegTimePaste(
    pasted,
    accepted => submitTimeEdit(accepted),
    accepted => {
      setDraft(accepted);
      inputRef.current?.setSelectionRange(0, accepted.length);
    },
    () => setDraft(value),
  );
  const showTimeContextMenu = (event: React.MouseEvent<HTMLInputElement>) => {
    if (timeField) showAegTimeContextMenu(event, event.currentTarget, draft, pasted => { pasteTime(pasted); });
  };
  const change = (next: string) => {
    setDraft(next);
    if (disabled || (field !== "layer" && !field.startsWith("margin"))) return;
    const normalized = normalizeAegEventIntegerInput(field, next);
    if (normalized === null) return;
    if (!onEdit(field, normalized)) setDraft(value);
    else lastSubmittedValue.current = next;
  };
  const showHistory = () => {
    if (!choices?.length || !inputRef.current) return;
    const rect = inputRef.current.getBoundingClientRect();
    setPopupPosition(floatingMenuPosition(rect, { width: window.innerWidth, height: window.innerHeight }, {
      itemCount: choices.length, maxHeight: 200,
    }));
    setHighlighted(Math.max(0, choices.indexOf(draft)));
    setOpen(true);
  };
  const chooseHistory = (next: string) => {
    setOpen(false);
    setDraft(next);
    if (next !== value && !onEdit(field, next)) setDraft(value);
    inputRef.current?.focus();
  };
  const numericLayer = field === "layer";
  const numericMargin = field.startsWith("margin");
  const timeField = field === "start" || field === "end" || field === "duration";
  return <div className={"aeg-event-field " + className}>
    {!hideLabel && <span>{shortLabel}</span>}
    <div className={choices ? `aeg-event-combo${open ? " open" : ""}` : "aeg-event-input"}>
    <input ref={inputRef} aria-label={ariaLabel ?? label} placeholder={placeholder} title={tooltip} type={numericLayer ? "number" : "text"}
      data-aeg-time-field={timeField ? field : undefined}
      min={numericLayer ? 0 : undefined} max={numericLayer ? 2147483647 : undefined} step={numericLayer ? 1 : undefined}
      maxLength={numericMargin ? 5 : undefined} inputMode={numericMargin ? "decimal" : undefined} disabled={disabled}
      role={choices ? "combobox" : undefined}
      aria-expanded={open} aria-controls={choices && open ? listId : undefined}
      aria-haspopup={choices ? "listbox" : undefined}
      aria-autocomplete={choices ? "none" : undefined}
      aria-activedescendant={choices && open && choices.length ? `${listId}-option-${highlighted}` : undefined}
      value={draft} onChange={event => change(event.target.value)}
      onBlur={() => { setOpen(false); if (!timeField) commit(); }}
      onCopy={event => { if (timeField) copyTime(event); }}
      onCut={event => { if (timeField) copyTime(event); }}
      onPaste={event => {
        if (!timeField) return;
        event.preventDefault();
        pasteTime(event.clipboardData.getData("text"));
      }}
      onContextMenu={showTimeContextMenu}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
          event.stopPropagation();
          return;
        }
        if (choices?.length && (event.key === "ArrowDown" || (open && event.key === "ArrowUp"))) {
          event.preventDefault();
          if (!open) showHistory();
          else setHighlighted(index => (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
          return;
        }
        if (open && event.key === "Enter" && choices?.length) {
          event.preventDefault();
          chooseHistory(choices[highlighted]);
          return;
        }
        if (open && event.key === "Escape") { event.preventDefault(); setOpen(false); return; }
        if (timeField) {
          const action = aegTimeInputKeyAction(draft, event.currentTarget.selectionStart ?? 0, event.key, {
            ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey,
          });
          if (action.type === "copy") {
            copyTime(event);
            return;
          }
          if (action.type === "commit") {
            event.preventDefault();
            submitTimeEdit(draft);
            return;
          }
          if (action.type === "overwrite") {
            event.preventDefault();
            if (action.value !== draft) {
              if (!submitTimeEdit(action.value)) { setDraft(value); return; }
              setDraft(action.value);
            }
            const input = event.currentTarget;
            queueMicrotask(() => input.setSelectionRange(action.caret, action.caret));
            return;
          }
          if (action.type === "block") { event.preventDefault(); return; }
        }
        if (event.key === "Enter" && !timeField) event.currentTarget.blur();
        if (event.key === "Escape") { cancelBlurCommit.current = true; setDraft(value); event.currentTarget.blur(); }
      }} />
    {choices && <button type="button" className="aeg-event-combo-toggle" aria-label={`${ariaLabel ?? label} 历史值`}
      aria-expanded={open} disabled={disabled || !choices.length}
      onMouseDown={event => event.preventDefault()} title={`${ariaLabel ?? label} 历史值`}
      onClick={() => {
        if (open) setOpen(false);
        else showHistory();
        inputRef.current?.focus();
      }}>
      <svg className="custom-select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
    </button>}
    </div>
    {choices && open && popupPosition && createPortal(<div ref={popupRef} id={listId} role="listbox"
      className="custom-select-menu aeg-event-history" aria-label={`${ariaLabel ?? label} 历史值`}
      data-side={popupPosition.side}
      style={{ left: popupPosition.left, top: popupPosition.top, bottom: popupPosition.bottom,
        width: popupPosition.width, maxHeight: popupPosition.maxHeight }}>
      {choices.map((choice, index) => <button type="button" key={choice} role="option"
        id={`${listId}-option-${index}`}
        aria-selected={choice === draft} className={`custom-select-option ${index === highlighted ? "active" : ""} ${choice === draft ? "selected" : ""}`.trim()}
        data-index={index} onPointerEnter={() => setHighlighted(index)}
        onMouseDown={event => event.preventDefault()} onClick={() => chooseHistory(choice)}>
        <span>{choice}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8 3 3 6-6" /></svg>
      </button>)}
    </div>, document.body)}
  </div>;
}

/** 仅负责 Aeg 编辑框控件。批量语义与验证位于公开文档命令。 */
export function AegEventForm({ document, active, text, onEdit, onEditStyle, canEditStyle, formatActions }: {
  document: SharedSubtitleDocument; active: SharedAssEvent | null; text: string;
  onEdit(field: AegEventField, value: string): boolean;
  onEditStyle(): void;
  canEditStyle: boolean;
  formatActions?: ReactNode;
}) {
  const characterOptions = aegCharacterOptionsStore.use(state => state);
  const documentVersion = docStore.use(state => state.version);
  // Text 草稿逐字重渲染时不要反复扫描/排序整份 Events。
  const metadataChoices = useMemo(() => ({
    name: aegEventMetadataChoices(document, "name"),
    effect: aegEventMetadataChoices(document, "effect"),
  }), [document, documentVersion]);
  const disabled = !active;
  const styles = document.styles.map(style => style.fields.name).filter(Boolean);
  const activeStyleName = active ? findAegDefinedStyleName(styles, active.fields.style) : undefined;
  const activeStyleDefined = activeStyleName !== undefined;
  const styleOptions: SelectOption<string>[] = styles.map(name => ({ value: name, label: name }));
  const unresolvedStyleHelp = active && !activeStyleDefined
    ? `引用的样式“${active.fields.style || "（未定义）"}”没有对应定义；选择已定义样式后可编辑。`
    : undefined;
  const characterCount = aegEventCharacterCount(text, characterOptions);
  return <div className="aeg-event-form" aria-label="字幕事件元数据与时间">
    <div className="aeg-event-form-row aeg-event-metadata-row">
      <label className="aeg-event-comment"><input type="checkbox" checked={active?.kind === "Comment"} disabled={disabled}
        onChange={event => onEdit("comment", String(event.target.checked))} />注释</label>
      <div className="aeg-event-style">
        <CustomSelect compact className="aeg-event-style-select" ariaLabel="样式" emptyLabel="" value={activeStyleName ?? ""}
          options={styleOptions} disabled={disabled || !styles.length}
          onChange={value => { if (value) onEdit("style", value); }} />
      </div>
      <button className="btn aeg-event-edit-style" type="button" disabled={!canEditStyle || !activeStyleDefined}
        aria-label={unresolvedStyleHelp ? `编辑样式；${unresolvedStyleHelp}` : "编辑样式"}
        title={unresolvedStyleHelp ?? "编辑样式"} onClick={onEditStyle}>编辑</button>
      <Field label="说话人" ariaLabel="说话人" placeholder="说话人" field="name" value={active?.fields.name ?? ""}
        onEdit={onEdit} disabled={disabled} hideLabel className="aeg-event-wide aeg-event-actor" choices={metadataChoices.name} />
      <Field label="特效" ariaLabel="特效" placeholder="特效" field="effect" value={active?.fields.effect ?? ""}
        onEdit={onEdit} disabled={disabled} hideLabel className="aeg-event-wide aeg-event-effect" choices={metadataChoices.effect} />
      <output className={"aeg-event-count" + (characterOptions.limit > 0 && characterCount > characterOptions.limit ? " over-limit" : "")}
        aria-label="最长可见字幕行字符数" title={`最长可见字幕行字符数；当前上限 ${characterOptions.limit || "关闭"}`}>{characterCount}</output>
    </div>
    <div className="aeg-event-form-row aeg-event-time-tools-row">
      <div className="aeg-event-timing-fields" role="group" aria-label="层、时间与边距">
        <Field label="层" ariaLabel="层" field="layer" value={active?.fields.layer ?? "0"} onEdit={onEdit} disabled={disabled}
          tooltip="层" hideLabel className="aeg-event-layer" />
        <Field label="开始时间" ariaLabel="开始时间" field="start" value={active?.fields.start ?? "0:00:00.00"} onEdit={onEdit}
          disabled={disabled} tooltip="开始时间" hideLabel className="aeg-event-time" />
        <Field label="结束时间" ariaLabel="结束时间" field="end" value={active?.fields.end ?? "0:00:00.00"} onEdit={onEdit}
          disabled={disabled} tooltip="结束时间" hideLabel className="aeg-event-time" />
        <Field label="时长" ariaLabel="时长" field="duration" value={active ? aegEventDuration(active) : "0:00:00.00"}
          onEdit={onEdit} disabled={disabled} tooltip="时长" hideLabel className="aeg-event-time" />
        <Field label="左边距" ariaLabel="左边距" shortLabel="L" field="marginl" value={active?.fields.marginl ?? "0"} onEdit={onEdit}
          disabled={disabled} tooltip="左边距（0 = 使用样式默认值）" hideLabel className="aeg-event-margin" />
        <Field label="右边距" ariaLabel="右边距" shortLabel="R" field="marginr" value={active?.fields.marginr ?? "0"} onEdit={onEdit}
          disabled={disabled} tooltip="右边距（0 = 使用样式默认值）" hideLabel className="aeg-event-margin" />
        <Field label="垂直边距" ariaLabel="垂直边距" shortLabel="V" field="marginv" value={active?.fields.marginv ?? "0"} onEdit={onEdit}
          disabled={disabled} tooltip="垂直边距（0 = 使用样式默认值）" hideLabel className="aeg-event-margin" />
      </div>
      <div className="aeg-event-format-tools">
        {formatActions}
        <span className="aeg-event-mode" title="没有加载时间码时，Aeg 3.4.2 也禁用帧模式">● 时间&nbsp;&nbsp;○ 帧</span>
      </div>
    </div>
    {disabled && <div className="aeg-event-form-empty">请选择字幕表行</div>}
  </div>;
}
