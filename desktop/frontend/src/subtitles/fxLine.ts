// What a per-glyph effect needs to know about one line: where each glyph sits, what it looks
// like, when it is sung, and the line's own tags each glyph's event must carry.
//
// A line with ASS tags is laid out the way layoutRich lays it out (its own sizes, `\pos`,
// `\an`, margins). Each glyph's event then starts with the tags in force at that glyph (its
// colour, size, font ...) and the line's tags re-timed to the glyph's own event:
//
// - `\move` becomes a `\move` of the glyph by the same distance, at the same moments;
// - `\org` stays where it is (and is written when the line turns without one), so a turned
//   line turns as one;
// - `\clip` is written as it is (it is in screen coordinates);
// - the line's own `\fad` / `\fade` becomes a `\fade` at the same moments of the line, so the
//   line fades in and out as a whole however its glyphs come and go;
// - a `\t` in force at the glyph keeps its moments in the line.
//
// The effect's own animation goes back to the glyph's look, not the style's: its scale, its
// transparency and its blur.

import { PLACED_SKIP, placedLookOf, placedStyleOf, type OutputLine, type PositionedCue } from './build.ts';
import type { LineTags } from './ass/eventText.ts';
import { kFromOps } from './ass/karaokeTags.ts';
import { layoutRich, positionAt } from './ass/layoutRich.ts';
import { resolveRuns, runAt, stateTagsAt } from './ass/resolve.ts';
import { formatToken, tag, type KnownTag, type Transform } from './ass/tags.ts';
import { parseAssColor } from './color.ts';
import { karaokeTimeline } from './karaoke.ts';
import { layoutBlock, type BlockRect } from './layout.ts';
import type { StyleSheet } from './styles.ts';
import type { AssStyle, KaraokeUnit, LaneAss, SubtitleSegment } from './types.ts';

const rint = (value: number) => Math.round(value);

export interface FxGlyph {
  glyph: string;
  x: number;
  y: number;
  /** Index among the line's visible glyphs (the K axis's order) */
  order: number;
  total: number;
  /** The line's tags in force at the glyph, as written at the head of its event ("" when none) */
  look: string;
  scx: number;
  scy: number;
  /** Tags that bring the glyph's transparency back after an effect has changed it */
  alpha: string;
  /** The glyph's own `\blur` */
  blur: number;
  /** Offset in the line's plain text */
  at: number;
}

export interface FxLine {
  glyphs: FxGlyph[];
  /** The words (seeds the effects' random numbers) */
  text: string;
  timeline: { units: KaraokeUnit[]; fromK: boolean };
  /** Layer the line itself is on; effects draw on top of it */
  layer: number;
  name?: string;
  /** Tags a glyph event starting at `e0` (seconds) writes first: fade, `\org`, `\clip` */
  head(e0: number): string;
  /** `\pos` of the glyph, or the line's `\move` carried over to it, for an event starting at `e0` */
  place(glyph: FxGlyph, e0: number): string;
  /** \t tags of the line in force at the glyph, re-timed for an event starting at `e0` */
  transforms(glyph: FxGlyph, e0: number): string;
  /** How far the line's `\move` has carried it at time `t` (seconds) */
  drift(t: number): { dx: number; dy: number };
}

const ALPHAS = new Set(["alpha", "1a", "2a", "3a", "4a"]);
const LINE_ONLY_IN_HEAD = new Set(["fad", "fade", "clip", "iclip"]);

/** Restores the style's own alpha channels inside a `\t(...)` after an entry fade */
function styleAlphaOf(style: AssStyle): string {
  const ch = (raw: string | undefined, tagName: string) => {
    if (!raw) return "";
    // parseAssColor.a is CSS opacity (1 = opaque, 0 = transparent); ASS alpha byte is inverted
    const a = Math.round((1 - parseAssColor(raw).a) * 255);
    return a > 0 ? `\\${tagName}&H${a.toString(16).padStart(2, "0").toUpperCase()}&` : "";
  };
  return "\\alpha&H00&" + ch(style.c1, "1a") + ch(style.c3, "3a") + ch(style.c4, "4a");
}

/** Whether the lane is drawn by ASS tags of its own (as opposed to its plain words) */
const tagged = (lane: LaneAss | undefined): lane is LaneAss =>
  !!lane && (!!lane.inline?.length || (!!lane.line && Object.keys(lane.line).length > 0));

/** The block's visible glyphs in reading order, with their offsets in `plain` */
function glyphsOf(block: BlockRect, starts: number[] | null, plain: string) {
  const out: { glyph: string; x: number; y: number; at: number }[] = [];
  block.lines.forEach((line, li) => {
    let cursor = line.left;
    let at = starts ? starts[li] : 0;
    line.glyphs.forEach((glyph, gi) => {
      const width = line.advances[gi];
      if (!/^\s$/u.test(glyph)) {
        out.push({ glyph, x: cursor + width / 2, y: line.top + (starts ? line.height : block.lineHeight) / 2, at });
      }
      cursor += width;
      if (starts) at += String.fromCodePoint(plain.codePointAt(at) ?? 32).length;
    });
  });
  return out;
}

/** The line's `\fad` / `\fade` as a `\fade` for an event that starts `shift` ms before the line */
function fadeFor(token: KnownTag, shift: number, durMs: number): string {
  const v = token.v as number[];
  if (token.n === "fad") {
    const [fin, fout] = v;
    return formatToken(tag("fade", [255, 0, 255, shift, shift + fin, shift + durMs - fout, shift + durMs].map(rint)));
  }
  const [a1, a2, a3, t1, t2, t3, t4] = v;
  return formatToken(tag("fade", [a1, a2, a3, t1 + shift, t2 + shift, t3 + shift, t4 + shift].map(rint)));
}

/**
 * A line laid out for a per-glyph effect. `placed` is the layout of a line placed on screen
 * (SegmentPos); its tags are then not read, as everywhere else for such lines.
 * `trackFade` is the track's fade effect, used where the line has no fade of its own.
 */
export function fxLineOf(line: OutputLine, segment: SubtitleSegment, style: AssStyle, sheet: StyleSheet,
  placed: PositionedCue | null, trackFade: [number, number] | null): FxLine | null {
  const lane = segment.ass?.[line.lang];
  const rich = !placed && tagged(lane) ? lane : undefined;
  const placedLook = placed ? placedLookOf(lane) : [];
  const effStyle = placed && placedLook.length ? placedStyleOf(style, placedLook) : style;
  const words = segment[line.lang] || "";
  const plain = rich ? words : words.trim();
  const durMs = Math.max(0, (segment.t1 - segment.t0) * 1000);
  const lineTags: LineTags = placed
    ? { ...(lane?.line?.fade ? { fade: lane.line.fade } : {}), ...(lane?.line?.clip ? { clip: lane.line.clip } : {}) }
    : (rich?.line ?? {});
  const baseAlpha = styleAlphaOf(effStyle);

  let block: BlockRect;
  let starts: number[] | null = null;
  let rotation: { x: number; y: number } | null = null;
  if (placed) block = placed.block;
  else if (rich || lane?.margin) {
    const layout = layoutRich(plain, lane, style, sheet, { wrapStyle: 1, durationMs: durMs });
    block = layout.block;
    starts = layout.textLines.map(tl => tl.start);
    rotation = layout.rotation;
  } else block = layoutBlock(plain, style, sheet);
  const found = glyphsOf(block, rich ? starts : null, plain);
  if (!found.length) return null;

  const placedGlyphLook = placedLook.filter(t => t.k === "tag" && !LINE_ONLY_IN_HEAD.has(t.n) && t.n !== "t");
  const placedBlurTag = [...placedGlyphLook].reverse().find((t): t is KnownTag => t.k === "tag" && t.n === "blur");
  const placedAlpha = baseAlpha
    + placedGlyphLook.filter(t => t.k === "tag" && ALPHAS.has(t.n)).map(formatToken).join("");
  const runs = rich ? resolveRuns(plain, rich.inline, style, sheet, { durationMs: durMs }).runs : null;
  const glyphs: FxGlyph[] = found.map((g, order) => {
    if (!rich || !runs) {
      return {
        ...g, order, total: found.length, scx: effStyle.scx, scy: effStyle.scy,
        look: placed
          ? `\\fs${Math.round(placed.size * 100) / 100}${placedGlyphLook.map(formatToken).join("")}`
          : "",
        alpha: placed ? placedAlpha : baseAlpha,
        blur: placed && typeof placedBlurTag?.v === "number" ? (placedBlurTag.v as number) : 0,
      };
    }
    const state = stateTagsAt(rich.inline, g.at);
    const run = runAt(runs, g.at).style;
    const blurTag = [...state].reverse().find((t): t is KnownTag => t.k === "tag" && t.n === "blur");
    return {
      ...g, order, total: found.length, scx: run.scx, scy: run.scy,
      look: state.map(formatToken).join(""),
      alpha: baseAlpha + state.filter(t => t.k === "tag" && ALPHAS.has(t.n)).map(formatToken).join(""),
      blur: typeof blurTag?.v === "number" ? (blurTag.v as number) : 0,
    };
  });

  // The K axis: the line's `\k` tags, else the one stored beside it
  const units = kFromOps(plain, rich?.inline, segment.t0)
    ?? (line.lang === "ja" ? segment.k : undefined);
  const timeline = karaokeTimeline(plain, segment.t0, segment.t1, units);

  const shiftOf = (e0: number) => (segment.t0 - e0) * 1000;
  const move = lineTags.position?.n === "move" ? lineTags.position.v as number[] : null;
  const hasLineHead = !!rich || !!lineTags.fade || !!lineTags.clip;
  const head = (e0: number): string => {
    if (!hasLineHead) return trackFade ? `{\\fad(${trackFade[0]},${trackFade[1]})}` : "";
    const shift = shiftOf(e0);
    let out = "";
    if (lineTags.fade) out += fadeFor(lineTags.fade, shift, durMs);
    else if (trackFade) out += formatToken(tag("fad", trackFade));
    if (lineTags.origin) out += formatToken(lineTags.origin);
    else if (rotation) out += `\\org(${rint(rotation.x)},${rint(rotation.y)})`;
    if (lineTags.clip) out += formatToken(lineTags.clip);
    return out ? `{${out}}` : "";
  };
  const place = (g: FxGlyph, e0: number): string => {
    if (!move) return `\\pos(${rint(g.x)},${rint(g.y)})`;
    const shift = shiftOf(e0);
    const [x1, y1, x2, y2] = move;
    const t1 = move.length >= 6 ? move[4] : 0;
    const t2 = move.length >= 6 ? move[5] : durMs;
    return `\\move(${rint(g.x)},${rint(g.y)},${rint(g.x + x2 - x1)},${rint(g.y + y2 - y1)},`
      + `${rint(t1 + shift)},${rint(t2 + shift)})`;
  };
  const transforms = (g: FxGlyph, e0: number): string => {
    const ops = rich?.inline ?? (placed ? lane?.inline?.filter(op => op.at === 0) : undefined);
    if (!ops) return "";
    const shift = shiftOf(e0);
    let out: KnownTag[] = [];
    for (const op of ops) {
      if (op.at > g.at) break;
      for (const token of op.tags) {
        if (token.k !== "tag") continue;
        if (token.n === "r") out = [];
        else if (token.n === "t" && (!placed || !PLACED_SKIP.has(token.n))) out.push(token);
      }
    }
    return out.map(token => {
      const t = token.v as Transform;
      return formatToken(tag("t", { ...t, t1: rint((t.t1 ?? 0) + shift), t2: rint((t.t2 ?? durMs) + shift) }));
    }).join("");
  };
  const start = move ? positionAt(lineTags, { atMs: 0, durationMs: durMs }) : null;
  const drift = (t: number) => {
    if (!move || !start) return { dx: 0, dy: 0 };
    const at = positionAt(lineTags, { atMs: (t - segment.t0) * 1000, durationMs: durMs })!;
    return { dx: at.x - start.x, dy: at.y - start.y };
  };

  return {
    glyphs, text: plain, timeline, layer: lane?.layer ?? 0, name: lane?.actor,
    head, place, transforms, drift,
  };
}

