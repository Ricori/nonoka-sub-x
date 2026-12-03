import { parseEventText, serializeEventText, type InlineOp, type LineSlot } from '../../subtitles/ass/eventText';
import { applyRange, clearRange, normalizeOps } from '../../subtitles/ass/inlineEdit';
import type { KnownTag } from '../../subtitles/ass/tags';
import { setLaneText } from '../../subtitles/richText';
import type { Lang, Seg } from '../types';
import { pushHistory } from './history';
import { forgetLine, laneAssOf, refreshLines, rememberLine, writeLaneAss } from './lineEdit';

/**
 * The rich text box's writes: formatting a stretch of words, clearing it, editing one tag
 * block, the whole line as ASS source, and inserting breaks. A click is one undo step; a
 * burst with the same `key` (a colour being dragged) is one step too.
 */

function step(key?: string) {
  if (key) rememberLine(key);
  else { forgetLine(); pushHistory(); }
}

/** No selection means the whole line */
const span = (seg: Seg, lang: Lang, start: number, end: number): [number, number] =>
  start === end ? [0, seg[lang].length] : [Math.min(start, end), Math.max(start, end)];

function writeOps(seg: Seg, lang: Lang, inline: InlineOp[]) {
  writeLaneAss(seg, lang, { ...laneAssOf(seg, lang), inline });
  refreshLines();
}

/**
 * The line's inline ops replaced. `key` groups a burst into one undo step; `history: false`
 * writes without one (the middle of a drag whose first move pushed it).
 */
export function setInline(seg: Seg, lang: Lang, inline: InlineOp[], key?: string, history = true) {
  if (history) step(key);
  writeOps(seg, lang, inline);
}

export function formatRange(seg: Seg, lang: Lang, start: number, end: number, tokens: KnownTag[], key?: string) {
  if (!seg[lang]) return;
  step(key);
  const [a, b] = span(seg, lang, start, end);
  writeOps(seg, lang, applyRange(seg[lang], laneAssOf(seg, lang)?.inline ?? [], a, b, tokens));
}

export function clearFormat(seg: Seg, lang: Lang, start: number, end: number) {
  if (!seg[lang]) return;
  step();
  const [a, b] = span(seg, lang, start, end);
  writeOps(seg, lang, clearRange(seg[lang], laneAssOf(seg, lang)?.inline ?? [], a, b));
}

/** Text typed in place of [start, end) (a toolbar insert); tags move with the words */
export function insertText(seg: Seg, lang: Lang, start: number, end: number, text: string) {
  step();
  const value = seg[lang];
  setLaneText(seg, lang, value.slice(0, start) + text + value.slice(end));
  refreshLines();
}

/** The ops a line shows as tag blocks in the box (those with tags or a drawing) */
export const blocksOf = (seg: Seg, lang: Lang): InlineOp[] => normalizeOps(laneAssOf(seg, lang)?.inline ?? []);

/**
 * One tag block rewritten from what was typed for it (`\b1\c&H0000FF&`). Line tags typed
 * there (`\pos`, `\an` ...) go to the line; an empty block goes away.
 */
export function setBlockSource(seg: Seg, lang: Lang, index: number, text: string) {
  const ops = blocksOf(seg, lang);
  const op = ops[index];
  if (!op) return;
  step();
  const body = text.trim().replace(/^\{/, "").replace(/\}$/, "");
  const parsed = parseEventText(body ? "{" + body + "}" : "");
  const lane = laneAssOf(seg, lang);
  const line = { ...lane?.line };
  for (const [slot, token] of Object.entries(parsed.line)) line[slot as LineSlot] = token;
  const tags = parsed.inline.flatMap(o => o.tags);
  // Deleting an op that carried a drawing drops `draw` too (otherwise `{}` + raw drawing commands renders as text)
  const next = ops.map((o, i) => {
    if (i !== index) return o;
    if (!tags.length && !body) return { at: o.at, tags: [] };
    return { ...o, tags };
  });
  writeLaneAss(seg, lang, { ...lane, line, inline: normalizeOps(next) });
  refreshLines();
}

/** The line as ASS event text (tags, drawings, `\N` ...) */
export function sourceOf(seg: Seg, lang: Lang): string {
  const lane = laneAssOf(seg, lang);
  return serializeEventText({ plain: seg[lang], line: lane?.line ?? {}, inline: lane?.inline ?? [] });
}

/** The line rewritten from ASS source; the caller has armed the undo step (as for typing) */
export function setSource(seg: Seg, lang: Lang, raw: string) {
  const ev = parseEventText(raw);
  seg[lang] = ev.plain;
  if (lang === "ja") delete seg.low_conf;
  writeLaneAss(seg, lang, { ...laneAssOf(seg, lang), line: ev.line, inline: ev.inline });
  refreshLines();
}
