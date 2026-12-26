import { aegSourceReferenceContent, type AegSourceReference } from "../aegSourceReference.ts";

interface AegSourceReferencePanelProps {
  source: AegSourceReference | null;
  open: boolean;
  onToggle: () => void;
  title?: string;
}

/** 显示活动 ASS Event 对应的只读原文参考及其轻量置信状态。 */
export function AegSourceReferencePanel({
  source, open, onToggle, title = "原文参考",
}: AegSourceReferencePanelProps) {
  return (
    <div className={"aeg-source" + (open ? "" : " collapsed")}>
      <div className="aeg-source-head">
        <span>{title}</span>
        {source?.lowConfidence && <span className="aeg-low-confidence" title="识别结果仍需校对">低置信</span>}
        <button type="button" aria-expanded={open} aria-controls="aeg-source-content"
          onClick={onToggle}>{open ? "折叠" : "展开"}</button>
      </div>
      <pre id="aeg-source-content" hidden={!open}>{aegSourceReferenceContent(source)}</pre>
    </div>
  );
}
