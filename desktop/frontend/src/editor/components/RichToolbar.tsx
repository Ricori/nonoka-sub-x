import { useEffect, useState } from 'react';
import { BUNDLED_FONTS } from '../constants';
import { formatAssColor, hexOf, parseAssColor } from '../../subtitles/color';
import { HARD_SPACE, SOFT_BREAK } from '../../subtitles/ass/eventText';
import { lookAt } from '../../subtitles/ass/inlineEdit';
import { tag, type KnownTag } from '../../subtitles/ass/tags';
import { laneAssOf } from '../lib/lineEdit';
import { layoutStore, saveLayout } from '../store/layoutStore';
import { clearFormat, formatRange, insertText } from '../lib/richEdit';
import type { Lang, Seg } from '../types';
import { ColorField } from './ui/ColorField';

/**
 * The rich text box's toolbar. It works on the box that last had focus: on the selected
 * words, or on the whole line when nothing is selected. Buttons keep the box's focus and
 * selection (mousedown is swallowed), so formatting while typing does not lose the caret.
 */

const FLAGS = [
  { n: "b", field: "bold", label: "B", title: "粗体" },
  { n: "i", field: "italic", label: "I", title: "斜体" },
  { n: "u", field: "underline", label: "U", title: "下划线" },
  { n: "s", field: "strikeout", label: "S", title: "删除线" },
] as const;

/** Buttons must not take the focus (the box would lose its selection); inputs must */
const keep = (event: React.MouseEvent) => {
  if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
};

/** A number box that writes on Enter or blur (one undo step per value) */
function NumBox({ label, value, step = 1, title, onCommit }: {
  label: string; value: number; step?: number; title?: string; onCommit(value: number): void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => {
    const n = Number(text);
    if (text.trim() !== "" && Number.isFinite(n) && n !== value) onCommit(n);
    else setText(String(value));
  };
  return <label className="rt-num" title={title}>
    <span>{label}</span>
    <input type="number" value={text} step={step} onChange={event => setText(event.target.value)}
      onBlur={commit} onKeyDown={event => { if (event.key === "Enter") commit(); }} />
  </label>;
}

export function RichToolbar({ seg, lang, textareaRef, base, source, onSource }: {
  seg: Seg | undefined;
  lang: Lang;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  /** The fields of the style the line is drawn in */
  base: Record<string, string>;
  source: boolean;
  onSource(on: boolean): void;
}) {
  const [, setTick] = useState(0);
  const [more, setMore] = useState(false);
  const open = layoutStore.use(s => s.lineTools);
  const setOpen = (lineTools: boolean) => { layoutStore.set({ lineTools }); saveLayout(); };
  // Follow the caret: the buttons show the look of the selected words
  useEffect(() => {
    const onChange = () => { if (document.activeElement === textareaRef.current) setTick(t => t + 1); };
    document.addEventListener("selectionchange", onChange);
    return () => document.removeEventListener("selectionchange", onChange);
  }, [textareaRef]);

  // Collapsed: one small button; it stays lit while the boxes show ASS source
  if (!open) return (
    <div className="rt-tools">
      <button type="button" className={"side-text-btn rt-toggle" + (source ? " on" : "")}
        title={source ? "展开ass行样式工具（现在是源码模式）" : "展开ass行样式工具"} onClick={() => setOpen(true)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 6.5l3 3 3-3" /></svg>行样式调整
      </button>
    </div>
  );

  const textarea = textareaRef.current;
  const start = textarea?.selectionStart ?? 0;
  const end = textarea?.selectionEnd ?? 0;
  const look = seg ? lookAt(laneAssOf(seg, lang)?.inline ?? [], start) : new Map<string, unknown>();
  const off = !seg || !seg[lang] || source;

  /**
   * Run an edit, then give the box its focus and selection back, unless the focus is in
   * one of the toolbar's own inputs (a number being typed, the colour picker).
   */
  const act = (edit: () => void, caret?: [number, number]) => {
    if (!seg || off) return;
    const was = document.activeElement;
    edit();
    if (was !== textarea && was !== document.body && was !== null) return;
    requestAnimationFrame(() => {
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(...(caret ?? [start, end]));
    });
  };
  const format = (tokens: KnownTag[], key?: string) => act(() => formatRange(seg!, lang, start, end, tokens, key));
  const insert = (text: string) => act(() => insertText(seg!, lang, start, end, text),
    [start + text.length, start + text.length]);

  const flagOn = (n: string, field: string) => {
    const v = look.get(n);
    return Number(v ?? base[field] ?? 0) !== 0;
  };
  const num = (n: string, field: string, fallback: number) => {
    const v = look.get(n);
    const value = Number(typeof v === "number" ? v : base[field] ?? fallback);
    return Number.isFinite(value) ? value : fallback;
  };

  // Colour: the line's \1c / \1a over the style's primary colour
  const styleColour = parseAssColor(base.primarycolour);
  const hex = look.get("1c");
  const alpha = look.get("1a");
  const rgb = typeof hex === "string" ? parseAssColor("&H00" + hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3)) : styleColour;
  const colour = formatAssColor({ ...rgb, a: typeof alpha === "number" ? 1 - alpha / 255 : styleColour.a });

  return (
    <div className={"rt-tools" + (off ? " off" : "")} onMouseDown={keep}>
      <span className="sd-chips">
        {FLAGS.map(f => {
          const on = flagOn(f.n, f.field);
          return <button key={f.n} type="button" className={"sp-chip" + (on ? " on" : "")} aria-pressed={on}
            title={f.title + "（选中的字；没选就是整句）"} disabled={off}
            onClick={() => format([tag(f.n, on ? 0 : 1)])}>{f.label}</button>;
        })}
      </span>
      <ColorField value={colour} palette={[]} disabled={off} title="文字颜色"
        onInput={ass => {
          const c = parseAssColor(ass);
          const a = Math.round((1 - c.a) * 255);
          const tokens = [tag("1c", hexOf(c))];
          if (a !== Math.round((1 - styleColour.a) * 255) || typeof alpha === "number") tokens.push(tag("1a", a));
          format(tokens, "rich:colour:" + lang);
        }} />
      <NumBox label="字号" value={num("size", "fontsize", 70)} title="字号"
        onCommit={v => format([tag("fs", Math.max(1, v))])} />
      <button type="button" className={"side-icon-btn" + (more ? " on" : "")} title="更多格式" disabled={off}
        onClick={() => setMore(v => !v)}>Aa</button>
      <button type="button" className="side-text-btn" disabled={off} title="选中的字回到样式的样子（没选就是整句）"
        onClick={() => act(() => clearFormat(seg!, lang, start, end))}>清除格式</button>
      <span className="rt-inserts">
        <button type="button" className="side-icon-btn" disabled={off} title="插入换行（\N）"
          onClick={() => insert("\n")}>⏎</button>
        <button type="button" className="side-icon-btn" disabled={off} title="插入软换行（\n，只在不自动折行时换行）"
          onClick={() => insert(SOFT_BREAK)}>↵</button>
        <button type="button" className="side-icon-btn" disabled={off} title="插入不断行空格（\h）"
          onClick={() => insert(HARD_SPACE)}>␣</button>
      </span>
      <button type="button" className={"side-text-btn" + (source ? " on" : "")} disabled={!seg}
        title="直接编辑这句的 ASS 原文，所有标签都能改" onClick={() => onSource(!source)}>源码</button>
      <button type="button" className="side-icon-btn rt-collapse" title="收起行样式工具"
        onClick={() => setOpen(false)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 9.5l3-3 3 3" /></svg>
      </button>
      {more && !off && <div className="rt-more">
        <label className="rt-num rt-font" title="字体">
          <span>字体</span>
          <input list="rt-fonts" defaultValue={String(look.get("font") ?? base.fontname ?? "")}
            key={String(look.get("font") ?? base.fontname ?? "")}
            onBlur={event => {
              const v = event.target.value.trim();
              if (v && v !== String(look.get("font") ?? base.fontname ?? "")) format([tag("fn", v)]);
            }}
            onKeyDown={event => { if (event.key === "Enter") (event.target as HTMLInputElement).blur(); }} />
          <datalist id="rt-fonts">{BUNDLED_FONTS.map(font => <option key={font} value={font} />)}</datalist>
        </label>
        <NumBox label="描边" value={num("bord", "outline", 2)} step={0.5} onCommit={v => format([tag("bord", Math.max(0, v))])} />
        <NumBox label="阴影" value={num("shad", "shadow", 2)} step={0.5} onCommit={v => format([tag("shad", Math.max(0, v))])} />
        <NumBox label="模糊" value={num("blur", "", 0)} step={0.5} onCommit={v => format([tag("blur", Math.max(0, v))])} />
      </div>}
    </div>
  );
}
