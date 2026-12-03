import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatToken } from '../../subtitles/ass/tags';
import { commitPending } from '../lib/history';
import { blocksOf, setBlockSource, setSource, sourceOf } from '../lib/richEdit';
import type { Lang, Seg } from '../types';

/**
 * A line's text box that shows where its ASS tags are. The textarea stays a plain textarea
 * (IME, shortcuts and undo as before); a mirror laid over it with the same font and wrapping
 * draws a thin bar where each tag block sits. Clicking a bar edits that block's tags.
 *
 * In source mode the box holds the whole line as ASS (`{\b1}你好\N...`). What is typed is
 * kept as typed while the box has focus (half-typed `{\b` would otherwise be rewritten under
 * the caret) and parsed into the line on every change.
 */
export function RichTextField({ id, seg, lang, value, source, textareaRef, onFocus, onBlur, onKeyDown, onInput }: {
  id?: string;
  seg: Seg | undefined;
  lang: Lang;
  value: string;
  source: boolean;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  onFocus(): void;
  onBlur(): void;
  onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>): void;
  onInput(value: string): void;
}) {
  const mirror = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [block, setBlock] = useState<{ index: number; text: string } | null>(null);

  const blocks = seg && !source ? blocksOf(seg, lang) : [];
  const blocksSig = seg?.ass?.[lang]?.inline;
  // Another line, mode change, or inline ops mutated externally: drop stale draft/block popover
  useEffect(() => { setDraft(null); setBlock(null); }, [seg, source]);
  useEffect(() => { setBlock(null); }, [blocksSig]);
  const shown = source ? (draft ?? (seg ? sourceOf(seg, lang) : "")) : value;

  // The mirror scrolls with the textarea
  const syncScroll = () => {
    if (mirror.current && textareaRef.current) mirror.current.scrollTop = textareaRef.current.scrollTop;
  };
  useLayoutEffect(syncScroll);

  const pieces: React.ReactNode[] = [];
  let cursor = 0;
  blocks.forEach((op, index) => {
    const at = Math.min(Math.max(op.at, cursor), value.length);
    if (at > cursor) pieces.push(value.slice(cursor, at));
    cursor = at;
    const tags = op.tags.map(formatToken).join("") + (op.draw !== undefined ? " " + op.draw : "");
    pieces.push(<b key={index} className={"rt-mark" + (block?.index === index ? " on" : "")}
      title={tags || "（空）"}
      onPointerDown={event => {
        event.preventDefault();
        event.stopPropagation();
        setBlock({ index, text: op.tags.map(formatToken).join("") });
      }} />);
  });
  pieces.push(value.slice(cursor) + "​");

  const saveBlock = () => {
    if (seg && block) setBlockSource(seg, lang, block.index, block.text);
    setBlock(null);
  };

  return (
    <div className={"rt-field" + (source ? " source" : "")}>
      <div className="rt-box">
      <textarea id={id} ref={textareaRef} spellCheck={false} value={shown}
        onFocus={() => { onFocus(); if (source && seg) setDraft(sourceOf(seg, lang)); }}
        onBlur={() => { onBlur(); setDraft(null); }}
        onScroll={syncScroll}
        onKeyDown={onKeyDown}
        onChange={event => {
          if (!source) { onInput(event.target.value); return; }
          if (!seg) return;
          setDraft(event.target.value);
          commitPending();
          setSource(seg, lang, event.target.value);
        }} />
      {!source && blocks.length > 0 && <div className="rt-mirror" ref={mirror} aria-hidden="true">{pieces}</div>}
      </div>
      {block && (
        <div className="rt-block">
          <input className="sd-input" autoFocus spellCheck={false} value={block.text}
            placeholder="这一处的 ASS 标签，例如 \b1\c&H0000FF&"
            onChange={event => setBlock({ ...block, text: event.target.value })}
            onKeyDown={event => {
              if (event.key === "Enter") { event.preventDefault(); saveBlock(); }
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setBlock(null); }
            }} />
          <button type="button" className="side-text-btn" onClick={saveBlock}>好</button>
          <button type="button" className="side-text-btn danger" title="删掉这一处的标签"
            onClick={() => { if (seg) setBlockSource(seg, lang, block.index, ""); setBlock(null); }}>删除</button>
        </div>
      )}
    </div>
  );
}
