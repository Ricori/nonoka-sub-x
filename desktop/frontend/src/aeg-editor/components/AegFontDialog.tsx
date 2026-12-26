import { useState } from "react";
import type { AegFontChoice } from "../aegFont.ts";

/** 首段字体/字号表单原型；首版隐藏，Ticket 23 完整复刻 f437ba4 的系统字体选择器。 */
export function AegFontDialog({ initial, onApply, onCancel }: {
  initial: AegFontChoice;
  onApply(choice: AegFontChoice): void;
  onCancel(): void;
}) {
  const [face, setFace] = useState(initial.face);
  const [size, setSize] = useState(String(initial.size));
  const [error, setError] = useState("");
  const confirm = () => {
    const parsed = Number(size);
    if (!face.trim() || /[{}\\\r\n]/.test(face) || !Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
      setError("请输入有效字体名称和 1–1000 的整数字号");
      return;
    }
    onApply({ ...initial, face: face.trim(), size: parsed });
  };

  return <div className="modal aeg-font-modal" onMouseDown={event => { if (event.target === event.currentTarget) onCancel(); }}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); } }}>
    <div className="box" role="dialog" aria-modal="true" aria-labelledby="aeg-font-title">
      <h3 id="aeg-font-title">字体与字号</h3>
      <label>字体名称 <input autoFocus value={face} onChange={event => setFace(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); confirm(); } }} /></label>
      <label>字号 <input type="number" min="1" max="1000" step="1" value={size}
        onChange={event => setSize(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); confirm(); } }} /></label>
      {error && <p className="aeg-font-error" role="alert">{error}</p>}
      <div className="foot">
        <button type="button" className="btn" onClick={onCancel}>取消</button>
        <button type="button" className="btn primary" onClick={confirm}>确定</button>
      </div>
    </div>
  </div>;
}
