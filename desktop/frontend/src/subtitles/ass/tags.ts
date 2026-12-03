// The one registry of ASS override tags: how each is parsed, written back, and what it does.
//
// A tag either parses into a structured value (`{k:"tag"}`) or is kept verbatim (`{k:"raw"}`):
// unknown names, arguments we do not understand, odd spacing that would not survive a
// rewrite. Raw tags go back into the file exactly as they came, so nothing is ever lost —
// they are only not editable.

import { tokenizeBlock, type BlockItem } from "./tokenize.ts";

export interface KnownTag {
  k: "tag";
  n: string;
  v: unknown;
  /** The spelling it was read with, when that differs from how we would write it */
  raw?: string;
}
/** A tag we keep but do not interpret */
export interface RawTag { k: "raw"; raw: string }
/** Text in a block that is not a tag (a note) */
export interface NoteTag { k: "note"; raw: string }
export type TagToken = KnownTag | RawTag | NoteTag;

/** `null` = the tag was written without an argument: back to the style's value */
export type NumOrReset = number | null;
/** `\fs+2` / `\fs-2` change the size relative to the current one */
export type FontSize = number | { rel: number } | null;
export type Clip = { rect: [number, number, number, number] } | { scale?: number; path: string };
export interface Transform { t1?: number; t2?: number; accel?: number; tags: TagToken[] }

/**
 * line   — applies to the whole event wherever it is written (libass keeps one value per event)
 * inline — applies from where it is written onwards
 */
export type TagScope = "line" | "inline";

export interface TagDef {
  name: string;
  scope: TagScope;
  /** What the tag sets. Aliases share it: `c`/`1c`, `fr`/`frz`, `an`/`a`, `pos`/`move` ... */
  prop: string;
  /** For line tags: when several are written, which one libass uses */
  wins?: "first" | "last";
  /** `undefined` = not understood (the tag is then kept raw) */
  parse(args: string): unknown;
  format(value: unknown): string;
  /** Can be the target of `\t` */
  animatable?: boolean;
}

// ── argument helpers ────────────────────────────────────────────

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseNum(text: string): number | undefined {
  const s = text.trim();
  return NUMBER.test(s) ? Number(s) : undefined;
}

export function formatNum(value: number): string {
  if (Number.isInteger(value)) return String(value);
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/** `(a,b,c)` → ["a","b","c"]; undefined when there are no parentheses around it */
function parenArgs(args: string): string[] | undefined {
  const m = /^\s*\(([\s\S]*)\)\s*$/.exec(args);
  return m ? m[1].split(",") : undefined;
}

function numbers(args: string, ...counts: number[]): number[] | undefined {
  const parts = parenArgs(args);
  if (!parts || !counts.includes(parts.length)) return undefined;
  const out = parts.map(parseNum);
  return out.every(v => v !== undefined) ? out as number[] : undefined;
}

const formatList = (values: readonly (number | string)[]) =>
  "(" + values.map(v => typeof v === "number" ? formatNum(v) : v).join(",") + ")";

const numOrReset = (args: string): NumOrReset | undefined => (args.trim() === "" ? null : parseNum(args));
const formatNumOrReset = (value: unknown) => (value === null ? "" : formatNum(value as number));

const HEX = /^&?[hH]?([0-9a-fA-F]{1,8})&*\s*$/;

/** `&HBBGGRR&` → "#rrggbb"; libass ignores bits above the colour, and so do we */
export function parseColor(args: string): string | null | undefined {
  if (args.trim() === "") return null;
  const m = HEX.exec(args.trim());
  if (!m) return undefined;
  const bgr = parseInt(m[1], 16) & 0xffffff;
  const hex = (v: number) => v.toString(16).padStart(2, "0");
  return "#" + hex(bgr & 0xff) + hex((bgr >> 8) & 0xff) + hex((bgr >> 16) & 0xff);
}

export function formatColor(value: unknown): string {
  if (value === null) return "";
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(value));
  return m ? `&H${m[3]}${m[2]}${m[1]}&`.toUpperCase() : "";
}

export function parseAlpha(args: string): number | null | undefined {
  if (args.trim() === "") return null;
  const m = HEX.exec(args.trim());
  return m ? parseInt(m[1], 16) & 0xff : undefined;
}

export const formatAlpha = (value: unknown): string =>
  value === null ? "" : "&H" + (value as number).toString(16).padStart(2, "0").toUpperCase() + "&";

function parseInt10(args: string): number | undefined {
  const s = args.trim();
  return /^[+-]?\d+$/.test(s) ? Number(s) : undefined;
}

// ── definitions ─────────────────────────────────────────────────

const defs: TagDef[] = [];

function def(name: string, scope: TagScope, prop: string, parse: TagDef["parse"], format: TagDef["format"],
  extra: Partial<TagDef> = {}): void {
  defs.push({ name, scope, prop, parse, format, ...extra });
}

/** A number that resets to the style value when written bare */
const numTag = (name: string, prop = name, animatable = true) =>
  def(name, "inline", prop, numOrReset, formatNumOrReset, { animatable });

// line tags
def("an", "line", "align", a => {
  const v = parseInt10(a);
  return v !== undefined && v >= 1 && v <= 9 ? v : undefined;
}, v => String(v), { wins: "first" });
def("a", "line", "align", a => {
  const v = parseInt10(a);
  return v !== undefined && v in LEGACY_ALIGN ? v : undefined;
}, v => String(v), { wins: "first" });
def("pos", "line", "position", a => numbers(a, 2), v => formatList(v as number[]), { wins: "first" });
def("move", "line", "position", a => numbers(a, 4, 6), v => formatList(v as number[]), { wins: "first" });
def("org", "line", "origin", a => numbers(a, 2), v => formatList(v as number[]), { wins: "first" });
def("fad", "line", "fade", a => numbers(a, 2), v => formatList(v as number[]), { wins: "first" });
def("fade", "line", "fade", a => numbers(a, 7), v => formatList(v as number[]), { wins: "first" });
def("clip", "line", "clip", parseClip, formatClip, { wins: "last", animatable: true });
def("iclip", "line", "clip", parseClip, formatClip, { wins: "last", animatable: true });
def("q", "line", "wrap", a => {
  if (a.trim() === "") return null;
  const v = parseInt10(a);
  return v !== undefined && v >= 0 && v <= 3 ? v : undefined;
}, formatNumOrReset, { wins: "last" });

// fonts and text
def("fn", "inline", "font", a => a.trim() === "" ? null : a.trim(), v => (v === null ? "" : String(v)));
def("fs", "inline", "size", parseFontSize, formatFontSize, { animatable: true });
numTag("fsc", "scale", false);
numTag("fscx");
numTag("fscy");
numTag("fsp");
def("fe", "inline", "encoding", parseInt10, v => String(v));
for (const name of ["b", "i", "u", "s"]) {
  def(name, "inline", name, a => (a.trim() === "" ? null : parseInt10(a)), formatNumOrReset);
}

// colours and alpha
def("c", "inline", "1c", parseColor, formatColor, { animatable: true });
for (const n of [1, 2, 3, 4]) {
  def(`${n}c`, "inline", `${n}c`, parseColor, formatColor, { animatable: true });
  def(`${n}a`, "inline", `${n}a`, parseAlpha, formatAlpha, { animatable: true });
}
def("alpha", "inline", "alpha", parseAlpha, formatAlpha, { animatable: true });

// border, shadow, blur
numTag("bord");
numTag("xbord");
numTag("ybord");
numTag("shad");
numTag("xshad");
numTag("yshad");
numTag("be");
numTag("blur");

// rotation and shear
numTag("frx");
numTag("fry");
numTag("frz");
numTag("fr", "frz");
numTag("fax");
numTag("fay");

// reset, animation, drawing
def("r", "inline", "reset", a => a, v => String(v));
def("t", "inline", "transform", parseTransform, formatTransform);
def("p", "inline", "drawing", a => (a.trim() === "" ? 0 : parseInt10(a)), v => String(v));
def("pbo", "inline", "baseline", a => parseNum(a), v => formatNum(v as number));

// karaoke (centiseconds)
for (const name of ["k", "K", "kf", "ko"]) {
  def(name, "inline", "karaoke", a => parseNum(a), v => formatNum(v as number));
}
def("kt", "inline", "karaokeStart", a => parseNum(a), v => formatNum(v as number));

export const TAGS: ReadonlyMap<string, TagDef> = new Map(defs.map(d => [d.name, d]));

export const tagDef = (name: string): TagDef | undefined => TAGS.get(name);

/** `\a` (SSA numbering) → `\an` (numpad) */
export const LEGACY_ALIGN: Readonly<Record<number, number>> = {
  1: 1, 2: 2, 3: 3, 5: 7, 6: 8, 7: 9, 9: 4, 10: 5, 11: 6,
};

export function legacyAlignOf(an: number): number | undefined {
  for (const [a, value] of Object.entries(LEGACY_ALIGN)) if (value === an) return Number(a);
  return undefined;
}

// ── composite arguments ─────────────────────────────────────────

function parseFontSize(args: string): FontSize | undefined {
  const s = args.trim();
  if (s === "") return null;
  const v = parseNum(s);
  if (v === undefined) return undefined;
  return s[0] === "+" || s[0] === "-" ? { rel: v } : v;
}

function formatFontSize(value: unknown): string {
  if (value === null) return "";
  if (typeof value === "number") return formatNum(value);
  const rel = (value as { rel: number }).rel;
  return (rel >= 0 ? "+" : "") + formatNum(rel);
}

function parseClip(args: string): Clip | undefined {
  const parts = parenArgs(args);
  if (!parts) return undefined;
  if (parts.length === 4) {
    const rect = parts.map(parseNum);
    return rect.every(v => v !== undefined) ? { rect: rect as [number, number, number, number] } : undefined;
  }
  if (parts.length === 1 && parts[0].trim()) return { path: parts[0].trim() };
  if (parts.length === 2) {
    const scale = parseInt10(parts[0]);
    return scale !== undefined && parts[1].trim() ? { scale, path: parts[1].trim() } : undefined;
  }
  return undefined;
}

function formatClip(value: unknown): string {
  const clip = value as Clip;
  if ("rect" in clip) return formatList(clip.rect);
  return clip.scale !== undefined ? formatList([clip.scale, clip.path]) : `(${clip.path})`;
}

function parseTransform(args: string): Transform | undefined {
  const parts = parenArgs(args);
  if (!parts) return undefined;
  const inner = parts.join(",");
  const slash = inner.indexOf("\\");
  if (slash < 0) return undefined;
  const head = inner.slice(0, slash).split(",");
  // `0,500,` splits into ["0","500",""]: the empty tail is the comma before the tags
  if (head[head.length - 1].trim() !== "") return undefined;
  const nums = head.slice(0, -1).map(parseNum);
  if (nums.some(v => v === undefined)) return undefined;
  const value: Transform = { tags: tokenizeBlock(inner.slice(slash)).map(tokenOf) };
  if (nums.length === 1) value.accel = nums[0];
  else if (nums.length === 2 || nums.length === 3) {
    value.t1 = nums[0];
    value.t2 = nums[1];
    if (nums.length === 3) value.accel = nums[2];
  } else if (nums.length !== 0) return undefined;
  return value;
}

function formatTransform(value: unknown): string {
  const t = value as Transform;
  const head: number[] = [];
  if (t.t1 !== undefined && t.t2 !== undefined) head.push(t.t1, t.t2);
  if (t.accel !== undefined) head.push(t.accel);
  const tags = t.tags.map(formatToken).join("");
  return "(" + [...head.map(formatNum), tags].join(",") + ")";
}

// ── tokens ──────────────────────────────────────────────────────

/**
 * Interprets one block item. A tag read with an unusual spelling (`\fs 20`, `&hff&`) keeps
 * that spelling in `raw` until its value is changed, so an untouched tag is written back
 * exactly as it came even when the line around it is edited.
 */
export function tokenOf(item: BlockItem): TagToken {
  if (item.kind === "comment") return { k: "note", raw: item.raw };
  const tagDefinition = item.name ? TAGS.get(item.name) : undefined;
  if (!tagDefinition) return { k: "raw", raw: item.raw };
  const value = tagDefinition.parse(item.args);
  if (value === undefined) return { k: "raw", raw: item.raw };
  const token: KnownTag = { k: "tag", n: item.name, v: value };
  if (formatToken(token) !== item.raw) token.raw = item.raw;
  return token;
}

export function formatToken(token: TagToken): string {
  if (token.k !== "tag") return token.raw;
  if (token.raw !== undefined) return token.raw;
  const tagDefinition = TAGS.get(token.n);
  return tagDefinition ? "\\" + token.n + tagDefinition.format(token.v) : "";
}

/** Writes a parsed value as a fresh token (for edits; reading always goes through tokenOf) */
export const tag = (n: string, v: unknown): KnownTag => ({ k: "tag", n, v });
