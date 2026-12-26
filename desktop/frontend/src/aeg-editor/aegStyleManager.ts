import {
  cloneAssStyleDefinition, ensureAssStyleFields, importAssDocument, updateAssStyle,
  type SharedAssStyle, type SharedSubtitleDocument,
} from "../subtitles/sharedDocument.ts";
import { ASS_FMT_DEFAULT, ASS_STYLE_FORMAT } from "../subtitles/constants.ts";
import { FIELD_FALLBACK } from "../subtitles/styles.ts";
export { aegStyleStorageName, setAegStyleStorageName } from "../subtitles/aegStyleStorage.ts";

export type AegStyleReferenceChoice = "update" | "keep" | "cancel";
export interface AegStyleRenameResult {
  document: SharedSubtitleDocument;
  /** Events whose actual Style field changed and therefore need NNK projection reconciliation. */
  changedEventIDs: string[];
}

export type AegStyleMove = "up" | "down" | "top" | "bottom" | "sort";

export { getAegSystemFontBytes, getAegSystemFontFamilies, getAegSystemFontFamiliesFromFaces } from "./aegSystemFonts.ts";
export type { AegLocalFontAccess, AegLocalFontFace } from "./aegSystemFonts.ts";

export const AEG_STYLE_ENCODING_OPTIONS = [
  ["0", "ANSI"], ["1", "Default"], ["2", "Symbol"],
  ["77", "Mac"], ["128", "Shift_JIS"], ["129", "Hangeul"], ["130", "Johab"],
  ["134", "GB2312"], ["136", "Chinese BIG5"], ["161", "Greek"], ["162", "Turkish"],
  ["163", "Vietnamese"], ["177", "Hebrew"], ["178", "Arabic"], ["186", "Baltic"],
  ["204", "Russian"], ["222", "Thai"], ["238", "East European"], ["255", "OEM"],
] as const;

/** Native Style Manager clipboard data is a sequence of bare 23-field Style rows. */
export function serializeAegStyleClipboard(source: SharedSubtitleDocument, selectedIDs: readonly string[]): string {
  return source.styles.filter(style => selectedIDs.includes(style.id)).map(style => `Style: ${ASS_FMT_DEFAULT.map(field => {
    const index = style.format.findIndex(name => name.trim().toLowerCase() === field);
    return style.fields[field] ?? style.rawValues[index] ?? FIELD_FALLBACK[field] ?? "";
  }).join(",")}`).join("\r\n");
}

const STYLE_INT_FIELDS = new Set(["bold", "italic", "underline", "strikeout", "borderstyle", "alignment", "marginl", "marginr", "marginv", "encoding"]);
const STYLE_COLOR_FIELDS = new Set(["primarycolour", "secondarycolour", "outlinecolour", "backcolour"]);
const ASS_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const ASS_INTEGER = /^[+-]?\d+$/;

function validNativeStyleRow(line: string): boolean {
  const match = /^\s*style\s*:\s*(.*)$/i.exec(line);
  if (!match) return false;
  const values = match[1].split(",").map(value => value.trim());
  if (values.length !== ASS_FMT_DEFAULT.length) return false;
  return values.every((value, index) => {
    const field = ASS_FMT_DEFAULT[index];
    if (STYLE_COLOR_FIELDS.has(field)) return /^&H[0-9A-F]{6,8}$/i.test(value);
    if (STYLE_INT_FIELDS.has(field)) return ASS_INTEGER.test(value);
    if (index === 2 || ["scalex", "scaley", "spacing", "angle", "outline", "shadow"].includes(field)) {
      return ASS_NUMBER.test(value) && Number.isFinite(Number(value));
    }
    return true;
  });
}

/** Accept native bare Style rows and Style rows copied from an ASS file. */
export function parseAegStyleClipboard(text: string): { styles: SharedAssStyle[]; rejectedLines: number } {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const styles: SharedAssStyle[] = [];
  let rejectedLines = 0;
  for (const line of lines) {
    if (!validNativeStyleRow(line)) { rejectedLines++; continue; }
    const parsed = importAssDocument(`[V4+ Styles]\n${ASS_STYLE_FORMAT}\n${line}`);
    if (parsed.styles[0]) styles.push(parsed.styles[0]);
    else rejectedLines++;
  }
  return { styles, rejectedLines };
}

/** Map a preview surface to a matching render and PlayRes size so CSS never distorts glyphs. */
export function resolveAegStylePreviewViewport(width: number, height: number, devicePixelRatio = 1) {
  const cssWidth = Number.isFinite(width) && width > 0 ? width : 640;
  const cssHeight = Number.isFinite(height) && height > 0 ? height : 360;
  const scale = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const pixelWidth = Math.max(1, Math.round(cssWidth * scale));
  const pixelHeight = Math.max(1, Math.round(cssHeight * scale));
  const playResY = 360;
  return {
    width: pixelWidth,
    height: pixelHeight,
    playResX: Math.max(1, Math.round(playResY * pixelWidth / pixelHeight)),
    playResY,
  };
}

/** Render the draft in libass at a centered, margin-free viewport with a matching aspect ratio. */
export function buildAegStylePreviewAss(
  fields: Record<string, string>, text: string, playResX = 640, playResY = 360,
): string {
  const style = ASS_FMT_DEFAULT.map(field => {
    if (field === "name") return "Default";
    if (field === "alignment") return "5";
    if (field.startsWith("margin")) return "0";
    return fields[field] ?? "";
  }).join(",");
  const previewText = text.replace(/\r\n?/g, "\n").replaceAll("\n", "\\N");
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${playResX}\nPlayResY: ${playResY}\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n`
    + `[V4+ Styles]\n${ASS_STYLE_FORMAT}\nStyle: ${style}\n\n`
    + `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`
    + `Dialogue: 0,0:00:00.00,0:00:10.00,Default,,0,0,0,,{\\q2}${previewText}\n`;
}

export function normalizeAegStyleEditorFields(fields: Record<string, string>): Record<string, string> {
  const normalized = normalizeAegStyleNameFields(fields);
  if (normalized.borderstyle !== undefined) {
    normalized.borderstyle = Number.parseInt(normalized.borderstyle, 10) === 3 ? "3" : "1";
  }
  if (normalized.encoding !== undefined) {
    const value = String(Number.parseInt(normalized.encoding, 10));
    normalized.encoding = AEG_STYLE_ENCODING_OPTIONS.some(([allowed]) => allowed === value)
      ? value : AEG_STYLE_ENCODING_OPTIONS[0][0];
  }
  return normalized;
}

/** Normalize only ASS fields whose values cannot contain commas. */
export function normalizeAegStyleNameFields(fields: Record<string, string>): Record<string, string> {
  const normalized = { ...fields };
  if (normalized.name !== undefined) normalized.name = normalizeAegStyleName(normalized.name);
  if (normalized.fontname !== undefined) normalized.fontname = normalizeAegStyleName(normalized.fontname);
  return normalized;
}

/** Aeg editor entry values cannot contain ASS columns, so internal commas normalize to semicolons before commit. */
export function normalizeAegStyleName(value: string): string {
  return value.replaceAll(",", ";");
}

interface AegStyleDecimalParts { coefficient: bigint; scale: number }

function aegStyleDecimalParts(value: string): AegStyleDecimalParts | undefined {
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i.exec(value.trim());
  if (!match) return undefined;
  const exponent = Number(match[5] ?? "0");
  const fraction = match[3] ?? match[4] ?? "";
  let scale = fraction.length - exponent;
  if (!Number.isSafeInteger(scale) || Math.abs(scale) > 10000) return undefined;
  const digits = `${match[2] ?? "0"}${fraction}`;
  let coefficient = BigInt(digits || "0");
  if (match[1] === "-") coefficient = -coefficient;
  if (scale < 0) {
    coefficient *= 10n ** BigInt(-scale);
    scale = 0;
  }
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale--;
  }
  return { coefficient, scale };
}

function aegStyleDecimalText({ coefficient, scale }: AegStyleDecimalParts): string {
  const negative = coefficient < 0n;
  const digits = (negative ? -coefficient : coefficient).toString();
  const padded = scale ? digits.padStart(scale + 1, "0") : digits;
  const split = padded.length - scale;
  const integer = (scale ? padded.slice(0, split) : padded).replace(/^0+(?=\d)/, "");
  const fraction = scale ? padded.slice(split) : "";
  return `${negative ? "-" : ""}${integer || "0"}${fraction ? `.${fraction}` : ""}`;
}

function compareAegStyleDecimalParts(left: AegStyleDecimalParts, right: AegStyleDecimalParts): number {
  const commonScale = Math.max(left.scale, right.scale);
  const a = left.coefficient * 10n ** BigInt(commonScale - left.scale);
  const b = right.coefficient * 10n ** BigInt(commonScale - right.scale);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Format a numeric editor value with a minimum display precision, preserving every meaningful decimal. */
export function formatAegStyleNumberDisplay(value: string | undefined, minimumFractionDigits = 0): string {
  const text = value ?? "0";
  if (text.trim() === "") return text;
  const parts = aegStyleDecimalParts(text);
  if (!parts) return text;
  let formatted = aegStyleDecimalText(parts);
  if (minimumFractionDigits > 0) {
    const decimalIndex = formatted.indexOf(".");
    if (decimalIndex < 0) formatted += `.${"0".repeat(minimumFractionDigits)}`;
    else {
      const fractionalLength = formatted.length - decimalIndex - 1;
      if (fractionalLength < minimumFractionDigits) formatted += "0".repeat(minimumFractionDigits - fractionalLength);
    }
  }
  return formatted;
}

/** Apply a decimal spinner step exactly; display precision never limits the stored value. */
export function adjustAegStyleNumber(
  value: string | undefined, direction: -1 | 1, step: string, min: number, max: number, minimumFractionDigits = 0,
): string {
  const currentText = value?.trim() || "0";
  const parsedCurrent = aegStyleDecimalParts(currentText);
  if (!parsedCurrent && ASS_NUMBER.test(currentText)) return value ?? "0";
  const current = parsedCurrent ?? { coefficient: 0n, scale: 0 };
  const increment = aegStyleDecimalParts(step) ?? { coefficient: 1n, scale: 0 };
  const scale = Math.max(current.scale, increment.scale);
  const next = {
    coefficient: current.coefficient * 10n ** BigInt(scale - current.scale)
      + BigInt(direction) * increment.coefficient * 10n ** BigInt(scale - increment.scale),
    scale,
  };
  const minimum = aegStyleDecimalParts(String(min))!;
  const maximum = aegStyleDecimalParts(String(max))!;
  const bounded = compareAegStyleDecimalParts(next, minimum) < 0 ? minimum
    : compareAegStyleDecimalParts(next, maximum) > 0 ? maximum : next;
  return formatAegStyleNumberDisplay(aegStyleDecimalText(bounded), minimumFractionDigits);
}

/** Decide whether a spinner step stays within bounds without floating-point rounding. */
export function canAdjustAegStyleNumber(
  value: string | undefined, direction: -1 | 1, min: number, max: number,
): boolean {
  const text = value?.trim() || "0";
  const current = aegStyleDecimalParts(text);
  if (!current) {
    if (ASS_NUMBER.test(text)) return false;
    const parsed = Number(text);
    const base = Number.isFinite(parsed) ? parsed : 0;
    return direction > 0 ? base < max : base > min;
  }
  const bound = aegStyleDecimalParts(String(direction > 0 ? max : min))!;
  return direction > 0 ? compareAegStyleDecimalParts(current, bound) < 0
    : compareAegStyleDecimalParts(current, bound) > 0;
}

function assertAegStyleNameAvailable(
  source: SharedSubtitleDocument,
  name: string,
  exceptStyleID?: string,
): string {
  const normalizedName = normalizeAegStyleName(name);
  const key = normalizedName.toLowerCase();
  if (source.styles.some(style => style.id !== exceptStyleID
    && normalizeAegStyleName(style.fields.name).toLowerCase() === key)) {
    throw new Error(`样式「${normalizedName}」已存在`);
  }
  return normalizedName;
}

export function aegStyleRenameHasReferences(source: SharedSubtitleDocument, styleID: string, nextName: string): boolean {
  const current = source.styles.find(style => style.id === styleID);
  const normalizedName = normalizeAegStyleName(nextName);
  if (!current || current.fields.name === normalizedName) return false;
  return source.events.some(event => event.fields.style === current.fields.name
    || hasResetStyleReference(event.text, current.fields.name));
}

export const newAegStyleFields = (): Record<string, string> => ({
  name: "Default", fontname: "Arial", fontsize: "48",
  primarycolour: "&H00FFFFFF", secondarycolour: "&H000000FF",
  outlinecolour: "&H00000000", backcolour: "&H00000000",
  bold: "0", italic: "0", underline: "0", strikeout: "0",
  scalex: "100", scaley: "100", spacing: "0", angle: "0",
  borderstyle: "1", outline: "2", shadow: "2", alignment: "2",
  marginl: "10", marginr: "10", marginv: "10", encoding: "1",
});

/** Fill standard fields omitted by custom ASS Format rows while preserving vendor columns. */
export function completeAegStyleEditorFields(fields: Record<string, string>): Record<string, string> {
  return normalizeAegStyleEditorFields({ ...newAegStyleFields(), ...fields });
}

/** Remove one document Style definition without rewriting the Event.Style or Text fields that use it. */
export function deleteAegStyleDefinition(
  source: SharedSubtitleDocument,
  styleID: string,
): SharedSubtitleDocument {
  if (!source.styles.some(style => style.id === styleID)) throw new Error(`未知的 ASS 样式 ${styleID}`);
  const document = structuredClone(source);
  document.styles = document.styles.filter(style => style.id !== styleID);
  document.nodes = document.nodes.filter(node => node.kind !== "style" || node.styleId !== styleID);
  return document;
}

/** Apply the fixed Aeg current-script rename branches while leaving unrecognized ASS text byte-for-byte intact. */
export function renameAegStyleDefinition(
  source: SharedSubtitleDocument,
  styleID: string,
  nextName: string,
  referenceChoice: AegStyleReferenceChoice,
): AegStyleRenameResult | null {
  const current = source.styles.find(style => style.id === styleID);
  if (!current) throw new Error(`未知的 ASS 样式 ${styleID}`);
  const normalizedName = assertAegStyleNameAvailable(source, nextName, styleID);

  const oldName = current.fields.name;
  const renamed = normalizedName !== oldName;
  const references = renamed ? source.events.filter(event =>
    event.fields.style === oldName || hasResetStyleReference(event.text, oldName)) : [];
  if (references.length && referenceChoice === "cancel") return null;

  const document = structuredClone(source);
  const style = document.styles.find(candidate => candidate.id === styleID)!;
  style.fields.name = normalizedName;
  const nameIndex = style.format.findIndex(field => field.trim().toLowerCase() === "name");
  if (nameIndex >= 0) style.rawValues[nameIndex] = normalizedName;
  style.originalLine = style.prefix + style.rawValues.join(",");

  const changedEventIDs: string[] = [];
  if (references.length && referenceChoice === "update") {
    for (const sourceEvent of references) {
      const event = document.events.find(candidate => candidate.id === sourceEvent.id)!;
      if (event.fields.style === oldName) {
        event.fields.style = normalizedName;
        changedEventIDs.push(event.id);
      }
      event.text = replaceResetStyleReferences(event.text, oldName, normalizedName);
    }
  }
  return { document, changedEventIDs };
}

/** Explicitly copy one machine Style into the document, extending its Format without losing either side's extra columns. */
export function copyAegStyleDefinition(
  sourceStyle: SharedAssStyle,
  destinationSource: SharedSubtitleDocument,
  overwrite = false,
): SharedSubtitleDocument {
  const document = structuredClone(destinationSource);
  const sourceFields = normalizeAegStyleNameFields(sourceStyle.fields);
  const name = sourceFields.name;
  const nameKey = name.toLowerCase();
  let target = document.styles.find(style => normalizeAegStyleName(style.fields.name).toLowerCase() === nameKey);
  if (target && !overwrite) throw new Error(`样式「${name}」已存在`);

  if (!target) {
    if (document.styles.length) {
      target = cloneAssStyleDefinition(document, document.styles[0].fields.name, name);
    } else {
      target = appendFirstStyleSection(document, sourceStyle);
    }
  }

  const priorFormat = [...target.format];
  const priorValues = [...target.rawValues];
  const sourceValues = new Map(sourceStyle.format.map((field, index) => [
    field.trim().toLowerCase(), sourceStyle.rawValues[index] ?? sourceStyle.fields[field.trim().toLowerCase()] ?? "",
  ]));
  const allFields = [...priorFormat];
  const seen = new Set(allFields.map(field => field.trim().toLowerCase()));
  for (const field of sourceStyle.format) {
    const key = field.trim().toLowerCase();
    if (!seen.has(key)) { allFields.push(field); seen.add(key); }
  }
  if (allFields.length !== priorFormat.length) {
    target.format = allFields;
    target.rawValues = allFields.map(field => {
      const key = field.trim().toLowerCase();
      const oldIndex = priorFormat.findIndex(candidate => candidate.trim().toLowerCase() === key);
      return oldIndex >= 0 ? priorValues[oldIndex] ?? "" : sourceValues.get(key) ?? sourceStyle.fields[key] ?? "";
    });
    target.originalLine = target.prefix + target.rawValues.join(",");
    target = ensureAssStyleFields(document, target.id);
  }
  updateAssStyle(document, target.id, { ...sourceFields, name });
  return document;
}

/** A newly created Style starts from f437ba4's AssStyle defaults, independent of either source collection. */
export function createAegStyleDefinition(
  source: SharedSubtitleDocument,
  name = "Default",
): SharedSubtitleDocument {
  const fields: Record<string, string> = { ...newAegStyleFields(), name };
  const format = ASS_STYLE_FORMAT.replace(/^format:\s*/i, "").split(",").map(field => field.trim());
  const rawValues = format.map(field => fields[field.toLowerCase()] ?? "");
  const style: SharedAssStyle = {
    id: "new-style", format, fields, prefix: "Style: ", rawValues,
    originalLine: "Style: " + rawValues.join(","), ending: "\n",
  };
  return copyAegStyleDefinition(style, source);
}

/** Apply editor fields to a document Style, adding standard fields while retaining unrecognized Format columns. */
export function updateAegStyleDefinition(
  source: SharedSubtitleDocument,
  styleID: string,
  fields: Record<string, string>,
): SharedSubtitleDocument {
  const normalizedFields = normalizeAegStyleEditorFields(fields);
  const document = structuredClone(source);
  let style = document.styles.find(candidate => candidate.id === styleID);
  if (!style) throw new Error(`未知的 ASS 样式 ${styleID}`);
  if (normalizedFields.name !== undefined) assertAegStyleNameAvailable(source, normalizedFields.name, styleID);
  if (Object.keys(normalizedFields).some(key => !style!.format.some(field => field.trim().toLowerCase() === key.toLowerCase())))
    style = ensureAssStyleFields(document, styleID);
  updateAssStyle(document, styleID, normalizedFields);
  return document;
}

/** Move a contiguous selection within its original Style Format section, so rows never inherit another section's Format. */
export function reorderAegStyleDefinitions(
  source: SharedSubtitleDocument,
  selectedIDs: readonly string[],
  move: AegStyleMove,
): SharedSubtitleDocument {
  const document = structuredClone(source);
  const selected = new Set(selectedIDs);
  if (!selected.size && move !== "sort") return document;
  const groups = styleGroups(document);
  if (move === "sort") {
    const groupIDs = [...new Set(groups.values())];
    for (const group of groupIDs) {
      const positions = document.styles.flatMap((style, index) => groups.get(style.id) === group ? [index] : []);
      const ordered = positions.map(index => document.styles[index]);
      ordered.sort((left, right) => compareStyleNames(left.fields.name, right.fields.name));
      positions.forEach((index, offset) => { document.styles[index] = ordered[offset]; });
      replaceStyleGroupNodes(document, groups, group, ordered);
    }
    return document;
  }
  if (!selected.size) return document;
  if ([...selected].some(id => !document.styles.some(style => style.id === id)))
    throw new Error("样式选择已过期，请重新选择");

  const selectedGroups = new Set([...selected].map(id => groups.get(id)));
  if (selectedGroups.size !== 1) throw new Error("不同 Format 区段中的样式不能一起移动");
  const group = [...selectedGroups][0];
  if (group === undefined) throw new Error("样式缺少 Format 区段，无法安全移动");
  const positions = document.styles.flatMap((style, index) => groups.get(style.id) === group ? [index] : []);
  const ordered = positions.map(index => document.styles[index]);
  const selectionPositions = ordered.flatMap((style, index) => selected.has(style.id) ? [index] : []);
  const first = selectionPositions[0];
  const last = selectionPositions.at(-1)!;
  if (selectionPositions.length !== last - first + 1)
    throw new Error("只能移动连续选择的样式");
  if (move === "up" && first > 0) {
    const block = ordered.splice(first, last - first + 1);
    ordered.splice(first - 1, 0, ...block);
  } else if (move === "down" && last < ordered.length - 1) {
    const block = ordered.splice(first, last - first + 1);
    ordered.splice(first + 1, 0, ...block);
  } else if (move === "top") ordered.unshift(...ordered.splice(first, last - first + 1));
  else if (move === "bottom") ordered.push(...ordered.splice(first, last - first + 1));

  for (const [offset, index] of positions.entries()) document.styles[index] = ordered[offset];
  replaceStyleGroupNodes(document, groups, group, ordered);
  return document;
}

function replaceStyleGroupNodes(
  document: SharedSubtitleDocument, groups: ReadonlyMap<string, number>, group: number, ordered: readonly SharedAssStyle[],
) {
  let currentSection = "";
  const groupNodePositions: number[] = [];
  document.nodes.forEach((node, index) => {
    if (node.kind === "raw") {
      const heading = /^\s*\[([^\]]+)]\s*$/.exec(node.text)?.[1]?.trim().toLowerCase();
      if (heading !== undefined) currentSection = heading;
    } else if (node.kind === "style" && ["v4+ styles", "v4.00+ styles", "v4 styles"].includes(currentSection)
      && groups.get(node.styleId) === group) {
      groupNodePositions.push(index);
    }
  });
  if (groupNodePositions.length !== ordered.length) throw new Error("样式 Format 区段结构不完整，无法安全移动");
  groupNodePositions.forEach((index, offset) => {
    const node = document.nodes[index];
    if (node.kind === "style") node.styleId = ordered[offset].id;
  });
}

/** std::string name ordering in f437ba4 is UTF-8 byte order (Unicode scalar order). */
function compareStyleNames(left: string, right: string): number {
  const a = Array.from(left, character => character.codePointAt(0)!);
  const b = Array.from(right, character => character.codePointAt(0)!);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

function styleGroups(document: SharedSubtitleDocument): Map<string, number> {
  const groups = new Map<string, number>();
  let section = "";
  let group = 0;
  for (const node of document.nodes) {
    if (node.kind === "raw") {
      const heading = /^\s*\[([^\]]+)]\s*$/.exec(node.text)?.[1]?.trim().toLowerCase();
      if (heading !== undefined) {
        section = heading;
      } else if (["v4+ styles", "v4.00+ styles", "v4 styles"].includes(section)
        && /^\s*format\s*:/i.test(node.text)) group++;
    } else if (node.kind === "style") groups.set(node.styleId, group);
  }
  return groups;
}

function appendFirstStyleSection(document: SharedSubtitleDocument, source: SharedAssStyle): SharedAssStyle {
  const ids = new Set(document.styles.map(style => style.id));
  let suffix = document.styles.length;
  let id = `manager-style-${suffix++}`;
  while (ids.has(id)) id = `manager-style-${suffix++}`;
  const style: SharedAssStyle = {
    ...structuredClone(source), id, format: [...source.format], fields: { ...source.fields },
    rawValues: [...source.rawValues], ending: source.ending || "\n",
  };
  style.originalLine = style.prefix + style.rawValues.join(",");
  let insertion = document.nodes.findIndex(node => node.kind === "raw" && /^\s*\[events\]\s*$/i.test(node.text));
  if (insertion < 0) insertion = document.nodes.length;
  document.nodes.splice(insertion, 0,
    { kind: "raw", text: "[V4+ Styles]", ending: "\n" },
    { kind: "raw", text: `Format: ${source.format.join(", ")}`, ending: "\n" },
    { kind: "style", styleId: id },
    { kind: "raw", text: "", ending: "\n" });
  document.styles.push(style);
  return style;
}

function hasResetStyleReference(text: string, styleName: string): boolean {
  return replaceResetStyleReferences(text, styleName, "\u0000") !== text;
}

function replaceResetStyleReferences(text: string, styleName: string, nextName: string): string {
  let output = "";
  let cursor = 0;
  for (let open = text.indexOf("{", cursor); open >= 0; open = text.indexOf("{", cursor)) {
    const close = text.indexOf("}", open + 1);
    if (close < 0) break;
    const body = text.slice(open + 1, close);
    if (!body.includes("\\")) {
      output += text.slice(cursor, close + 1);
      cursor = close + 1;
      continue;
    }
    output += text.slice(cursor, open + 1);
    output += rewriteResetTagSequence(body, styleName, nextName) + "}";
    cursor = close + 1;
  }
  return output + text.slice(cursor);
}

function rewriteResetTagSequence(sequence: string, styleName: string, nextName: string): string {
  let output = "";
  let start = 0;
  let depth = 0;
  for (let index = 1; index <= sequence.length; index++) {
    const character = sequence[index];
    if (depth > 0) {
      if (character === ")") depth--;
    } else if (character === "(") depth++;
    else if (character === "\\" || index === sequence.length) {
      output += rewriteResetTag(sequence.slice(start, index), styleName, nextName);
      start = index;
    }
  }
  return output + sequence.slice(start);
}

function rewriteResetTag(tag: string, styleName: string, nextName: string): string {
  if (tag.startsWith("\\t(")) {
    let depth = 0;
    let close = -1;
    for (let index = 2; index < tag.length; index++) {
      if (tag[index] === "(") depth++;
      else if (tag[index] === ")" && --depth === 0) { close = index; break; }
    }
    if (close >= 0) {
      return tag.slice(0, 3) + rewriteResetTagSequence(tag.slice(3, close), styleName, nextName) + tag.slice(close);
    }
  }
  if (!tag.startsWith("\\r")) return tag;
  const parameter = tag.slice(2);
  if (parameter.trim() !== styleName) return tag;
  const leading = parameter.match(/^\s*/)?.[0] ?? "";
  const trailing = parameter.match(/\s*$/)?.[0] ?? "";
  return `\\r${leading}${nextName}${trailing}`;
}
