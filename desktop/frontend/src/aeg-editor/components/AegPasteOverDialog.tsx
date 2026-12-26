import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AEG_PASTE_OVER_FIELDS, type AegPasteOverFieldKey } from "../aegGrid.ts";

const fieldIndex = (key: AegPasteOverFieldKey) => AEG_PASTE_OVER_FIELDS.findIndex(field => field.key === key);

export function AegPasteOverDialog({ initial, returnFocusRef, onConfirm, onCancel }: {
  initial: readonly boolean[];
  returnFocusRef: RefObject<HTMLElement | null>;
  onConfirm(options: boolean[]): void;
  onCancel(): void;
}) {
  const [options, setOptions] = useState(() => AEG_PASTE_OVER_FIELDS.map((_, index) => initial[index] === true));
  const dialogRef = useRef<HTMLDialogElement>(null);
  const priorFocus = useRef<HTMLElement | null>(null);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;

  useLayoutEffect(() => {
    priorFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      const target = priorFocus.current?.isConnected ? priorFocus.current : returnFocusRef.current;
      target?.focus();
    };
  }, [returnFocusRef]);

  const setGroup = (indexes: readonly number[]) => setOptions(AEG_PASTE_OVER_FIELDS.map((_, index) => indexes.includes(index)));

  return <dialog ref={dialogRef} className="aeg-paste-over-dialog"
    aria-labelledby="aeg-paste-over-title"
    onCancel={event => { event.preventDefault(); cancelRef.current(); }}
    onClick={event => { if (event.target === event.currentTarget) cancelRef.current(); }}>
    <section className="box">
      <h3 id="aeg-paste-over-title">选择性粘贴</h3>
      <p>选择要从剪贴板覆盖到字幕表的字段。</p>
      <div className="aeg-paste-over-quick-actions">
        <button type="button" onClick={() => setGroup(AEG_PASTE_OVER_FIELDS.map((_, index) => index))}>全选</button>
        <button type="button" onClick={() => setGroup([])}>全不选</button>
        <button type="button" onClick={() => setGroup([fieldIndex("start"), fieldIndex("end")])}>时间</button>
        <button type="button" onClick={() => setGroup([fieldIndex("text")])}>文本</button>
      </div>
      <div className="aeg-paste-over-fields">
        {AEG_PASTE_OVER_FIELDS.map((field, index) => <label key={field.key}>
          <input type="checkbox" autoFocus={index === 0} checked={options[index]}
            onChange={event => setOptions(current => current.map((value, fieldPosition) => fieldPosition === index ? event.target.checked : value))} />
          <span>{field.label}</span>
        </label>)}
      </div>
      <div className="foot">
        <button type="button" className="btn" onClick={onCancel}>取消</button>
        <button type="button" className="btn primary" onClick={() => onConfirm(options)}>确定</button>
      </div>
    </section>
  </dialog>;
}
