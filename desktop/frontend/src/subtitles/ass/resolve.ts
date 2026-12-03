// What each stretch of a lane's words looks like: its style with the inline tags applied.
//
// Only what layout needs is resolved -- the font and the size of every glyph, and the
// rotation and shear a selection box has to know about. Colours, borders and the rest are
// libass's business when it draws.
//
// Semantics follow libass (ass_parse.c): a tag sets a value from where it stands to the end of
// the line or the next tag that sets it again; a bare tag (`\fs`) goes back to the style's
// value; `\r` resets everything to the style, `\rName` to another style. `\t` is evaluated
// at a given moment when one is passed, otherwise ignored (the end state is not assumed).

import { weightOf } from '../metrics.ts';
import type { StyleSheet } from '../styles.ts';
import type { AssStyle } from '../types.ts';
import type { InlineOp } from './eventText.ts';
import type { FontSize, KnownTag, TagToken, Transform } from './tags.ts';

export interface RunStyle {
  font: string;
  size: number;
  /** CSS weight: 400 regular, 700 bold */
  weight: number;
  italic: boolean;
  scx: number;
  scy: number;
  sp: number;
  frz: number;
  frx: number;
  fry: number;
  fax: number;
  fay: number;
}

export interface Run {
  /** [start, end) in the plain text, UTF-16 offsets */
  start: number;
  end: number;
  style: RunStyle;
}

export interface ResolvedRuns {
  runs: Run[];
  /** 3D rotation or shear somewhere: a flat box can only approximate it */
  skewed: boolean;
  /** A `\t` is in the words: the box is right at the moment it was resolved for */
  animated: boolean;
  /** A drawing (`\p`) is part of the line; drawings are not laid out */
  drawing: boolean;
}

export interface ResolveOptions {
  /** Milliseconds from the event's start, to evaluate `\t` at */
  atMs?: number;
  /** The event's length in milliseconds (`\t` without times runs over all of it) */
  durationMs?: number;
  /** The style's Angle, which AssStyle does not carry */
  angle?: number;
}

export function runStyleOf(style: AssStyle, angle = 0): RunStyle {
  return {
    font: style.font,
    size: style.size,
    weight: weightOf(style.bold),
    italic: style.italic !== 0,
    scx: style.scx,
    scy: style.scy,
    sp: style.sp,
    frz: angle,
    frx: 0,
    fry: 0,
    fax: 0,
    fay: 0,
  };
}

const NUMERIC: Readonly<Record<string, keyof RunStyle>> = {
  fscx: "scx", fscy: "scy", fsp: "sp", frz: "frz", fr: "frz", frx: "frx", fry: "fry", fax: "fax", fay: "fay",
};

function setTag(st: RunStyle, token: KnownTag, base: RunStyle, sheet: StyleSheet, opts: ResolveOptions,
  flags: { animated: boolean; drawing: boolean }): RunStyle {
  const v = token.v;
  switch (token.n) {
    case "fn": return { ...st, font: v === null ? base.font : String(v) };
    case "fs": {
      const size = v as FontSize;
      if (size === null) return { ...st, size: base.size };
      if (typeof size === "number") return size > 0 ? { ...st, size } : st;
      return { ...st, size: Math.max(1, st.size + size.rel) };
    }
    case "fsc": {
      const n = v as number | null;
      return { ...st, scx: n ?? base.scx, scy: n ?? base.scy };
    }
    case "b": return { ...st, weight: v === null ? base.weight : weightOf(Number(v)) };
    case "i": return { ...st, italic: v === null ? base.italic : Number(v) !== 0 };
    case "r": {
      const other = v ? sheet.styleMap[String(v).trim()] : undefined;
      return other ? runStyleOf(other) : { ...base };
    }
    case "p":
      if (Number(v) > 0) flags.drawing = true;
      return st;
    case "t": {
      flags.animated = true;
      if (opts.atMs === undefined) return st;
      return applyTransform(st, v as Transform, opts);
    }
  }
  const key = NUMERIC[token.n];
  if (key) return { ...st, [key]: v === null ? base[key] : Number(v) };
  return st;
}

/** `\t` at the moment opts.atMs: numeric targets are interpolated, the rest ignored */
function applyTransform(st: RunStyle, t: Transform, opts: ResolveOptions): RunStyle {
  const at = opts.atMs ?? 0;
  const t1 = t.t1 ?? 0;
  const t2 = t.t2 ?? (opts.durationMs ?? at);
  const linear = t2 > t1 ? Math.min(1, Math.max(0, (at - t1) / (t2 - t1))) : at >= t2 ? 1 : 0;
  const k = Math.pow(linear, t.accel && t.accel > 0 ? t.accel : 1);
  let out = st;
  for (const token of t.tags) {
    if (token.k !== "tag") continue;
    const lerp = (from: number, to: number) => from + (to - from) * k;
    if (token.n === "fs" && typeof token.v === "number") out = { ...out, size: lerp(out.size, token.v) };
    else if (token.n === "fsc" && typeof token.v === "number") {
      out = { ...out, scx: lerp(out.scx, token.v), scy: lerp(out.scy, token.v) };
    } else {
      const key = NUMERIC[token.n];
      if (key && typeof token.v === "number") out = { ...out, [key]: lerp(out[key] as number, token.v) };
    }
  }
  return out;
}

/** The runs of a lane's words. Ops must be sorted by offset (as parseEventText gives them). */
export function resolveRuns(plain: string, ops: readonly InlineOp[] | undefined, style: AssStyle,
  sheet: StyleSheet, opts: ResolveOptions = {}): ResolvedRuns {
  const origBase = runStyleOf(style, opts.angle ?? 0);
  let base = origBase;
  const flags = { animated: false, drawing: false };
  const runs: Run[] = [];
  let st = base;
  let from = 0;
  let skewed = false;
  const close = (to: number) => {
    if (to > from) runs.push({ start: from, end: to, style: st });
    from = Math.max(from, to);
  };
  for (const op of ops ?? []) {
    const at = Math.min(Math.max(op.at, 0), plain.length);
    close(at);
    for (const token of op.tags) {
      if (token.k !== "tag") continue;
      if (token.n === "r") {
        const other = token.v ? sheet.styleMap[String(token.v).trim()] : undefined;
        base = other ? runStyleOf(other) : origBase;
        st = { ...base };
      } else {
        st = setTag(st, token, base, sheet, opts, flags);
      }
    }
    if (st.frx || st.fry || st.fax || st.fay) skewed = true;
    if (op.draw !== undefined) flags.drawing = true;
  }
  close(plain.length);
  if (!runs.length) runs.push({ start: 0, end: plain.length, style: st });
  return { runs, skewed, ...flags };
}

/** The run a UTF-16 offset falls in (the last one at the end of the text) */
export function runAt(runs: readonly Run[], offset: number): Run {
  for (const run of runs) if (offset < run.end) return run;
  return runs[runs.length - 1];
}

const KARAOKE = new Set(["k", "K", "kf", "ko", "kt"]);
/** Tags that restart something when written again rather than describe a look */
const NOT_STATE = new Set([...KARAOKE, "t", "p", "pbo"]);

/**
 * The inline tags in force at `offset`: written after a `{\r}`, they bring the look back.
 * `\r` itself is folded in (what came before it no longer counts).
 */
export function stateTagsAt(ops: readonly InlineOp[] | undefined, offset: number,
  opts: { strict?: boolean; transforms?: boolean } = {}): TagToken[] {
  let out: TagToken[] = [];
  for (const op of ops ?? []) {
    if (opts.strict ? op.at >= offset : op.at > offset) break;
    for (const token of op.tags) {
      if (token.k !== "tag") continue;
      if (NOT_STATE.has(token.n) && !(opts.transforms && token.n === "t")) continue;
      if (token.n === "r") out = token.v ? [token] : [];
      else out.push(token);
    }
  }
  return out;
}
