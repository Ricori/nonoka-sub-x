export function AegOriginalVisibilitySwitch({ visible, onToggle }: {
  visible: boolean;
  onToggle(): void;
}) {
  return <div className="aeg-original-visibility">
    <button type="button" aria-label="显示原文" aria-pressed={visible}
      className="btn ghost aeg-original-visibility-switch" onClick={onToggle}>
      <span>显示原文</span>
    </button>
  </div>;
}
