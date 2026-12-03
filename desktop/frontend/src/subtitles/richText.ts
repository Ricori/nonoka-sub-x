// Keeping a lane's tags on the right characters while its words change.
//
// Inline tags sit at offsets in the plain text (see ass/eventText.ts). Typing, find/replace,
// splitting and merging all change the text; these move the offsets with it. A lane's `ass`
// is immutable, so each returns new objects.

import type { InlineOp, LineTags } from './ass/eventText.ts';
import { tag, type TagToken } from './ass/tags.ts';
import type { Lang, LaneAss, SegmentAss } from './types.ts';

/**
 * Moves the ops of `prev` onto `next`. The two texts differ in one span (what lies between
 * their common head and common tail): ops before it stay, ops after it shift by the change
 * in length, ops inside it gather at its start. Typing, pasting, IME composition and a
 * replace are all one such span.
 */
const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

export function rebaseInline(prev: string, next: string, ops: readonly InlineOp[]): InlineOp[] {
  if (prev === next) return [...ops];
  let head = 0;
  while (head < prev.length && head < next.length && prev[head] === next[head]) head++;
  // Never split a UTF-16 surrogate pair when two non-BMP characters share a high surrogate
  if (head > 0 && isHigh(prev.charCodeAt(head - 1))
    && ((head < prev.length && isLow(prev.charCodeAt(head)))
      || (head < next.length && isLow(next.charCodeAt(head))))) {
    head--;
  }
  let tail = 0;
  while (tail < prev.length - head && tail < next.length - head
    && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  if (tail > 0) {
    const pAt = prev.length - tail;
    const nAt = next.length - tail;
    if ((pAt > 0 && isHigh(prev.charCodeAt(pAt - 1)) && isLow(prev.charCodeAt(pAt)))
      || (nAt > 0 && isHigh(next.charCodeAt(nAt - 1)) && isLow(next.charCodeAt(nAt)))) {
      tail--;
    }
  }
  const oldEnd = prev.length - tail;
  const delta = next.length - prev.length;
  return ops.map(op => {
    if (op.at <= head) return op;
    if (op.at >= oldEnd) return { ...op, at: op.at + delta };
    return { ...op, at: head };
  });
}

/** Sets a lane's words, carrying its inline tags along */
export function setLaneText(seg: { ja: string; zh: string; ass?: SegmentAss }, lang: Lang, value: string): void {
  const lane = seg.ass?.[lang];
  if (lane?.inline?.length) {
    seg.ass = { ...seg.ass, [lang]: { ...lane, inline: rebaseInline(seg[lang], value, lane.inline) } };
  }
  seg[lang] = value;
}

const NOT_CARRIED = new Set(["k", "K", "kf", "ko", "kt", "t", "p", "pbo"]);

/** The tags that set how text looks from here on (karaoke, animations, drawings and notes are not state) */
function stateTags(ops: readonly InlineOp[]): TagToken[] {
  let out: TagToken[] = [];
  for (const op of ops) {
    for (const t of op.tags) {
      if (t.k !== "tag" || NOT_CARRIED.has(t.n)) continue;
      if (t.n === "r") out = t.v ? [t] : [];
      else out.push(t);
    }
  }
  return out;
}

function splitFade(line: LineTags | undefined, part: "head" | "tail"): LineTags | undefined {
  const fade = line?.fade;
  if (!line || !fade || fade.n !== "fad") return line;
  const [fadeIn, fadeOut] = fade.v as number[];
  const kept = part === "head" ? [fadeIn, 0] : [0, fadeOut];
  const { fade: _drop, ...rest } = line;
  void _drop;
  const out: LineTags = kept[0] || kept[1] ? { ...rest, fade: tag("fad", kept) } : rest;
  return Object.keys(out).length ? out : undefined;
}

/**
 * Splits a lane whose words were cut into a head `text.slice(0, headEnd)` and a tail
 * `text.slice(tailStart)`. The tail opens with the tags in force at the cut, so it looks as it
 * did; a `\fad` keeps its fade-in on the head and its fade-out on the tail. The tail is a new
 * event, written after the head's.
 */
export function splitLaneAss(lane: LaneAss, headEnd: number, tailStart: number): [LaneAss, LaneAss] {
  const ops = lane.inline ?? [];
  const headOps = ops.filter(op => op.at < tailStart).map(op => (op.at > headEnd ? { ...op, at: headEnd } : op));
  const carried = stateTags(ops.filter(op => op.at < tailStart && op.draw === undefined));
  const tailOps = [
    ...(carried.length ? [{ at: 0, tags: carried }] : []),
    ...ops.filter(op => op.at >= tailStart).map(op => ({ ...op, at: op.at - tailStart })),
  ];
  const finish = (base: LaneAss, inline: InlineOp[], line: LineTags | undefined): LaneAss => {
    const out: LaneAss = { ...base };
    if (inline.length) out.inline = inline; else delete out.inline;
    if (line) out.line = line; else delete out.line;
    return out;
  };
  const { src, ...rest } = lane;
  const tailBase: LaneAss = src !== undefined ? { ...rest, after: src } : rest;
  return [
    finish(lane, headOps, splitFade(lane.line, "head")),
    finish(tailBase, tailOps, splitFade(lane.line, "tail")),
  ];
}

/**
 * Joins lane `b` onto the end of lane `a` (whose words were `aText`). Where `a` changed how
 * text looks, the seam resets to the style (`\r`, or `\r<style>` when `b` had its own) so `b`
 * keeps its look. Line tags of `a` win; `a`'s event carries on.
 */
export function mergeLaneAss(a: LaneAss | undefined, aText: string, b: LaneAss | undefined,
  bStyle?: string): LaneAss | undefined {
  if (!a && !b) return undefined;
  const seam: InlineOp[] = (a?.inline?.length || bStyle)
    ? [{ at: aText.length, tags: [tag("r", bStyle ?? "")] }]
    : [];
  const inline = [
    ...(a?.inline ?? []),
    ...seam,
    ...(b?.inline ?? []).map(op => ({ ...op, at: op.at + aText.length })),
  ];
  const line = { ...b?.line, ...a?.line };
  const out: LaneAss = { ...(a ?? b) };
  if (inline.length) out.inline = inline; else delete out.inline;
  if (Object.keys(line).length) out.line = line; else delete out.line;
  return out;
}
