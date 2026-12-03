// Laying out a lane that carries ASS tags: every glyph in its own font and size, wrapped the
// way the line's `\q` (or the file's WrapStyle) says, placed by `\pos` / `\move` / `\an` and the
// event's margins. Same arithmetic as layout.ts (see the notes there on metrics and the
// PlayRes approximation); a lane without tags lays out exactly as layoutBlock does.
//
// What libass does that this does not: baseline alignment of mixed sizes (lines are as tall
// as their largest run), kerning, fallback fonts, \frx/\fry/\fax/\fay (flagged approximate).

import {
  canBreakClean, hGroupOf, isSpace, vGroupOf, wrapGlyphs,
  type BlockRect, type GlyphLine, type LineRect,
} from '../layout.ts';
import { glyphAdvancePx, lineHeightPx } from '../metrics.ts';
import type { StyleSheet } from '../styles.ts';
import type { AssStyle } from '../types.ts';
import { HARD_SPACE, SOFT_BREAK, serializeEventText, type InlineOp, type LineTags } from './eventText.ts';
import { resolveRuns, runAt, stateTagsAt, type ResolveOptions } from './resolve.ts';
import { LEGACY_ALIGN, tag, type TagToken } from './tags.ts';

/** What of a lane's ASS binding layout reads */
export interface LaneShape {
  line?: LineTags;
  inline?: InlineOp[];
  margin?: [number, number, number];
}

export interface RichOptions extends ResolveOptions {
  /** WrapStyle when the line has no `\q`: 0 smart (upper line wider), 1 greedy, 2 none, 3 smart (lower wider) */
  wrapStyle: number;
}

/** One laid-out line, in plain-text offsets: words [start, end), the next line starts at `next` */
export interface TextLine { start: number; end: number; next: number }

export interface RichLayout {
  block: BlockRect;
  textLines: TextLine[];
  align: number;
  /** `\pos` or `\move`: anchored at a point, not by margins; libass never moves it out of the way */
  positioned: boolean;
  /** `\frz` (or the style's Angle) turns the text about this point */
  rotation: { deg: number; x: number; y: number } | null;
  /** The box can only approximate what libass draws (3D rotation, shear, `\t`, drawings) */
  approximate: boolean;
  lineSpacing: number;
}

const N_LINE = "\n";

export function alignOf(line: LineTags | undefined, style: AssStyle): number {
  const a = line?.align;
  if (!a) return style.align;
  const v = Number(a.v);
  return a.n === "a" ? (LEGACY_ALIGN[v] ?? style.align) : v;
}

/** `\pos` point, or where `\move` is at `atMs` */
export function positionAt(line: LineTags | undefined, opts: ResolveOptions): { x: number; y: number } | null {
  const p = line?.position;
  if (!p) return null;
  const v = p.v as number[];
  if (p.n === "pos") return { x: v[0], y: v[1] };
  const at = opts.atMs ?? 0;
  const t1 = v.length >= 6 ? v[4] : 0;
  const t2 = v.length >= 6 ? v[5] : (opts.durationMs ?? 0);
  const k = t2 > t1 ? Math.min(1, Math.max(0, (at - t1) / (t2 - t1))) : at >= t2 ? 1 : 0;
  return { x: v[0] + (v[2] - v[0]) * k, y: v[1] + (v[3] - v[1]) * k };
}

/** WrapStyle 0 / 3: move words down while the lines get more even (libass's rebalancing) */
function rebalance(lines: GlyphLine[], glyphs: readonly string[], advances: readonly number[], maxWidth: number,
  lowerWider: boolean): GlyphLine[] {
  const width = (a: number, b: number) => {
    let w = 0;
    for (let i = a; i < b; i++) w += advances[i];
    return w;
  };
  const trim = (start: number, cut: number) => {
    let end = cut;
    while (end > start && isSpace(glyphs[end - 1])) end--;
    return end;
  };
  const skip = (cut: number) => {
    let next = cut;
    while (next < glyphs.length && isSpace(glyphs[next])) next++;
    return next;
  };
  const out = lines.map(line => ({ ...line }));
  for (let i = 0; i + 1 < out.length; i++) {
    for (;;) {
      const top = out[i], bottom = out[i + 1];
      const w1 = width(top.start, top.end), w2 = width(bottom.start, bottom.end);
      let cut = -1;
      for (let c = top.end - 1; c > top.start; c--) if (canBreakClean(glyphs, c)) { cut = c; break; }
      if (cut < 0) break;
      const end = trim(top.start, cut), next = skip(cut);
      const n1 = width(top.start, end), n2 = width(next, bottom.end);
      const better = lowerWider ? w1 > w2 : n1 >= n2;
      if (!better || n2 > maxWidth || end <= top.start) break;
      out[i] = { start: top.start, end, next };
      out[i + 1] = { ...bottom, start: next };
    }
  }
  return out;
}

export function layoutRich(plain: string, lane: LaneShape | undefined, style: AssStyle, sheet: StyleSheet,
  opts: RichOptions): RichLayout {
  const X = sheet.playRes.x, Y = sheet.playRes.y;
  const line = lane?.line;
  const resolved = resolveRuns(plain, lane?.inline, style, sheet, opts);
  const { runs } = resolved;
  const wrapTag = line?.wrap?.v;
  const wrapStyle = typeof wrapTag === "number" ? wrapTag : opts.wrapStyle;
  const ml = lane?.margin?.[0] || style.ml;
  const mr = lane?.margin?.[1] || style.mr;
  const mv = lane?.margin?.[2] || style.mv;
  const boxWidth = Math.max(1, X - ml - mr);

  // Glyphs with their offsets; paragraphs end at hard breaks (and at `\n` under WrapStyle 2)
  const chars: { g: string; at: number }[] = [];
  for (let i = 0; i < plain.length;) {
    const g = String.fromCodePoint(plain.codePointAt(i)!);
    chars.push({ g, at: i });
    i += g.length;
  }
  const textLines: TextLine[] = [];
  const widths: number[] = [];
  const glyphRows: { glyphs: string[]; advances: number[] }[] = [];
  let pStart = 0;
  for (let c = 0; c <= chars.length; c++) {
    const ch = chars[c];
    const hard = ch && (ch.g === N_LINE || (wrapStyle === 2 && ch.g === SOFT_BREAK));
    if (ch && !hard) continue;
    const para = chars.slice(pStart, c);
    const glyphs = para.map(p => (p.g === SOFT_BREAK ? " " : p.g));
    const advances = para.map((p, k) => {
      const st = runAt(runs, p.at).style;
      return glyphAdvancePx(st.font, st.size, st.sp, st.scx, glyphs[k], st.weight, st.italic);
    });
    let wrapped: GlyphLine[] = wrapStyle === 2
      ? [{ start: 0, end: glyphs.length, next: glyphs.length }]
      : wrapGlyphs(glyphs, advances, boxWidth);
    if ((wrapStyle === 0 || wrapStyle === 3) && wrapped.length > 1) {
      wrapped = rebalance(wrapped, glyphs, advances, boxWidth, wrapStyle === 3);
    }
    const paraEnd = ch ? ch.at : plain.length;
    const offset = (k: number) => (k < para.length ? para[k].at : paraEnd);
    for (const w of wrapped) {
      textLines.push({ start: offset(w.start), end: offset(w.end), next: w.next >= para.length ? paraEnd : offset(w.next) });
      widths.push(advances.slice(w.start, w.end).reduce((sum, a) => sum + a, 0));
      glyphRows.push({ glyphs: glyphs.slice(w.start, w.end), advances: advances.slice(w.start, w.end) });
    }
    if (ch) textLines[textLines.length - 1].next = ch.at + ch.g.length;
    pStart = c + 1;
  }

  // Each line is as tall as its largest run
  const heights = textLines.map(tl => {
    let h = 0;
    for (const run of runs) {
      if (run.end > tl.start && run.start < Math.max(tl.end, tl.start + 1)) h = Math.max(h, lineHeightPx(run.style.size, run.style.scy));
    }
    if (!h) {
      const st = runAt(runs, tl.start).style;
      h = lineHeightPx(st.size, st.scy);
    }
    return h;
  });
  const lineSpacing = Math.max(0, style.lineSpacing || 0);
  const blockHeight = heights.reduce((sum, h) => sum + h, 0) + Math.max(0, heights.length - 1) * lineSpacing;
  const contentWidth = Math.max(0, ...widths);

  const align = alignOf(line, style);
  const h = hGroupOf(align), v = vGroupOf(align);
  const point = positionAt(line, opts);
  let boxLeft: number, boxW: number, top: number;
  if (point) {
    boxLeft = point.x - (h === 1 ? 0 : h === 2 ? contentWidth / 2 : contentWidth);
    boxW = contentWidth;
    top = point.y - (v === 3 ? 0 : v === 2 ? blockHeight / 2 : blockHeight);
  } else {
    boxLeft = ml;
    boxW = boxWidth;
    top = v === 2 ? (Y - blockHeight) / 2 : v === 3 ? mv : Y - mv - blockHeight;
  }
  let y = top;
  const lines: LineRect[] = textLines.map((tl, i) => {
    const w = widths[i];
    const left = boxLeft + (h === 1 ? 0 : h === 2 ? (boxW - w) / 2 : boxW - w);
    const rect: LineRect = {
      text: plain.slice(tl.start, tl.end), glyphs: glyphRows[i].glyphs, advances: glyphRows[i].advances,
      left, top: y, width: w, height: heights[i],
    };
    y += heights[i] + lineSpacing;
    return rect;
  });
  const contentLeft = Math.min(...lines.map(l => l.left));
  const contentRight = Math.max(...lines.map(l => l.left + l.width));
  const content = { left: contentLeft, top, width: contentRight - contentLeft, height: blockHeight };
  const block: BlockRect = {
    left: boxLeft, top, width: boxW, height: blockHeight, content,
    lineHeight: heights[0] ?? lineHeightPx(style.size, style.scy), lines,
  };

  const first = runs[0]?.style;
  const deg = first?.frz ?? 0;
  const styleDeg = opts.angle ?? 0;
  let rotation: RichLayout["rotation"] = null;
  if (deg || deg !== styleDeg) {
    const org = line?.origin?.v as number[] | undefined;
    rotation = org ? { deg, x: org[0], y: org[1] } : {
      deg,
      x: point ? point.x : content.left + (h === 1 ? 0 : h === 2 ? content.width / 2 : content.width),
      y: point ? point.y : top + (v === 3 ? 0 : v === 2 ? blockHeight / 2 : blockHeight),
    };
  }
  const approximate = resolved.skewed || resolved.animated || resolved.drawing
    || runs.some(run => run.style.frz !== deg);
  return { block, textLines, align, positioned: !!point, rotation, approximate, lineSpacing };
}

/**
 * The event text for a laid-out lane: its words with `\N` where layout broke them, tags where
 * they were. With line spacing, an invisible spacer line sized to the gap goes between lines;
 * the look is then restored with `\r` plus the tags in force there, so inline formatting
 * carries on past it (a bare `{\r}` would drop it).
 */
export function richAssText(plain: string, lane: LaneShape | undefined, layout: RichLayout): string {
  const ops = lane?.inline ?? [];
  const { textLines } = layout;
  const gap = Math.max(0, Math.round(layout.lineSpacing));
  const spaced = gap > 0 && textLines.length > 1;
  const sep = spaced ? N_LINE + HARD_SPACE + N_LINE : N_LINE;
  const starts: number[] = [];
  let out = "";
  textLines.forEach((tl, i) => {
    if (i) out += sep;
    starts.push(out.length);
    out += plain.slice(tl.start, tl.end);
  });
  // A tag inside a line keeps its place; one at a break (or on the spaces a break ate) opens
  // the next line
  const map = (at: number) => {
    for (let i = 0; i < textLines.length; i++) {
      const tl = textLines[i];
      const last = i === textLines.length - 1;
      if (at < tl.end || (last && at <= tl.end)) return starts[i] + Math.max(0, at - tl.start);
      if (!last && at < textLines[i + 1].start) return starts[i + 1];
    }
    return out.length;
  };
  const placed: { op: InlineOp; first: boolean }[] = ops.map(op => ({ op: { ...op, at: map(op.at) }, first: false }));
  if (spaced) {
    const spacer: TagToken[] = [tag("fs", gap), tag("fscy", 100), tag("bord", 0), tag("shad", 0), tag("alpha", 0xff)];
    for (let i = 1; i < textLines.length; i++) {
      placed.push({ op: { at: starts[i] - 2, tags: spacer }, first: true });
      placed.push({
        op: { at: starts[i], tags: [tag("r", ""), ...stateTagsAt(ops, textLines[i - 1].end, { strict: true, transforms: true })] },
        first: true,
      });
    }
  }
  placed.sort((a, b) => a.op.at - b.op.at || Number(b.first) - Number(a.first));
  return serializeEventText({ plain: out, line: lane?.line ?? {}, inline: placed.map(p => p.op) });
}

