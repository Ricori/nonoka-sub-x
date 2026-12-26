import type { ReactNode } from "react";

export function AegBilingualTextPair({
  original, translation, translationEditing, insertionAvailable, insertionActive, onInsertTranslation, onCancelInsertion,
}: {
  original: ReactNode;
  translation: ReactNode;
  translationEditing: boolean;
  insertionAvailable: boolean;
  insertionActive: boolean;
  onInsertTranslation(): void;
  onCancelInsertion(): void;
}) {
  const translationReadOnly = !translationEditing && translation != null;
  return <div className="aeg-bilingual-text-pair">
    <section className={`aeg-bilingual-lane aeg-bilingual-original${translationEditing ? " reference" : " editing"}`} aria-label="原文">
      {original}
    </section>
    <section className={`aeg-bilingual-lane aeg-bilingual-translation${translationEditing ? " editing" : ""}${translation ? " has-content" : " compact"}`}
      aria-label="译文">
      {translationReadOnly ? <div className="aeg-bilingual-readonly">
        <div className="aeg-output-head"><span>译文</span></div>
        {translation}
      </div> : <>
        <div className="aeg-output-head">
          {translationEditing ? <label htmlFor="aeg-output">译文</label> : <span>译文</span>}
          {insertionAvailable && <button type="button" className="btn" onClick={onInsertTranslation}>插入译文</button>}
          {insertionActive && <button type="button" className="btn" onMouseDown={event => event.preventDefault()}
            onClick={onCancelInsertion}>取消</button>}
        </div>
        {translation}
      </>}
    </section>
  </div>;
}
