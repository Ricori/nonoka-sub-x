interface SubtitleExportOptionsProps {
  burn: boolean;
  onBurnChange: (burn: boolean) => void;
  aeg: boolean;
  canErase: boolean;
  eraseMode: 'keep' | 'erase';
  onEraseModeChange: (mode: 'keep' | 'erase') => void;
  eraseCpu: boolean;
  missingFonts: string[];
}

export function SubtitleExportOptions({
  burn, onBurnChange, aeg, canErase, eraseMode, onEraseModeChange, eraseCpu, missingFonts,
}: SubtitleExportOptionsProps) {
  return (
    <section className="card">
      <h2>字幕</h2>
      <div className="choices" role="group" aria-label="字幕">
        <button type="button" className="choice" aria-pressed={burn} onClick={() => onBurnChange(true)}>带字幕</button>
        <button type="button" className="choice" aria-pressed={!burn} onClick={() => onBurnChange(false)}>不带字幕</button>
      </div>
      {!aeg && canErase && (
        <div className="row">
          <span className="label">画面原字</span>
          <div className="sp-seg">
            <button type="button" className={eraseMode === 'keep' ? 'on' : ''} onClick={() => onEraseModeChange('keep')}>保留</button>
            <button type="button" className={eraseMode === 'erase' ? 'on' : ''} onClick={() => onEraseModeChange('erase')}>抹除</button>
          </div>
        </div>
      )}
      {!aeg && canErase && eraseMode === 'erase' && eraseCpu && <p className="notice">CPU 抹除会很慢</p>}
      {burn && !!missingFonts.length && <p className="notice">缺少字体：{missingFonts.join('、')}</p>}
    </section>
  );
}
