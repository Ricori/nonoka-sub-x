import { formatAssColor, parseCssHex } from "./color.ts";
import type { AssStyle } from "./types.ts";

/** NNK row properties that have a single, static ASS Text representation. */
export type AssTextStyleField =
  | "fontname" | "fontsize" | "alignment" | "bold" | "italic" | "underline" | "strikeout"
  | "primarycolour" | "secondarycolour" | "outlinecolour" | "backcolour"
  | "scalex" | "scaley" | "spacing" | "outline" | "shadow" | "angle";

export interface ParsedAssTextOverrideTag {
  /** Canonical ASS tag name. `\c` is represented as `1c`. */
  name: string;
  field: AssTextStyleField;
  component: "value" | "rgb" | "alpha";
  value: string;
}

const NUMERIC_TAGS: Record<string, { field: AssTextStyleField; min: number; max: number }> = {
  fs: { field: "fontsize", min: 8, max: 400 },
  fscx: { field: "scalex", min: 10, max: 400 },
  fscy: { field: "scaley", min: 10, max: 400 },
  fsp: { field: "spacing", min: -20, max: 100 },
  bord: { field: "outline", min: 0, max: 40 },
  shad: { field: "shadow", min: 0, max: 40 },
  frz: { field: "angle", min: -360, max: 360 },
};

const COLOR_FIELDS: Record<string, AssTextStyleField> = {
  "1c": "primarycolour", "2c": "secondarycolour", "3c": "outlinecolour", "4c": "backcolour",
};
const ALPHA_FIELDS: Record<string, AssTextStyleField> = {
  "1a": "primarycolour", "2a": "secondarycolour", "3a": "outlinecolour", "4a": "backcolour",
};

const numericValue = (value: string, min: number, max: number): string | null => {
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? String(number) : null;
};

/** Validate and normalize one ASS Text tag against the controls NNK can edit. */
export function parseAssTextOverrideTag(name: string, rawValue: string): ParsedAssTextOverrideTag | null {
  const value = rawValue.trim();
  if (name === "an") {
    return /^[1-9]$/.test(value)
      ? { name, field: "alignment", component: "value", value }
      : null;
  }
  if (["b", "i", "u", "s"].includes(name)) {
    if (!/^(?:-1|0|1)$/.test(value)) return null;
    return {
      name, field: name === "b" ? "bold" : name === "i" ? "italic" : name === "u" ? "underline" : "strikeout",
      component: "value", value: value === "0" ? "0" : "1",
    };
  }
  if (name === "fn") {
    return value && !/[\\{}\r\n]/.test(value)
      ? { name, field: "fontname", component: "value", value }
      : null;
  }
  if (name === "fr") {
    const normalized = numericValue(value, -360, 360);
    return normalized === null ? null : { name: "frz", field: "angle", component: "value", value: normalized };
  }
  const numeric = NUMERIC_TAGS[name];
  if (numeric) {
    const normalized = numericValue(value, numeric.min, numeric.max);
    return normalized === null ? null
      : { name, field: numeric.field, component: "value", value: normalized };
  }
  const colorName = name === "c" ? "1c" : name;
  const colorField = COLOR_FIELDS[colorName];
  if (colorField) {
    const match = /^&H([0-9a-f]{6})&?$/i.exec(value);
    return match ? { name: colorName, field: colorField, component: "rgb", value: `&H${match[1].toUpperCase()}&` } : null;
  }
  const alphaField = ALPHA_FIELDS[name];
  if (alphaField) {
    const match = /^&H([0-9a-f]{2})&?$/i.exec(value);
    return match ? { name, field: alphaField, component: "alpha", value: `&H${match[1].toUpperCase()}&` } : null;
  }
  return null;
}

const tagNamesForField: Record<AssTextStyleField, readonly string[]> = {
  fontname: ["fn"], fontsize: ["fs"], alignment: ["an"], bold: ["b"], italic: ["i"], underline: ["u"], strikeout: ["s"],
  primarycolour: ["c", "1c", "1a"], secondarycolour: ["2c", "2a"],
  outlinecolour: ["3c", "3a"], backcolour: ["4c", "4a"],
  scalex: ["fscx"], scaley: ["fscy"], spacing: ["fsp"], outline: ["bord"], shadow: ["shad"], angle: ["fr", "frz"],
};

export const assTextTagsForField = (field: AssTextStyleField): readonly string[] => tagNamesForField[field];

/** Apply the uniform Text tag state to a StyleFields record without mutating its source. */
export function applyAssTextOverrides(
  parent: Record<string, string>,
  overrides: Readonly<Record<string, string>>,
): Record<string, string> {
  const result = { ...parent };
  const colors = new Map<AssTextStyleField, { rgb?: string; alpha?: string }>();
  for (const [name, rawValue] of Object.entries(overrides)) {
    const tag = parseAssTextOverrideTag(name, rawValue);
    if (!tag) continue;
    if (tag.component === "rgb" || tag.component === "alpha") {
      const state = colors.get(tag.field) ?? {};
      state[tag.component] = tag.value;
      colors.set(tag.field, state);
    } else result[tag.field] = tag.value;
  }
  for (const [field, colorState] of colors) {
    const parentColor = parseCssHex(result[field] ?? "");
    if (!parentColor) continue;
    const rgba = { ...parentColor };
    if (colorState.rgb) {
      const parsed = parseCssHex(colorState.rgb);
      if (parsed) { rgba.r = parsed.r; rgba.g = parsed.g; rgba.b = parsed.b; }
    }
    if (colorState.alpha) {
      const alpha = /^&H([0-9A-F]{2})&$/.exec(colorState.alpha);
      if (alpha) rgba.a = 1 - parseInt(alpha[1], 16) / 255;
    }
    result[field] = formatAssColor(rgba);
  }
  return result;
}

/** Apply geometry-affecting fields to the shared NNK layout model. */
export function applyAssTextOverridesToAssStyle(
  style: AssStyle,
  overrides: Readonly<Record<string, string>>,
): AssStyle {
  const fields = applyAssTextOverrides({
    fontname: style.font, fontsize: String(style.size), alignment: String(style.align),
    bold: String(style.bold), italic: String(style.italic),
    underline: String(style.underline), strikeout: String(style.strikeout),
    primarycolour: style.c1, outlinecolour: style.c3, backcolour: style.c4,
    scalex: String(style.scx), scaley: String(style.scy), spacing: String(style.sp),
    outline: String(style.outline), shadow: String(style.shadow),
  }, overrides);
  return {
    ...style,
    font: fields.fontname,
    size: Number(fields.fontsize),
    align: Number(fields.alignment),
    scx: Number(fields.scalex),
    scy: Number(fields.scaley),
    sp: Number(fields.spacing),
    c1: fields.primarycolour,
    c3: fields.outlinecolour,
    c4: fields.backcolour,
    outline: Number(fields.outline),
    shadow: Number(fields.shadow),
  };
}

/** Encode one row-property value as canonical ASS Text tags. */
export function encodeAssTextStyleOverride(field: AssTextStyleField, rawValue: string | number): string[] | null {
  const value = String(rawValue).trim();
  if (field === "alignment") return /^[1-9]$/.test(value) ? [`\\an${value}`] : null;
  if (["bold", "italic", "underline", "strikeout"].includes(field)) {
    if (!/^(?:-1|0|1)$/.test(value)) return null;
    const name = field === "bold" ? "b" : field === "italic" ? "i" : field === "underline" ? "u" : "s";
    return [`\\${name}${value === "0" ? "0" : "1"}`];
  }
  if (field === "fontname") {
    return value && !/[\\{}\r\n]/.test(value) ? [`\\fn${value}`] : null;
  }
  if (["primarycolour", "secondarycolour", "outlinecolour", "backcolour"].includes(field)) {
    const rgba = parseCssHex(value);
    if (!rgba) return null;
    const channel = field === "primarycolour" ? "1" : field === "secondarycolour" ? "2"
      : field === "outlinecolour" ? "3" : "4";
    const assColor = formatAssColor(rgba);
    const bbggrr = assColor.slice(4, 10);
    const aa = Math.round((1 - rgba.a) * 255).toString(16).toUpperCase().padStart(2, "0");
    return [`\\${channel}c&H${bbggrr}&`, `\\${channel}a&H${aa}&`];
  }
  const tag = Object.entries(NUMERIC_TAGS).find(([, info]) => info.field === field);
  if (!tag) return null;
  const normalized = numericValue(value, tag[1].min, tag[1].max);
  return normalized === null ? null : [`\\${tag[0]}${normalized}`];
}
