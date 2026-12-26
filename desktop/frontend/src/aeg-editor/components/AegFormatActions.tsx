type AegStyleTag = "b" | "i" | "u" | "s";

export function AegFormatActions({ active, onToggle }: {
  active: boolean;
  onToggle(tag: AegStyleTag): void;
}) {
  return <div className="aeg-format-actions aeg-event-format-actions" role="group" aria-label="正文格式工具">
    <button type="button" className="aeg-format-style" title="切换粗体" aria-label="粗体" disabled={!active}
      onMouseDown={event => event.preventDefault()} onClick={() => onToggle("b")}>B</button>
    <button type="button" className="aeg-format-style" title="切换斜体" aria-label="斜体" disabled={!active}
      onMouseDown={event => event.preventDefault()} onClick={() => onToggle("i")}><i>I</i></button>
    <button type="button" className="aeg-format-style" title="切换下划线" aria-label="下划线" disabled={!active}
      onMouseDown={event => event.preventDefault()} onClick={() => onToggle("u")}><u>U</u></button>
    <button type="button" className="aeg-format-style" title="切换删除线" aria-label="删除线" disabled={!active}
      onMouseDown={event => event.preventDefault()} onClick={() => onToggle("s")}><s>S</s></button>
    <button type="button" className="aeg-format-font" title="字体" aria-label="字体" disabled>
      <span className="aeg-format-font-glyph" aria-hidden="true">A<small>a</small></span>
    </button>
    <span className="aeg-format-divider" aria-hidden="true" />
    <button type="button" className="aeg-format-color aeg-format-color-primary" title="主色" aria-label="主色" disabled>
      <span className="aeg-format-color-glyph" aria-hidden="true">A</span>
    </button>
    <button type="button" className="aeg-format-color aeg-format-color-secondary" title="次色" aria-label="次色" disabled>
      <span className="aeg-format-color-glyph" aria-hidden="true">A</span>
    </button>
    <button type="button" className="aeg-format-color aeg-format-color-outline" title="描边" aria-label="描边" disabled>
      <span className="aeg-format-color-glyph" aria-hidden="true">A</span>
    </button>
    <button type="button" className="aeg-format-color aeg-format-color-shadow" title="阴影" aria-label="阴影" disabled>
      <span className="aeg-format-color-glyph" aria-hidden="true">A</span>
    </button>
  </div>;
}
