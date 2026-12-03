// "This line only": style fields written as tags at the head of one line, instead of a style
// of its own. The style panel reads and writes the same field vocabulary as for a style
// (styleFields: "&HAABBGGRR" colours, -1/0 flags ...); this module turns it into the tags
// libass reads at offset 0 (`\fn \fs \b \1c \1a \bord \frz` ...), the line's `\an`, and the
// event's margins.
//
// A value equal to the style's is not written: dragging a slider back to where the style has
// it leaves no tag behind. Lanes are immutable; every function returns a new one.

import { formatAssColor, parseAssColor } from '../color.ts';
import type { LaneAss } from '../types.ts';
import type { InlineOp, LineSlot, LineTags } from './eventText.ts';
import { LEGACY_ALIGN, tag, type KnownTag, type TagToken } from './tags.ts';

/** The style fields a line can override */
export const LINE_FIELDS = [
  "fontname", "fontsize", "bold", "italic", "underline", "strikeout",
  "primarycolour", "secondarycolour", "outlinecolour", "backcolour",
  "outline", "shadow", "scalex", "scaley", "spacing", "angle",
  "alignment", "marginl", "marginr", "marginv",
  // Not style fields: only a line can have them (a style's value is 0)
  "frx", "fry", "fax", "fay", "blur",
] as const;

/** What a style "has" for the fields only a line can set */
const LINE_ONLY: Readonly<Record<string, string>> = { frx: "0", fry: "0", fax: "0", fay: "0", blur: "0" };

/** The style's fields plus the zeros of the line-only ones */
export const withLineDefaults = (base: FieldValues): Record<string, string> => ({ ...LINE_ONLY, ...base });

export type LineField = typeof LINE_FIELDS[number];

const LINE_FIELD_SET: ReadonlySet<string> = new Set(LINE_FIELDS);
export const isLineField = (key: string): key is LineField => LINE_FIELD_SET.has(key);

export type FieldValues = Readonly<Record<string, string>>;
export type FieldPatch = Readonly<Record<string, string | number | null>>;

/** Plain fields set by one head tag (the second name is an alias that also sets it) */
const SIMPLE: Readonly<Record<string, readonly string[]>> = {
  fontname: ["fn"], fontsize: ["fs"],
  bold: ["b"], italic: ["i"], underline: ["u"], strikeout: ["s"],
  outline: ["bord"], shadow: ["shad"], spacing: ["fsp"], angle: ["frz", "fr"],
  scalex: ["fscx"], scaley: ["fscy"],
  frx: ["frx"], fry: ["fry"], fax: ["fax"], fay: ["fay"], blur: ["blur"],
};
const FLAGS = new Set(["bold", "italic", "underline", "strikeout"]);
const COLOURS: Readonly<Record<string, number>> = {
  primarycolour: 1, secondarycolour: 2, outlinecolour: 3, backcolour: 4,
};
const MARGINS: Readonly<Record<string, 0 | 1 | 2>> = { marginl: 0, marginr: 1, marginv: 2 };

const num = (value: string | number | undefined) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

/** Style flag field (-1/0, or a weight for bold) → tag value */
function flagTag(value: number): number {
  return value === -1 || value === 1 ? 1 : value;
}
/** Tag value → style flag field */
function flagField(value: number): string {
  return value === 1 ? "-1" : String(value);
}

/** The ops at offset 0, in order */
const headOps = (lane: LaneAss | undefined): InlineOp[] => (lane?.inline ?? []).filter(op => op.at === 0);

function alignOf(line: LineTags | undefined): number | null {
  const a = line?.align;
  if (!a) return null;
  return a.n === "a" ? LEGACY_ALIGN[Number(a.v)] ?? null : Number(a.v);
}

/**
 * The fields this line sets for itself, in the style's vocabulary. `base` is the style's
 * fields (a colour tag sets the colour or the alpha alone; the rest comes from the style).
 */
export function lineOverrides(lane: LaneAss | undefined, base: FieldValues): Partial<Record<LineField, string>> {
  const out: Partial<Record<LineField, string>> = {};
  const colour: Record<number, { hex?: string; alpha?: number }> = {};
  for (const op of headOps(lane)) {
    for (const token of op.tags) {
      if (token.k !== "tag") continue;
      const { n, v } = token;
      if (n === "r") {
        for (const key of Object.keys(out)) delete out[key as LineField];
        for (const key of Object.keys(colour)) delete colour[Number(key)];
        continue;
      }
      if (n === "fsc") {
        if (v === null) { delete out.scalex; delete out.scaley; } else out.scalex = out.scaley = String(v);
        continue;
      }
      const c = /^([1-4])?c$/.exec(n);
      if (c) {
        const slot = Number(c[1] ?? 1);
        colour[slot] = { ...colour[slot], hex: v === null ? undefined : String(v) };
        continue;
      }
      const a = /^([1-4])a$/.exec(n);
      if (a || n === "alpha") {
        for (const slot of a ? [Number(a[1])] : [1, 2, 3, 4]) {
          colour[slot] = { ...colour[slot], alpha: v === null ? undefined : Number(v) };
        }
        continue;
      }
      for (const [field, names] of Object.entries(SIMPLE)) {
        if (!names.includes(n)) continue;
        const key = field as LineField;
        if (v === null) delete out[key];
        else if (typeof v === "object") continue;   // `\fs+5`: relative, not a value of its own
        else out[key] = FLAGS.has(field) ? flagField(Number(v)) : String(v);
      }
    }
  }
  for (const [field, slot] of Object.entries(COLOURS)) {
    const own = colour[slot];
    if (!own || (own.hex === undefined && own.alpha === undefined)) continue;
    const style = parseAssColor(base[field]);
    const rgb = own.hex ? parseAssColor(hexToAss(own.hex)) : style;
    const alpha = own.alpha !== undefined ? 1 - own.alpha / 255 : style.a;
    out[field as LineField] = formatAssColor({ r: rgb.r, g: rgb.g, b: rgb.b, a: alpha });
  }
  const align = alignOf(lane?.line);
  if (align !== null) out.alignment = String(align);
  lane?.margin?.forEach((m, i) => {
    if (m) out[(["marginl", "marginr", "marginv"] as const)[i]] = String(m);
  });
  return out;
}

/** "#rrggbb" → "&H00BBGGRR" */
function hexToAss(hex: string): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? `&H00${m[3]}${m[2]}${m[1]}`.toUpperCase() : "&H00FFFFFF";
}

const hexOfColour = (field: string): string => {
  const c = parseAssColor(field);
  const h = (n: number) => Math.round(n).toString(16).padStart(2, "0");
  return "#" + h(c.r) + h(c.g) + h(c.b);
};
const alphaByte = (field: string) => Math.round((1 - parseAssColor(field).a) * 255);

const isTag = (token: TagToken, names: readonly string[]): boolean => token.k === "tag" && names.includes(token.n);

/** Drops empty parts; null when nothing is left that says anything about the line */
export function cleanLane(lane: LaneAss): LaneAss | null {
  const out: LaneAss = { ...lane };
  if (out.inline && !out.inline.length) delete out.inline;
  if (out.line && !Object.keys(out.line).length) delete out.line;
  if (out.margin && !out.margin.some(Boolean)) delete out.margin;
  if (!out.layer) delete out.layer;
  if (!out.effect) delete out.effect;
  if (out.actor === undefined) delete out.actor;
  if (!out.noFx) delete out.noFx;
  if (!out.comment) delete out.comment;
  return Object.keys(out).length ? out : null;
}

/** A line tag set (token) or removed (null) */
export function withLineTag(lane: LaneAss | undefined, slot: LineSlot, token: KnownTag | null): LaneAss {
  const line: LineTags = { ...lane?.line };
  if (token) line[slot] = token;
  else delete line[slot];
  return { ...lane, line };
}

/**
 * Writes style fields onto one line. `base` is the style's fields: a value equal to it
 * removes the line's own tag instead of writing one; null always removes it.
 */
export function setLineFields(lane: LaneAss | undefined, patch: FieldPatch, base: FieldValues): LaneAss {
  const rest = (lane?.inline ?? []).filter(op => op.at !== 0);
  let head: TagToken[] = headOps(lane).flatMap(op => op.tags);
  let line: LineTags = { ...lane?.line };
  let margin: [number, number, number] = [...(lane?.margin ?? [0, 0, 0])] as [number, number, number];
  const same = (key: string, value: string | number) => {
    const b = base[key] ?? LINE_ONLY[key];
    if (b === undefined) return false;
    const nv = Number(value), nb = Number(b);
    if (String(value).trim() !== "" && b.trim() !== "" && Number.isFinite(nv) && Number.isFinite(nb)) {
      return FLAGS.has(key) ? flagTag(nv) === flagTag(nb) : nv === nb;
    }
    return String(value).trim().toLowerCase() === b.trim().toLowerCase();
  };

  for (const [key, value] of Object.entries(patch)) {
    if (!isLineField(key)) continue;
    if (key === "alignment") {
      if (value === null || same(key, value)) delete line.align;
      else line = { ...line, align: tag("an", num(value)) };
      continue;
    }
    if (key in MARGINS) {
      margin[MARGINS[key]] = value === null || same(key, value) ? 0 : Math.round(num(value));
      continue;
    }
    const slot = COLOURS[key];
    if (slot) {
      // A `\alpha` sets all four alphas: spell it out first so this one can change alone
      const all = head.find(t => isTag(t, ["alpha"])) as KnownTag | undefined;
      if (all) {
        head = head.flatMap(t => (t === all ? [1, 2, 3, 4].map(i => tag(`${i}a`, all.v)) : [t]));
      }
      head = head.filter(t => !isTag(t, slot === 1 ? ["c", "1c", "1a"] : [`${slot}c`, `${slot}a`]));
      if (value === null) continue;
      const v = String(value);
      if (hexOfColour(v) !== hexOfColour(base[key] ?? "")) head.push(tag(`${slot}c`, hexOfColour(v)));
      if (alphaByte(v) !== alphaByte(base[key] ?? "")) head.push(tag(`${slot}a`, alphaByte(v)));
      continue;
    }
    const names = SIMPLE[key];
    if (!names) continue;
    if (key === "scalex" || key === "scaley") {
      // `\fsc` sets both: keep the other half as its own tag
      const fsc = head.find(t => isTag(t, ["fsc"])) as KnownTag | undefined;
      if (fsc) {
        const other = key === "scalex" ? "fscy" : "fscx";
        head = head.flatMap(t => (t === fsc ? (fsc.v === null ? [] : [tag(other, fsc.v)]) : [t]));
      }
    }
    head = head.filter(t => !isTag(t, names));
    if (value === null || same(key, value)) continue;
    const v = key === "fontname" ? String(value).trim() : FLAGS.has(key) ? flagTag(num(value)) : num(value);
    head.push(tag(names[0], v));
  }

  const inline: InlineOp[] = head.length ? [{ at: 0, tags: head }, ...rest] : rest;
  const next: LaneAss = { ...lane, inline, line, margin };
  return cleanLane(next) ?? {};
}

/** Whether the line sets any of these fields for itself */
export const overridesAny = (lane: LaneAss | undefined, base: FieldValues, keys: readonly string[]): boolean => {
  const own = lineOverrides(lane, base);
  return keys.some(key => key in own);
};

const round = (value: number) => Math.round(value);

/**
 * The line moved by (dx, dy) PlayRes px: its `\pos` point or both `\move` points shift; a
 * line placed by margins or alignment gets a `\pos` at its anchor (where it is now) plus the
 * offset, which is what dragging it in Aegisub does too.
 */
export function movedLane(lane: LaneAss | undefined, anchor: { x: number; y: number }, dx: number,
  dy: number): LaneAss {
  const position = lane?.line?.position;
  if (position?.n === "move") {
    const v = position.v as number[];
    const next = [v[0] + round(dx), v[1] + round(dy), v[2] + round(dx), v[3] + round(dy), ...v.slice(4)];
    return withLineTag(lane, "position", tag("move", next));
  }
  const from = position?.n === "pos" ? position.v as number[] : [anchor.x, anchor.y];
  return withLineTag(lane, "position", tag("pos", position ? [from[0] + round(dx), from[1] + round(dy)] : [round(from[0] + dx), round(from[1] + dy)]));
}
