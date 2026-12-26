// Fields a subtitle segment carries besides its time and words.
//
// Loading, saving, undo snapshots, the clipboard and splitting each rebuild segments from a
// list of known fields; a field missing from one of those lists silently disappears on that
// path. They all copy the extras through carryExtras, so a new field is added here once.

import { cloneCover, clonePos } from './position.ts';
import type { Lang, LaneAss, SegmentAss, SegmentCover, SegmentPos, SegmentStyle } from './types.ts';

/** The optional fields every path copies the same way */
interface Extras {
  low_conf?: boolean;
  style?: SegmentStyle;
  pos?: SegmentPos;
  cover?: SegmentCover;
  ass?: SegmentAss;
  aeg_source_reference?: { text: string; lowConfidence: boolean };
}

const LANGS: readonly Lang[] = ["ja", "zh"];

function normalizeLaneAss(raw: unknown): LaneAss | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const out: LaneAss = {};
  for (const key of ["src", "after", "effect", "actor"] as const) {
    if (typeof value[key] === "string") out[key] = value[key] as string;
  }
  if (typeof value.layer === "number" && Number.isFinite(value.layer)) out.layer = value.layer;
  if (Array.isArray(value.margin) && value.margin.length === 3 && value.margin.every(Number.isFinite)) {
    out.margin = value.margin as [number, number, number];
  }
  if (value.line && typeof value.line === "object") out.line = value.line as LaneAss["line"];
  if (Array.isArray(value.inline) && value.inline.length) out.inline = value.inline as LaneAss["inline"];
  if (value.noFx === true) out.noFx = true;
  if (value.comment === true) out.comment = true;
  return Object.keys(out).length ? out : undefined;
}

/** The `ass` field as stored, reduced to what the editor understands; undefined when empty */
export function normalizeSegAss(raw: unknown): SegmentAss | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: SegmentAss = {};
  for (const lang of LANGS) {
    const lane = normalizeLaneAss((raw as Record<string, unknown>)[lang]);
    if (lane) out[lang] = lane;
  }
  return out.ja || out.zh ? out : undefined;
}

/**
 * The `ass` of a copied segment: the copy is a new event, so it is no longer bound to the
 * file's event (`src`); it is written right after it instead.
 */
export function assForCopy(ass: SegmentAss): SegmentAss | undefined {
  const out: SegmentAss = {};
  for (const lang of LANGS) {
    const lane = ass[lang];
    if (!lane) continue;
    const { src, ...rest } = lane;
    const copy: LaneAss = src !== undefined ? { ...rest, after: src } : rest;
    if (Object.keys(copy).length) out[lang] = copy;
  }
  return out.ja || out.zh ? out : undefined;
}

/**
 * Copies the extras of `from` onto `to`. `ass` is shared as is ("keep": the same segment, e.g.
 * an undo snapshot or the save payload) or rebound as a new event ("copy": paste, split).
 */
export function carryExtras(from: Extras, to: Extras, ass: "keep" | "copy" = "keep"): void {
  if (from.low_conf) to.low_conf = true;
  // style, pos and cover are edited in place, so they are copied one level deep
  // A shared Aeg row can explicitly clear its style override to the empty string.
  if (from.style && (Object.hasOwn(from.style, "ja") || Object.hasOwn(from.style, "zh"))) to.style = { ...from.style };
  if (from.pos) to.pos = clonePos(from.pos);
  if (from.cover) to.cover = cloneCover(from.cover);
  // ass is immutable (every change replaces it), so a reference is a safe copy
  if (from.ass) {
    const value = ass === "keep" ? from.ass : assForCopy(from.ass);
    if (value) to.ass = value;
  }
  if (from.aeg_source_reference
    && typeof from.aeg_source_reference.text === "string"
    && typeof from.aeg_source_reference.lowConfidence === "boolean") {
    to.aeg_source_reference = { ...from.aeg_source_reference };
  }
}
