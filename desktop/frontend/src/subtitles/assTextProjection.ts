import {
  encodeAssTextStyleOverride, parseAssTextOverrideTag,
  type AssTextStyleField,
} from "./assTextOverrides.ts";

export type NnkAssTextScope = "plain" | "uniform" | "local" | "unsupported";

export interface NnkAssTextProjection {
  text: string;
  scope: NnkAssTextScope;
  displayable: boolean;
  editable: boolean;
}

interface VisibleUnit {
  text: string;
  rawStart: number;
  rawEnd: number;
  styleKey: string;
  styleOverrides: ReadonlyMap<string, string>;
  rotationTagged: boolean;
}

export interface AssOverrideToken {
  name: string;
  value: string;
  rawValue: string;
}

export interface AssTextPosition {
  x: number;
  y: number;
  xRaw: string;
  yRaw: string;
}

interface OverrideBlock {
  start: number;
  end: number;
  scope: "uniform" | "local" | "unsupported";
  textOverrides: Array<{ name: string; value: string }>;
  eventOverrides: Array<{ name: string; value: string }>;
  position?: AssTextPosition;
  drawingLevel?: number;
}

export interface AssTextProjectionOptions {
  /** Effective parent Style Angle, used to distinguish equal values from local rotation spans. */
  inheritedAngle?: string | number;
}

interface AssTextScan {
  projection: NnkAssTextProjection;
  units: VisibleUnit[];
  blocks: OverrideBlock[];
  uniformOverrides: Record<string, string> | null;
  rotationValue: string | null | undefined;
  conflictingAlignment: boolean;
  conflictingRotation: boolean;
  hasPostTextRotation: boolean;
  position: AssTextPosition | null;
  conflictingPosition: boolean;
}

const knownTagNames = [
  "xbord", "ybord", "xshad", "yshad", "iclip", "fscx", "fscy", "frx", "fry", "frz", "fr", "fax", "fay",
  "alpha", "move", "pos", "org", "clip", "blur", "bord", "shad", "be", "fe", "fsc", "fsp", "an", "fs", "fn",
  "kf", "ko", "1a", "2a", "3a", "4a", "1c", "2c", "3c", "4c", "c", "b", "i", "u", "s", "K", "k", "p", "q", "r", "t",
].sort((left, right) => right.length - left.length);

const numericValueTags = new Set([
  "xbord", "ybord", "xshad", "yshad", "frx", "fry", "frz", "fr", "fax", "fay", "blur", "bord", "shad", "be",
  "fsc", "fscx", "fscy", "fsp", "fs", "fe", "an", "kf", "ko", "k", "K", "p", "q", "b", "i", "u", "s",
]);
const colourValueTags = new Set(["alpha", "1a", "2a", "3a", "4a", "1c", "2c", "3c", "4c", "c"]);
const parenthesizedValueTags = new Set(["iclip", "move", "pos", "org", "clip", "t"]);

/** Parse one static, absolute Event position while retaining its source precision. */
export function parseAssTextPosition(value: string): AssTextPosition | null {
  const coordinate = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?";
  const match = new RegExp(`^\\(\\s*(${coordinate})\\s*,\\s*(${coordinate})\\s*\\)$`).exec(value.trim());
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y, xRaw: match[1], yRaw: match[2] };
}

function hasPlausibleTagValueStart(name: string, value: string): boolean {
  if (!value || value.startsWith("\\")) return true;
  if (numericValueTags.has(name)) return /^-?(?:\d|\.\d)/.test(value);
  if (colourValueTags.has(name)) return /^&H/i.test(value);
  if (parenthesizedValueTags.has(name)) return value.startsWith("(");
  return true;
}

/** Parse the tag sequence inside one ASS override block, leaving value validation to the tag rules. */
export function parseAssOverrideBody(content: string): AssOverrideToken[] | null {
  if (!content || !content.includes("\\")) return null;
  const tags: AssOverrideToken[] = [];
  let cursor = 0;
  while (cursor < content.length) {
    while (/\s/.test(content[cursor] ?? "")) cursor++;
    if (cursor >= content.length) break;
    if (content[cursor] !== "\\") return null;
    cursor++;
    const remainder = content.slice(cursor);
    const name = knownTagNames.find(candidate => remainder.startsWith(candidate)
      && hasPlausibleTagValueStart(candidate, remainder.slice(candidate.length)));
    if (!name) return null;
    cursor += name.length;
    const nextTag = content.indexOf("\\", cursor);
    const end = nextTag < 0 ? content.length : nextTag;
    const rawValue = content.slice(cursor, end);
    tags.push({ name, value: rawValue.trim(), rawValue });
    cursor = end;
  }
  return tags.length ? tags : null;
}

function readOverrideBlock(content: string, start: number, end: number): OverrideBlock {
  const tags = parseAssOverrideBody(content);
  if (!tags) return { start, end, scope: "unsupported", textOverrides: [], eventOverrides: [] };
  let local = false;
  let unsupported = false;
  let drawingLevel: number | undefined;
  const textOverrides: Array<{ name: string; value: string }> = [];
  const eventOverrides: Array<{ name: string; value: string }> = [];
  let position: AssTextPosition | undefined;
  for (const { name, value } of tags) {
    if (name === "an") {
      const alignment = parseAssTextOverrideTag(name, value);
      if (alignment) eventOverrides.push({ name: alignment.name, value: alignment.value });
      else unsupported = true;
      continue;
    }
    if (name === "pos") {
      const parsed = parseAssTextPosition(value);
      if (!parsed || position) unsupported = true;
      else position = parsed;
      continue;
    }
    const styleOverride = parseAssTextOverrideTag(name, value);
    if (styleOverride) {
      if (styleOverride.field === "alignment")
        eventOverrides.push({ name: styleOverride.name, value: styleOverride.value });
      else textOverrides.push({ name: styleOverride.name, value: styleOverride.value });
      continue;
    }
    if (["k", "K", "kf", "ko"].includes(name) && /^\d+$/.test(value)) {
      local = true;
      continue;
    }
    if (name === "p") {
      if (/^-?\d+$/.test(value)) drawingLevel = Number(value);
      else unsupported = true;
      unsupported = true;
      continue;
    }
    unsupported = true;
  }

  return {
    start, end,
    scope: unsupported ? "unsupported" : local ? "local" : "uniform",
    textOverrides,
    eventOverrides,
    ...(position ? { position } : {}),
    ...(drawingLevel === undefined ? {} : { drawingLevel }),
  };
}

function textStyleKey(state: ReadonlyMap<string, string>): string {
  return JSON.stringify([...state.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

function appendPlainText(units: VisibleUnit[], raw: string, start: number, end: number,
  styleKey: string, styleOverrides: ReadonlyMap<string, string>, rotationTagged: boolean) {
  for (let cursor = start; cursor < end;) {
    const escape = raw[cursor] === "\\" ? raw[cursor + 1] : undefined;
    if (escape === "N" || escape === "n") {
      units.push({ text: "\n", rawStart: cursor, rawEnd: cursor + 2, styleKey,
        styleOverrides: new Map(styleOverrides), rotationTagged });
      cursor += 2;
    } else if (escape === "h") {
      units.push({ text: "\u00a0", rawStart: cursor, rawEnd: cursor + 2, styleKey,
        styleOverrides: new Map(styleOverrides), rotationTagged });
      cursor += 2;
    } else {
      units.push({ text: raw[cursor], rawStart: cursor, rawEnd: cursor + 1, styleKey,
        styleOverrides: new Map(styleOverrides), rotationTagged });
      cursor++;
    }
  }
}

function normalizedAngleState(value: string | number): string {
  const raw = String(value).trim();
  const numeric = Number(raw);
  return Number.isFinite(numeric) ? String(numeric) : raw;
}

function scanAssText(raw: string, options: AssTextProjectionOptions = {}): AssTextScan {
  const units: VisibleUnit[] = [];
  const blocks: OverrideBlock[] = [];
  let drawingLevel = 0;
  let hasDrawing = false;
  let cursor = 0;
  const textStyle = new Map<string, string>();
  if (options.inheritedAngle !== undefined)
    textStyle.set("frz", normalizedAngleState(options.inheritedAngle));
  let rotationTagged = false;
  let hasPostTextRotation = false;
  let eventAlignment: string | undefined;
  let conflictingAlignment = false;
  let position: AssTextPosition | null = null;
  let conflictingPosition = false;

  while (cursor < raw.length) {
    if (raw[cursor] === "{") {
      const close = raw.indexOf("}", cursor);
      if (close < 0) {
        if (drawingLevel === 0) appendPlainText(units, raw, cursor, raw.length,
          textStyleKey(textStyle), textStyle, rotationTagged);
        else hasDrawing = true;
        break;
      }
      const content = raw.slice(cursor + 1, close);
      const block = readOverrideBlock(content, cursor, close + 1);
      blocks.push(block);
      if (block.position) {
        if (position) conflictingPosition = true;
        else position = block.position;
      }
      if (units.length > 0 && block.textOverrides.some(override => override.name === "frz"))
        hasPostTextRotation = true;
      for (const override of block.textOverrides) {
        textStyle.set(override.name, override.value);
        if (override.name === "frz") rotationTagged = true;
      }
      for (const override of block.eventOverrides) {
        if (override.name === "an") {
          if (eventAlignment !== undefined && eventAlignment !== override.value) conflictingAlignment = true;
          eventAlignment = override.value;
        }
      }
      if (block.drawingLevel !== undefined) drawingLevel = block.drawingLevel;
      cursor = close + 1;
      continue;
    }

    const next = raw.indexOf("{", cursor + 1);
    const end = next < 0 ? raw.length : next;
    if (drawingLevel === 0) appendPlainText(units, raw, cursor, end,
      textStyleKey(textStyle), textStyle, rotationTagged);
    else hasDrawing = true;
    cursor = end;
  }

  const text = units.map(unit => unit.text).join("");
  const unsupported = hasDrawing || conflictingAlignment || conflictingPosition || hasPostTextRotation
    || blocks.some(block => block.scope === "unsupported");
  const rotationStates = new Set(units.map(unit => unit.styleOverrides.get("frz") ?? null));
  const conflictingRotation = rotationStates.size > 1;
  const rotationValue = conflictingRotation || hasPostTextRotation
    ? null
    : units.some(unit => unit.rotationTagged) ? units[0]?.styleOverrides.get("frz")
      : undefined;
  let scope: NnkAssTextScope;
  if (unsupported) scope = "unsupported";
  else if (blocks.some(block => block.scope === "local")) scope = "local";
  else if (!blocks.length) scope = "plain";
  else if (!text.length) scope = "unsupported";
  else {
    scope = new Set(units.map(unit => unit.styleKey)).size === 1 ? "uniform" : "local";
  }

  const styleIsUniform = units.length > 0 && new Set(units.map(unit => unit.styleKey)).size === 1;
  return {
    projection: { text, scope, displayable: !hasDrawing, editable: scope === "plain" || scope === "uniform" },
    units,
    blocks,
    uniformOverrides: !unsupported && styleIsUniform
      ? (() => {
        const overrides = Object.fromEntries(units[0].styleOverrides);
        if (!units.some(unit => unit.rotationTagged)) delete overrides.frz;
        return { ...overrides, ...(eventAlignment === undefined ? {} : { an: eventAlignment }) };
      })()
      : null,
    rotationValue,
    conflictingAlignment,
    conflictingRotation,
    hasPostTextRotation,
    position,
    conflictingPosition,
  };
}

/** Match Aegisub 3.4.2's plain-block projection while reporting whether NNK can safely edit it. */
export function projectAssTextForNnk(
  raw: string,
  options: AssTextProjectionOptions = {},
): NnkAssTextProjection {
  return scanAssText(raw, options).projection;
}

/** Return supported static Text tags effective across all visible glyphs; local/unknown formatting returns null. */
export function uniformAssTextOverrides(
  raw: string,
  options: AssTextProjectionOptions = {},
): Readonly<Record<string, string>> | null {
  return scanAssText(raw, options).uniformOverrides;
}

/** Return a visible-text-wide angle, null when glyphs differ, or undefined without an effective Text tag. */
export function uniformAssTextRotation(
  raw: string,
  options: AssTextProjectionOptions = {},
): string | null | undefined {
  return scanAssText(raw, options).rotationValue;
}

/** Return whether the Event contains multiple whole-line alignment values. */
export function hasConflictingAssTextAlignment(raw: string): boolean {
  return scanAssText(raw).conflictingAlignment;
}

/** Return whether visible glyphs have different effective Z-rotation values. */
export function hasConflictingAssTextRotation(
  raw: string,
  options: AssTextProjectionOptions = {},
): boolean {
  return scanAssText(raw, options).conflictingRotation;
}

/** Return whether a static Z-rotation tag follows body text or a hard line break. */
export function hasPostTextAssRotation(raw: string): boolean {
  return scanAssText(raw).hasPostTextRotation;
}

/** Return the original tags for static fields whose effective row value varies across visible text. */
export function nonUniformAssTextOverrideTags(
  raw: string,
  options: AssTextProjectionOptions = {},
): string[] {
  const scan = scanAssText(raw, options);
  if (scan.projection.scope !== "local") return [];

  const fields = new Set<AssTextStyleField>();
  for (const unit of scan.units) {
    for (const [name, value] of unit.styleOverrides) {
      const tag = parseAssTextOverrideTag(name, value);
      if (tag) fields.add(tag.field);
    }
  }

  const varyingFields = new Set<AssTextStyleField>();
  for (const field of fields) {
    const states = scan.units.map(unit => [...unit.styleOverrides]
      .filter(([name, value]) => parseAssTextOverrideTag(name, value)?.field === field)
      .sort(([left], [right]) => left.localeCompare(right)));
    if (new Set(states.map(state => JSON.stringify(state))).size > 1) varyingFields.add(field);
  }

  return scan.blocks.flatMap(block => block.textOverrides
    .filter(({ name, value }) => {
      const tag = parseAssTextOverrideTag(name, value);
      return !!tag && varyingFields.has(tag.field);
    })
    .map(({ name }) => name));
}

/** Replace or clear exactly one supported row-property tag while preserving all other Event.Text. */
export function replaceAssTextStyleOverride(
  raw: string,
  field: AssTextStyleField,
  value: string | number | null,
  options: AssTextProjectionOptions = {},
): string | null {
  const rotationScan = field === "angle" ? scanAssText(raw, options) : null;
  if (rotationScan && !rotationScan.projection.editable) return null;
  const lastVisibleEnd = rotationScan?.units.at(-1)?.rawEnd ?? 0;
  const encoded = value === null ? [] : encodeAssTextStyleOverride(field, value);
  if (encoded === null) return null;

  let output = "";
  let cursor = 0;
  while (cursor < raw.length) {
    const open = raw.indexOf("{", cursor);
    const closeBeforeOpen = raw.indexOf("}", cursor);
    if (closeBeforeOpen >= 0 && (open < 0 || closeBeforeOpen < open)) return null;
    const plainEnd = open < 0 ? raw.length : open;
    const plain = raw.slice(cursor, plainEnd);
    for (let index = 0; index < plain.length; index++) {
      if (plain[index] !== "\\") continue;
      if (plain[index + 1] !== "N") return null;
      index++;
    }
    output += plain;
    if (open < 0) break;
    const close = raw.indexOf("}", open + 1);
    if (close < 0) return null;
    const body = raw.slice(open + 1, close);
    const tokens = parseAssOverrideBody(body);
    if (!tokens) return null;
    if (field === "angle" && open >= lastVisibleEnd) {
      if (tokens.some(token => !parseAssTextOverrideTag(token.name, token.value)
        && !(token.name === "pos" && parseAssTextPosition(token.value))
        && !(["k", "K", "kf", "ko"].includes(token.name) && /^\d+$/.test(token.value)))) return null;
      output += raw.slice(open, close + 1);
      cursor = close + 1;
      continue;
    }
    const retained: string[] = [];
    for (const token of tokens) {
      const parsed = parseAssTextOverrideTag(token.name, token.value);
      if (parsed?.field === field) continue;
      if (!parsed && token.name === "pos" && parseAssTextPosition(token.value)) {
        retained.push(`\\${token.name}${token.rawValue.trimEnd()}`);
        continue;
      }
      if (!parsed && !(["k", "K", "kf", "ko"].includes(token.name) && /^\d+$/.test(token.value))) return null;
      retained.push(`\\${token.name}${token.rawValue.trimEnd()}`);
    }
    if (retained.length) output += `{${retained.join("")}}`;
    cursor = close + 1;
  }
  return encoded.length ? `{${encoded.join("")}}${output}` : output;
}

/** Replace a single absolute Event position without changing other Text tags or body bytes. */
export function replaceAssTextPosition(
  raw: string,
  position: { x: number; y: number },
): string | null {
  if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
  const scan = scanAssText(raw);
  if (!scan.projection.editable || scan.conflictingPosition) return null;
  if (scan.position?.x === position.x && scan.position.y === position.y) return raw;

  const encoded = `\\pos(${String(position.x)},${String(position.y)})`;
  let cursor = 0;
  while (cursor < raw.length) {
    const open = raw.indexOf("{", cursor);
    const closeBeforeOpen = raw.indexOf("}", cursor);
    if (closeBeforeOpen >= 0 && (open < 0 || closeBeforeOpen < open)) return null;
    if (open < 0) break;
    const close = raw.indexOf("}", open + 1);
    if (close < 0) return null;
    const body = raw.slice(open + 1, close);
    const tokens = parseAssOverrideBody(body);
    if (!tokens) return null;
    if (tokens.some(token => token.name === "pos")) {
      const start = body.indexOf("\\pos");
      if (start < 0 || start !== body.lastIndexOf("\\pos")) return null;
      const end = body.indexOf("\\", start + 4);
      const rawValue = body.slice(start + 4, end < 0 ? body.length : end);
      if (!parseAssTextPosition(rawValue)) return null;
      const leading = /^\s*/.exec(rawValue)?.[0] ?? "";
      const trailing = /\s*$/.exec(rawValue)?.[0] ?? "";
      const tag = `\\pos${leading}(${String(position.x)},${String(position.y)})${trailing}`;
      const nextBody = body.slice(0, start) + tag + body.slice(end < 0 ? body.length : end);
      return raw.slice(0, open + 1) + nextBody + raw.slice(close);
    }
    cursor = close + 1;
  }
  return `{${encoded}}${raw}`;
}

function encodeNnkText(text: string): string {
  return text.replace(/\r\n?|\n/g, "\\N");
}

/** Replace clean text safely; return the original bytes whenever the visible body is unchanged. */
export function replaceAssTextFromNnk(
  raw: string,
  text: string,
  options: AssTextProjectionOptions = {},
): string | null {
  const scan = scanAssText(raw, options);
  const replacement = projectAssTextForNnk(text);
  if (!replacement.editable || !replacement.displayable || replacement.text !== text) return null;
  if (scan.projection.text === text) return raw;
  if (!scan.projection.editable) return null;
  if (!scan.units.length) return scan.blocks.length ? null : encodeNnkText(text);
  if (scan.projection.scope === "plain") return encodeNnkText(text);

  const first = scan.units[0].rawStart;
  const last = scan.units[scan.units.length - 1].rawEnd;
  const retainedInternalBlocks = scan.blocks
    .filter(block => block.start >= first && block.end <= last)
    .map(block => raw.slice(block.start, block.end))
    .join("");
  return raw.slice(0, first) + retainedInternalBlocks + encodeNnkText(text) + raw.slice(last);
}

/** Map a clean NNK selection back to the corresponding raw ASS Text offsets for Aeg. */
export function assTextSelectionForNnk(raw: string, start: number, end: number): { start: number; end: number } {
  const { units } = scanAssText(raw);
  const boundedStart = Math.max(0, Math.min(Math.trunc(start), units.length));
  const boundedEnd = Math.max(boundedStart, Math.min(Math.trunc(end), units.length));
  const rawStart = boundedStart < units.length ? units[boundedStart].rawStart : units.at(-1)?.rawEnd ?? raw.length;
  const rawEnd = boundedEnd > boundedStart ? units[boundedEnd - 1].rawEnd : rawStart;
  return { start: rawStart, end: rawEnd };
}

/** Map raw Aeg Text offsets back to the clean body offsets used by NNK. */
export function nnkTextSelectionForAss(raw: string, start: number, end: number): { start: number; end: number } {
  const { units } = scanAssText(raw);
  const boundedStart = Math.max(0, Math.min(Math.trunc(start), raw.length));
  const boundedEnd = Math.max(boundedStart, Math.min(Math.trunc(end), raw.length));
  const cleanOffset = (rawOffset: number) => units.findIndex(unit => rawOffset < unit.rawEnd) < 0
    ? units.length
    : units.findIndex(unit => rawOffset < unit.rawEnd);
  return { start: cleanOffset(boundedStart), end: Math.max(cleanOffset(boundedStart), cleanOffset(boundedEnd)) };
}
