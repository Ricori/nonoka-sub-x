import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { AegFindReplaceOptions } from "../aegFindReplace.ts";

const fields: ReadonlyArray<{ value: AegFindReplaceOptions["field"]; label: string }> = [
  { value: "text", label: "文本" },
  { value: "style", label: "样式" },
  { value: "actor", label: "说话人" },
  { value: "effect", label: "特效" },
];
const limits: ReadonlyArray<{ value: AegFindReplaceOptions["limitTo"]; label: string }> = [
  { value: "all", label: "所有行" },
  { value: "selected", label: "所选行" },
];

function EditableHistoryCombo({ id, label, value, history, inputRef, onChange, onEnter }: {
  id: string;
  label: string;
  value: string;
  history: readonly string[];
  inputRef: RefObject<HTMLInputElement | null>;
  onChange(value: string): void;
  onEnter(): void;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [popupPosition, setPopupPosition] = useState<{ left: number; top: number; width: number } | null>(null);
  const comboRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    const closeOnPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (comboRef.current?.contains(event.target) || popupRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const closeOnScroll = (event: Event) => {
      if (event.target instanceof Node && popupRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const close = () => setOpen(false);
    document.addEventListener("pointerdown", closeOnPointerDown);
    window.addEventListener("scroll", closeOnScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointerDown);
      window.removeEventListener("scroll", closeOnScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    document.getElementById(`${listId}-option-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, listId, open]);

  const openHistory = (direction: 1 | -1 = 1) => {
    if (!history.length) return;
    inputRef.current?.focus({ preventScroll: true });
    const rect = inputRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPopupPosition({ left: rect.left, top: rect.bottom + 2, width: rect.width });
    const currentIndex = history.indexOf(value);
    setActiveIndex(currentIndex >= 0 ? currentIndex : direction > 0 ? 0 : history.length - 1);
    setOpen(true);
  };

  const chooseHistory = (next: string) => {
    onChange(next);
    setOpen(false);
    inputRef.current?.focus();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (history.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      event.stopPropagation();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      if (!open) {
        openHistory(direction);
      } else {
        setActiveIndex(index => (index + direction + history.length) % history.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (open && history[activeIndex] !== undefined) chooseHistory(history[activeIndex]);
      else onEnter();
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  };

  const toggleLabel = `${open ? "收起" : "展开"}${label}历史`;
  return <div ref={comboRef} className="aeg-event-combo aeg-find-replace-history-control">
    <input id={id} ref={inputRef} type="text" role="combobox" aria-autocomplete="none"
      aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-activedescendant={open ? `${listId}-option-${activeIndex}` : undefined}
      value={value} autoComplete="off" onChange={event => onChange(event.target.value)} onKeyDown={handleKeyDown}
      onBlur={() => setOpen(false)} />
    <button type="button" className="aeg-event-combo-toggle" aria-label={toggleLabel} title={toggleLabel}
      aria-expanded={open} disabled={!history.length}
      onMouseDown={event => event.preventDefault()}
      onClick={() => open ? setOpen(false) : openHistory()}>
      <span aria-hidden="true">▾</span>
    </button>
    {open && popupPosition && createPortal(<div ref={popupRef} id={listId} role="listbox"
      aria-label={`${label}历史`} className="aeg-event-history"
      style={{ left: popupPosition.left, top: popupPosition.top, width: popupPosition.width }}>
      {history.map((item, index) => <button type="button" key={`${index}:${item}`} role="option"
        id={`${listId}-option-${index}`} aria-selected={index === activeIndex}
        className={index === activeIndex ? "active" : ""} tabIndex={-1}
        onMouseDown={event => event.preventDefault()} onClick={() => chooseHistory(item)}>{item}</button>)}
    </div>, document.body)}
  </div>;
}

export function AegFindReplaceDialog({
  mode, options, onOptionsChange, findHistory, replaceHistory, message,
  onAction, onClose,
}: {
  mode: "find" | "replace";
  options: AegFindReplaceOptions;
  onOptionsChange(options: AegFindReplaceOptions): void;
  findHistory: readonly string[];
  replaceHistory: readonly string[];
  message: string;
  onAction(action: "find-next" | "replace-next" | "replace-all"): void;
  onClose(): void;
}) {
  const findRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);
  const findInputID = useId();
  const replaceInputID = useId();
  const update = <K extends keyof AegFindReplaceOptions>(key: K, value: AegFindReplaceOptions[K]) =>
    onOptionsChange({ ...options, [key]: value });

  useEffect(() => {
    findRef.current?.focus();
    findRef.current?.select();
  }, [mode]);

  const submitFind = () => onAction("find-next");
  const onDialogKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  return <section className="aeg-find-replace-dialog" role="dialog" aria-modal="false"
    aria-labelledby="aeg-find-replace-title" onKeyDown={onDialogKeyDown}>
    <header className="aeg-find-replace-header">
      <h3 id="aeg-find-replace-title">{mode === "find" ? "查找" : "替换"}</h3>
      <button type="button" className="x-close" aria-label="关闭查找窗口" onClick={onClose}>×</button>
    </header>
    <div className="aeg-find-replace-main">
      <div className="aeg-find-replace-primary">
        <div className="aeg-find-replace-inputs">
          <div className="aeg-find-replace-row">
            <label htmlFor={findInputID}>查找目标：</label>
            <EditableHistoryCombo id={findInputID} label="查找" value={options.find} history={findHistory} inputRef={findRef}
              onChange={value => update("find", value)} onEnter={submitFind} />
          </div>
          {mode === "replace" && <div className="aeg-find-replace-row">
            <label htmlFor={replaceInputID}>替换为：</label>
            <EditableHistoryCombo id={replaceInputID} label="替换" value={options.replace} history={replaceHistory} inputRef={replaceRef}
              onChange={value => update("replace", value)} onEnter={() => onAction("replace-next")} />
          </div>}
        </div>
        <div className="aeg-find-replace-flags">
          <label><input type="checkbox" checked={options.matchCase} onChange={event => update("matchCase", event.target.checked)} /><span>区分大小写</span></label>
          <label><input type="checkbox" checked={options.useRegex} onChange={event => update("useRegex", event.target.checked)} /><span>使用正则表达式</span></label>
          <label><input type="checkbox" checked={options.ignoreComments} onChange={event => update("ignoreComments", event.target.checked)} /><span>忽略注释</span></label>
          <label><input type="checkbox" checked={options.skipTags} disabled={options.field !== "text"}
            onChange={event => update("skipTags", event.target.checked)} /><span>忽略特效标签</span></label>
        </div>
      </div>
      <div className="aeg-find-replace-actions">
        <button type="button" className="btn primary" onClick={submitFind}>查找下一个</button>
        {mode === "replace" && <>
          <button type="button" className="btn" onClick={() => onAction("replace-next")}>替换下一个</button>
          <button type="button" className="btn" onClick={() => onAction("replace-all")}>替换全部</button>
        </>}
        <button type="button" className="btn quiet" onClick={onClose}>取消</button>
      </div>
    </div>
    <div className="aeg-find-replace-filters">
      <fieldset className="aeg-find-replace-choice">
        <legend>搜索字段</legend>
        <div className="aeg-find-replace-choices">
          {fields.map(field => <label key={field.value}>
            <input type="radio" name="aeg-find-replace-field" value={field.value} checked={options.field === field.value}
              onChange={event => update("field", event.target.value as AegFindReplaceOptions["field"])} />
            <span>{field.label}</span>
          </label>)}
        </div>
      </fieldset>
      <fieldset className="aeg-find-replace-choice">
        <legend>范围</legend>
        <div className="aeg-find-replace-choices">
          {limits.map(limit => <label key={limit.value}>
            <input type="radio" name="aeg-find-replace-limit" value={limit.value} checked={options.limitTo === limit.value}
              onChange={event => update("limitTo", event.target.value as AegFindReplaceOptions["limitTo"])} />
            <span>{limit.label}</span>
          </label>)}
        </div>
      </fieldset>
    </div>
    <p className="aeg-find-replace-status" role="status" aria-live="polite">{message}</p>
  </section>;
}
