/**
 * Aeg 编辑和预览使用的临时 ASS 视图。
 *
 * 此处刻意不规范化 ASS。事件的 Text 会原样保留覆写标签，所有无法识别的
 * 段落和行都会作为原始文档节点保留。持久化时，共有正文及轨道写入 document.json
 * 共同字段，Aeg 专有的事件顺序、身份和非字幕事件写入 aeg_document。
 */

import { ASS_EVENT_FIELDS, ASS_FMT_DEFAULT, ASS_STYLE_FORMAT } from "./constants.ts";
import {
  FIELD_FALLBACK, composeSheet, CN_STYLE, ORIGIN_STYLE, resolveStyleIn,
} from "./styles.ts";
import {
  projectAssTextForNnk, replaceAssTextFromNnk,
  type AssTextProjectionOptions,
} from "./assTextProjection.ts";

export interface SharedAssStyle {
  id: string;
  format: string[];
  fields: Record<string, string>;
  prefix: string;
  rawValues: string[];
  originalLine: string;
  ending: string;
}

export interface SharedAssEvent {
  id: string;
  /** ASS 会刻意区分可编辑的模板 Comment 与 Dialogue。 */
  kind: "Dialogue" | "Comment";
  format: string[];
  fields: Record<string, string>;
  /** 原始 ASS Text，包含未知覆写标签和逗号。 */
  text: string;
  prefix: string;
  rawValues: string[];
  originalLine: string;
  ending: string;
}

export type SharedAssNode =
  | { kind: "raw"; text: string; ending: string }
  | { kind: "style"; styleId: string }
  /** Event nodes are ASS line slots; their line ending stays with the slot when Events are reordered. */
  | { kind: "event"; eventId: string; ending?: string };

export interface SharedSubtitleDocument {
  schema: 1;
  /** Stable namespace for row IDs projected from this imported ASS source. */
  sourceIdentity?: string;
  /** Original filename format, retained so a legacy .ssa import is never silently rebuilt as ASS. */
  sourceFormat?: "ass" | "ssa";
  /** Aeg-only per-document original-line display; absent legacy values mean visible. */
  aeg_show_original?: boolean;
  styles: SharedAssStyle[];
  events: SharedAssEvent[];
  /** Aeg 字幕表顺序；绝不从 NNK 轨道或时间推断。 */
  eventOrder: string[];
  nodes: SharedAssNode[];
  /** Last ASS input snapshot used by the explicit official Karaoke Templater macro. */
  karaokeTemplaterInputFingerprint?: string;
  /** Last video dimensions observed by the macro; undefined means not yet observed. */
  karaokeTemplaterVideoSize?: KaraokeTemplaterVideoSize | null;
  [extension: string]: unknown;
}

/** The shared row created for an ASS Event also anchors later tasks from that same source. */
export function sharedSegmentIDForAssEvent(eventID: string, sourceIdentity?: string): string {
  const source = sourceIdentity ? `${sourceIdentity}-` : "";
  return `aeg-row-${source}${encodeURIComponent(eventID)}`;
}

/** Use the unique parent Style Angle when resolving per-glyph static rotation tags. */
export function assTextProjectionOptionsForEvent(
  document: SharedSubtitleDocument,
  event: Pick<SharedAssEvent, "fields">,
): AssTextProjectionOptions {
  const styleName = event.fields.style?.trim() ?? "";
  const styles = document.styles.filter(style => style.fields.name === styleName);
  if (styles.length !== 1) return {};
  const inheritedAngle = styles[0].fields.angle?.trim() || "0";
  return { inheritedAngle };
}

/** Resolve an Event only when its identity has one authoritative document slot. */
export function findUniqueAssEvent(document: SharedSubtitleDocument, eventID: string): SharedAssEvent | null {
  const matches = document.events.filter(event => event.id === eventID);
  if (matches.length !== 1 || document.eventOrder.filter(id => id === eventID).length !== 1
    || document.nodes.filter(node => node.kind === "event" && node.eventId === eventID).length !== 1)
    return null;
  return matches[0];
}

/** Match Aegisub 3.4.2 Dialogue margins: integer values clamped to this range. */
export const ASS_DIALOGUE_MARGIN_MIN = -9_999;
export const ASS_DIALOGUE_MARGIN_MAX = 99_999;

export function parseAssDialogueMargin(raw: string): number | null {
  if (!/^[+-]?\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= ASS_DIALOGUE_MARGIN_MIN && value <= ASS_DIALOGUE_MARGIN_MAX
    ? value : null;
}

export type KaraokeTemplaterResultState = "none" | "current" | "outdated";
export interface KaraokeTemplaterVideoSize { width: number; height: number }

export interface AssProjectionSegment { t0: number; t1: number; ja: string; zh: string }

/** NNK 投影中的可编辑双语字幕段；身份和参考元数据不依赖 ASS 行顺序。 */
export interface NnkProjectionSegment extends AssProjectionSegment {
  id: string;
  k?: import("./types.ts").KaraokeUnit[];
  words?: unknown[];
  low_conf?: boolean;
  /** Aeg-only detached full source reference retained when an Event is split or joined. */
  aeg_source_reference?: { text: string; lowConfidence: boolean };
  ass_event_ids: Partial<Record<"ja" | "zh", string>>;
  [extension: string]: unknown;
}

/** NNK 轨道只表达说话人、用途和样式分配，不承载 ASS Layer。 */
export interface NnkProjectionTrack {
  id: string;
  name: string;
  ja: { hidden: boolean; style: string | null; output?: boolean };
  zh: { hidden: boolean; style: string | null; output?: boolean };
  hja?: number;
  hzh?: number;
  segs: NnkProjectionSegment[];
}

/** 公开编辑命令刻意使用 ASS 概念，绝不暴露存储 ID。 */
export type AssDocumentEdit =
  | { kind: "style-field"; style: string; field: string; value: string }
  | { kind: "event-text"; tableIndex: number; text: string }
  | { kind: "event-order"; tableOrder: number[] };

interface InputLine { text: string; ending: string }

const keyOf = (name: string) => name.trim().toLowerCase();

function linesOf(input: string): InputLine[] {
  const lines: InputLine[] = [];
  let start = 0;
  for (let index = 0; index < input.length; index++) {
    if (input[index] !== "\r" && input[index] !== "\n") continue;
    const ending = input[index] === "\r" && input[index + 1] === "\n" ? "\r\n" : input[index];
    lines.push({ text: input.slice(start, index), ending });
    index += ending.length - 1;
    start = index + 1;
  }
  if (start < input.length) lines.push({ text: input.slice(start), ending: "" });
  return lines;
}

function sectionName(line: string): string | null {
  const match = /^\s*\[([^\]]+)]\s*$/.exec(line);
  return match ? match[1].trim().toLowerCase() : null;
}

function formatOf(line: string): string[] | null {
  const match = /^\s*format\s*:\s*(.*)$/i.exec(line);
  if (!match) return null;
  return match[1].split(",").map(value => value.trim()).filter(Boolean);
}

function recordPrefix(line: string, names: readonly string[]): { prefix: string; body: string } | null {
  const match = /^\s*([a-z]+)\s*:\s*(.*)$/i.exec(line);
  if (!match || !names.some(name => name.toLowerCase() === match[1].toLowerCase())) return null;
  return { prefix: line.slice(0, line.length - match[2].length), body: match[2] };
}

/** 只拆分声明的 ASS 列所对应的分隔符。 */
function valuesOf(body: string, fieldCount: number): string[] {
  if (fieldCount <= 1) return [body];
  const values: string[] = [];
  let cursor = 0;
  for (let index = 0; index < fieldCount - 1; index++) {
    const separator = body.indexOf(",", cursor);
    if (separator < 0) {
      values.push(body.slice(cursor));
      while (values.length < fieldCount) values.push("");
      return values;
    }
    values.push(body.slice(cursor, separator));
    cursor = separator + 1;
  }
  values.push(body.slice(cursor));
  return values;
}

function fieldsOf(format: readonly string[], values: readonly string[]): Record<string, string> {
  return Object.fromEntries(format.map((name, index) => [keyOf(name), (values[index] ?? "").trim()]));
}

function isTemplaterOutputRow(event: SharedAssEvent): boolean {
  // Aegisub 3.4.2 parse_templates removes only this exact Dialogue/Effect pair before running.
  return event.kind === "Dialogue" && (event.fields.effect ?? "") === "fx";
}

function stableInputFingerprint(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index), 0x5bd1e995);
    second ^= second >>> 13;
  }
  return `${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
}

function fieldsInAssFormatOrder(fields: Record<string, string>, format: readonly string[]): Record<string, string> {
  const orderedKeys = new Set(format.map(keyOf).filter(key => Object.hasOwn(fields, key)));
  const keys = [
    ...orderedKeys,
    ...Object.keys(fields).filter(key => !orderedKeys.has(key))
      .sort((left, right) => left < right ? -1 : left > right ? 1 : 0),
  ];
  return Object.fromEntries(keys.map(key => [key, fields[key]]));
}

function karaokeTemplaterInputFingerprint(
  document: SharedSubtitleDocument,
  orderFields: (fields: Record<string, string>, format: readonly string[]) => Record<string, string> = fieldsInAssFormatOrder,
  includeLegacyTextField = false,
): string {
  let section = "";
  const info = document.nodes.flatMap((node, index) => {
    if (node.kind !== "raw") return [];
    const heading = /^\s*\[([^\]]+)]\s*$/.exec(node.text);
    if (heading) { section = heading[1].trim().toLowerCase(); return []; }
    if (section !== "script info") return [];
    const record = /^\s*([^:]+?)\s*:\s*(.*)$/.exec(node.text);
    return record ? [{ id: `info-node-${index}`, key: record[1].trim(), value: record[2].trim() }] : [];
  });
  const styles = document.styles.map(style => ({
    id: style.id, format: style.format, fields: orderFields(style.fields, style.format),
  }));
  const eventsByID = new Map(document.events.map(event => [event.id, event]));
  const events = document.eventOrder.flatMap(eventID => {
    const event = eventsByID.get(eventID);
    if (!event || isTemplaterOutputRow(event)) return [];
    const fields = { ...event.fields };
    if (includeLegacyTextField) {
      // Old ASS documents hashed Text twice: once in fields and once as event.text.
      // Recreate that shape only for compatibility checks against their saved baseline.
      if (!Object.hasOwn(fields, "text")) fields.text = event.text;
    } else {
      delete fields.text;
    }
    return [{
      id: event.id, kind: event.kind, format: event.format,
      fields: orderFields(fields, event.format), text: event.text,
    }];
  });
  return stableInputFingerprint(JSON.stringify({ info, styles, events }));
}

/** Record the ASS input snapshot used for imported results or a successful explicit Templater run. */
export function recordKaraokeTemplaterInput(
  document: SharedSubtitleDocument,
  videoSize?: KaraokeTemplaterVideoSize | null,
): void {
  document.karaokeTemplaterInputFingerprint = karaokeTemplaterInputFingerprint(document);
  if (videoSize !== undefined) {
    document.karaokeTemplaterVideoSize = videoSize ? { width: videoSize.width, height: videoSize.height } : null;
  }
}

/** Migrate saved ASS documents that predate tracking explicit Templater runs. */
export function ensureKaraokeTemplaterInputBaseline(document: SharedSubtitleDocument): void {
  if (!document.karaokeTemplaterInputFingerprint) recordKaraokeTemplaterInput(document);
}

/** Seed the first observed video size for imported results that predate this metadata. */
export function ensureKaraokeTemplaterVideoSizeBaseline(
  document: SharedSubtitleDocument,
  videoSize: KaraokeTemplaterVideoSize | null | undefined,
): boolean {
  const hasGeneratedRows = document.events.some(event => event.kind === "Dialogue"
    && isGeneratedAssEffect(event.fields.effect));
  if (!hasGeneratedRows || document.karaokeTemplaterVideoSize !== undefined || !videoSize
    || !Number.isFinite(videoSize.width) || !Number.isFinite(videoSize.height)
    || videoSize.width <= 0 || videoSize.height <= 0) return false;
  document.karaokeTemplaterVideoSize = { width: videoSize.width, height: videoSize.height };
  return true;
}

function sameKaraokeTemplaterVideoSize(
  left: KaraokeTemplaterVideoSize | null,
  right: KaraokeTemplaterVideoSize | null,
): boolean {
  // Go/Wails JSON map decoding may reorder object keys; dimensions are values, not serialized property order.
  return left === right || (!!left && !!right && left.width === right.width && left.height === right.height);
}

/** Report whether visible generated ASS rows may no longer match the current macro-visible inputs. */
export function karaokeTemplaterResultState(
  document: SharedSubtitleDocument,
  videoSize?: KaraokeTemplaterVideoSize | null,
): KaraokeTemplaterResultState {
  const hasGeneratedRows = document.events.some(event => event.kind === "Dialogue"
    && isGeneratedAssEffect(event.fields.effect));
  if (!hasGeneratedRows) return "none";
  if (!document.karaokeTemplaterInputFingerprint) return "current";
  if (document.karaokeTemplaterVideoSize !== undefined && videoSize !== undefined
    && !sameKaraokeTemplaterVideoSize(document.karaokeTemplaterVideoSize, videoSize ?? null)) return "outdated";
  if (document.karaokeTemplaterInputFingerprint === karaokeTemplaterInputFingerprint(document)) return "current";
  // Older packages hashed the Text field both inside `fields` and as `event.text`.
  // Keep those baselines valid while the shared document stores the body only once.
  if (document.karaokeTemplaterInputFingerprint === karaokeTemplaterInputFingerprint(document,
    fieldsInAssFormatOrder, true)) return "current";
  // Go/Wails may also have alphabetically ordered map fields in that old shape.
  return document.karaokeTemplaterInputFingerprint === karaokeTemplaterInputFingerprint(document,
    fields => fields, true) ? "current" : "outdated";
}

function eventValue(event: SharedAssEvent, name: string, index: number): string {
  if (keyOf(name) === "text") return event.text;
  return event.fields[keyOf(name)] ?? event.rawValues[index] ?? "";
}

function styleValue(style: SharedAssStyle, name: string, index: number): string {
  return style.fields[keyOf(name)] ?? style.rawValues[index] ?? "";
}

function unchanged(raw: string, value: string, isText = false): boolean {
  return (isText ? raw : raw.trim()) === value;
}

function renderEvent(event: SharedAssEvent): string {
  const values = event.format.map((name, index) => {
    const value = eventValue(event, name, index);
    const raw = event.rawValues[index] ?? "";
    return unchanged(raw, value, keyOf(name) === "text") ? raw : value;
  });
  const original = event.format.every((_, index) => values[index] === (event.rawValues[index] ?? ""))
    && event.originalLine === event.prefix + event.rawValues.join(",");
  return original ? event.originalLine : event.prefix + values.join(",");
}

function renderStyle(style: SharedAssStyle): string {
  const values = style.format.map((name, index) => {
    const value = styleValue(style, name, index);
    const raw = style.rawValues[index] ?? "";
    return unchanged(raw, value) ? raw : value;
  });
  const original = style.format.every((_, index) => values[index] === (style.rawValues[index] ?? ""));
  return original ? style.originalLine : style.prefix + values.join(",");
}

/**
 * 解析 ASS 文件时不解释 Text，也不丢弃陌生内容。`Comment` 事件、模板
 * Effects、生成行和 Aegisub Extradata 都能保留：仅 Style/Dialogue/Comment
 * 记录会被结构化，其他内容仍是有序的原始节点。
 */
export function importAssDocument(input: string, onEvent?: (line: number, event: SharedAssEvent) => void): SharedSubtitleDocument {
  const document: SharedSubtitleDocument = {
    schema: 1,
    sourceIdentity: `ass-${stableInputFingerprint(input.replace(/\r\n?/g, "\n"))}`,
    styles: [], events: [], eventOrder: [], nodes: [],
  };
  let section = "";
  let styleFormat: string[] = [];
  let eventFormat: string[] = [];

  for (const [index, line] of linesOf(input).entries()) {
    const heading = sectionName(line.text);
    if (heading !== null) {
      section = heading;
      document.nodes.push({ kind: "raw", text: line.text, ending: line.ending });
      continue;
    }
    const format = formatOf(line.text);
    if (format) {
      if (section === "v4+ styles" || section === "v4.00+ styles" || section === "v4 styles") styleFormat = format;
      if (section === "events") eventFormat = format;
      document.nodes.push({ kind: "raw", text: line.text, ending: line.ending });
      continue;
    }

    if ((section === "v4+ styles" || section === "v4.00+ styles" || section === "v4 styles") && styleFormat.length) {
      const record = recordPrefix(line.text, ["Style"]);
      if (record) {
        const rawValues = valuesOf(record.body, styleFormat.length);
        const style: SharedAssStyle = {
          id: `style-${document.styles.length}`,
          format: [...styleFormat], fields: fieldsOf(styleFormat, rawValues), prefix: record.prefix,
          rawValues, originalLine: line.text, ending: line.ending,
        };
        document.styles.push(style);
        document.nodes.push({ kind: "style", styleId: style.id });
        continue;
      }
    }

    if (section === "events" && eventFormat.length) {
      const record = recordPrefix(line.text, ["Dialogue", "Comment"]);
      if (record) {
        const rawValues = valuesOf(record.body, eventFormat.length);
        const kind = /^\s*comment\s*:/i.test(record.prefix) ? "Comment" : "Dialogue";
        const textIndex = eventFormat.findIndex(name => keyOf(name) === "text");
        const event: SharedAssEvent = {
          id: `event-${document.events.length}`,
          kind, format: [...eventFormat], fields: fieldsOf(eventFormat, rawValues),
          text: textIndex < 0 ? "" : rawValues[textIndex] ?? "", prefix: record.prefix,
          rawValues, originalLine: line.text, ending: line.ending,
        };
        document.events.push(event);
        document.eventOrder.push(event.id);
        document.nodes.push({ kind: "event", eventId: event.id, ending: event.ending });
        onEvent?.(index, event);
        continue;
      }
    }
    document.nodes.push({ kind: "raw", text: line.text, ending: line.ending });
  }
  recordKaraokeTemplaterInput(document);
  return document;
}

/** 只修改具名 ASS Event 字段；Text 始终为原始内容且不会被解析。 */
export function updateAssEvent(
  document: SharedSubtitleDocument,
  eventID: string,
  patch: { fields?: Record<string, string>; text?: string },
): SharedAssEvent {
  const event = document.events.find(candidate => candidate.id === eventID);
  if (!event) throw new Error(`未知的 ASS 事件 ${eventID}`);
  if (patch.fields) {
    for (const [name, value] of Object.entries(patch.fields)) {
      if (keyOf(name) === "text") event.text = value;
      else event.fields[keyOf(name)] = value;
    }
  }
  if (patch.text !== undefined) event.text = patch.text;
  return event;
}

/** 将 Event 在 Dialogue 与 Comment 间切换，其他字段和原始 Text 均不变。 */
export function setAssEventKind(
  document: SharedSubtitleDocument,
  eventID: string,
  kind: SharedAssEvent["kind"],
): SharedAssEvent {
  const event = document.events.find(candidate => candidate.id === eventID);
  if (!event) throw new Error(`未知的 ASS 事件 ${eventID}`);
  event.kind = kind;
  event.prefix = event.prefix.replace(/^(\s*)(?:dialogue|comment)(\s*:)/i, `$1${kind}$2`);
  return event;
}

function eventNodeIndexForOrderPosition(document: SharedSubtitleDocument, orderIndex: number): number {
  const eventNodeIndexes = document.nodes.flatMap((node, index) => node.kind === "event" ? [index] : []);
  if (eventNodeIndexes[orderIndex] !== undefined) return eventNodeIndexes[orderIndex];
  if (eventNodeIndexes.length) return eventNodeIndexes.at(-1)! + 1;

  // Deleting the final Event may require Aeg's replacement blank Dialogue.
  // Keep it inside [Events] even when another ASS section follows the header.
  let section = "";
  let eventsStart = -1;
  for (let index = 0; index < document.nodes.length; index++) {
    const node = document.nodes[index];
    if (node.kind !== "raw") continue;
    const heading = sectionName(node.text);
    if (heading !== null) {
      if (eventsStart >= 0) return index;
      section = heading;
      if (section === "events") eventsStart = index + 1;
    }
  }
  if (eventsStart >= 0) return document.nodes.length;
  return document.nodes.length;
}

/** Return the Events Format active at the ASS node slot for this table position. */
export function assEventFormatAtOrderPosition(document: SharedSubtitleDocument, orderIndex: number): string[] {
  const nodeIndex = eventNodeIndexForOrderPosition(document, orderIndex);
  let section = "";
  let format: string[] | null = null;
  for (let index = 0; index < nodeIndex; index++) {
    const node = document.nodes[index];
    if (node?.kind !== "raw") continue;
    const heading = sectionName(node.text);
    if (heading !== null) {
      section = heading;
      continue;
    }
    if (section !== "events") continue;
    const match = /^\s*format\s*:\s*(.*)$/i.exec(node.text);
    if (match) format = match[1].split(",").map(field => field.trim()).filter(Boolean);
  }
  if (section !== "events" || !format?.length)
    throw new Error("ASS 插入位置缺少有效的 Automation Event Format");
  return format;
}

function assNodeEnding(document: SharedSubtitleDocument, nodeIndex: number): string {
  const node = document.nodes[nodeIndex];
  if (!node) return "";
  if (node.kind === "raw") return node.ending;
  if (node.kind === "event") return node.ending
    ?? document.events.find(event => event.id === node.eventId)?.ending ?? "";
  return "";
}

function preferredAssLineEnding(document: SharedSubtitleDocument): string {
  for (let index = 0; index < document.nodes.length; index++) {
    const ending = assNodeEnding(document, index);
    if (ending) return ending;
  }
  return "\n";
}

/** Insert an Event and its line slot at the same public ASS table position. */
export function insertAssEventAtOrder(
  document: SharedSubtitleDocument,
  orderIndex: number,
  event: SharedAssEvent,
): void {
  if (!Number.isInteger(orderIndex) || orderIndex < 0 || orderIndex > document.eventOrder.length)
    throw new Error("ASS Event 插入位置无效");
  const nodeIndex = eventNodeIndexForOrderPosition(document, orderIndex);
  const priorEnding = nodeIndex > 0 ? assNodeEnding(document, nodeIndex - 1) : "";
  const lineEnding = preferredAssLineEnding(document);
  let ending = priorEnding || assNodeEnding(document, nodeIndex) || lineEnding;
  if (!priorEnding && nodeIndex > 0) {
    // An unterminated previous line can only be the document tail. Give it a
    // separator and leave the inserted final Event unterminated.
    const previous = document.nodes[nodeIndex - 1];
    if (previous?.kind === "event" || previous?.kind === "raw") {
      previous.ending = lineEnding;
      ending = "";
    }
  }
  event.ending = ending;
  document.events.push(event);
  document.eventOrder.splice(orderIndex, 0, event.id);
  document.nodes.splice(nodeIndex, 0, { kind: "event", eventId: event.id, ending });
}

function createAssEventIDAllocator(events: readonly SharedAssEvent[]): () => string {
  const known = new Set(events.map(event => event.id));
  let suffix = events.length;
  return () => {
    let id = `event-${suffix++}`;
    while (known.has(id)) id = `event-${suffix++}`;
    known.add(id);
    return id;
  };
}

/**
 * 从已有 Event 复制一行，供 Aeg 字幕表粘贴使用。复制只新增 Event 节点，
 * 不重新解释 Text，因此未知覆写标签、绘图和逗号会随原文一起保留。
 */
export function insertAssEventCopiesAtOrder(
  document: SharedSubtitleDocument,
  orderIndex: number,
  copies: readonly Pick<SharedAssEvent, "kind" | "format" | "fields" | "text" | "prefix" | "rawValues" | "ending">[],
): SharedAssEvent[] {
  if (!copies.length) return [];
  if (!Number.isInteger(orderIndex) || orderIndex < 0 || orderIndex > document.eventOrder.length)
    throw new Error("ASS Event 插入位置无效");
  const destinationID = document.eventOrder[orderIndex] ?? document.eventOrder.at(-1);
  const destination = document.events.find(event => event.id === destinationID) ?? document.events[0];
  if (!destination) throw new Error("ASS 文档没有可供粘贴的 Event Format");
  const nextID = createAssEventIDAllocator(document.events);
  const inserted = copies.map(copy => {
    const fields = { ...copy.fields };
    for (const name of destination.format) {
      const key = keyOf(name);
      if (key === "text") fields[key] = copy.text;
      else fields[key] ??= "";
    }
    const rawValues = destination.format.map(name => keyOf(name) === "text" ? copy.text : fields[keyOf(name)] ?? "");
    const prefix = destination.prefix.replace(/^(\s*)(?:dialogue|comment)(\s*:)/i, `$1${copy.kind}$2`)
      || `${copy.kind}: `;
    return {
      id: nextID(), kind: copy.kind, format: [...destination.format], fields, text: copy.text,
      prefix, rawValues, originalLine: "", ending: destination.ending,
    };
  });
  for (const event of inserted) insertAssEventAtOrder(document, orderIndex++, event);
  return inserted;
}

/** Clone complete ASS Event records without adopting the destination row's Format. */
export function insertAssEventClonesAtOrder(
  document: SharedSubtitleDocument,
  orderIndex: number,
  sources: readonly SharedAssEvent[],
): SharedAssEvent[] {
  if (!sources.length) return [];
  if (!Number.isInteger(orderIndex) || orderIndex < 0 || orderIndex > document.eventOrder.length)
    throw new Error("ASS Event 插入位置无效");
  const nextID = createAssEventIDAllocator(document.events);
  const inserted = sources.map(source => ({
    ...source,
    id: nextID(),
    format: [...source.format],
    fields: { ...source.fields },
    rawValues: [...source.rawValues],
    originalLine: "",
  }));
  for (const event of inserted) insertAssEventAtOrder(document, orderIndex++, event);
  return inserted;
}

/** Append copied Events after an anchor; retained for callers that explicitly need append semantics. */
export function appendAssEventCopies(
  document: SharedSubtitleDocument,
  afterEventID: string | null,
  copies: readonly Pick<SharedAssEvent, "kind" | "format" | "fields" | "text" | "prefix" | "rawValues" | "ending">[],
): SharedAssEvent[] {
  let orderIndex = afterEventID ? document.eventOrder.indexOf(afterEventID) + 1 : document.eventOrder.length;
  if (orderIndex <= 0) orderIndex = document.eventOrder.length;
  return insertAssEventCopiesAtOrder(document, orderIndex, copies);
}

/** Remove only the selected ASS Event records and their line slots; raw nodes remain byte-for-byte intact. */
export function removeAssEvents(document: SharedSubtitleDocument, eventIDs: ReadonlySet<string>): SharedAssEvent[] {
  const removed = document.events.filter(event => eventIDs.has(event.id));
  if (!removed.length) return [];
  const removedIDs = new Set(removed.map(event => event.id));
  document.events = document.events.filter(event => !removedIDs.has(event.id));
  document.eventOrder = document.eventOrder.filter(eventID => !removedIDs.has(eventID));
  document.nodes = document.nodes.filter(node => node.kind !== "event" || !removedIDs.has(node.eventId));
  return removed;
}

/** 应用用户可见的 ASS 编辑，同时逐字保留每个未修改字段。 */
export function applyAssDocumentEdits(document: SharedSubtitleDocument, edits: readonly AssDocumentEdit[]): void {
  for (const edit of edits) {
    if (edit.kind === "style-field") {
      const style = document.styles.find(candidate => candidate.fields.name === edit.style);
      if (!style) throw new Error(`未知的 ASS 样式 ${edit.style}`);
      style.fields[keyOf(edit.field)] = edit.value;
    } else if (edit.kind === "event-text") {
      const eventID = document.eventOrder[edit.tableIndex];
      const event = document.events.find(candidate => candidate.id === eventID);
      if (!event) throw new Error(`字幕表索引 ${edit.tableIndex} 处没有 ASS 事件`);
      event.text = edit.text;
    } else {
      const eventOrder = edit.tableOrder.map(tableIndex => {
        const eventID = document.eventOrder[tableIndex];
        if (!eventID) throw new Error("ASS 事件顺序包含未知的字幕表索引");
        return eventID;
      });
      setAssEventOrder(document, eventOrder);
    }
  }
}

export const parseAssTime = (value: string): number => {
  const match = /^(\d+):(\d{2}):(\d{2})[.](\d{2})$/.exec(value.trim());
  return match ? +match[1] * 3600 + +match[2] * 60 + +match[3] + +match[4] / 100 : NaN;
};

export const isPlainAssText = (text: string): boolean => !/\{[^}]*\}/.test(text);

interface ProjectionMetadata extends AssProjectionSegment {
  id?: string;
  k?: import("./types.ts").KaraokeUnit[];
  words?: unknown[];
  low_conf?: boolean;
  aeg_source_reference?: { text: string; lowConfidence: boolean };
  ass_event_ids?: Partial<Record<"ja" | "zh", string>>;
  projectionTrack?: {
    id: string;
    preserveID?: boolean;
    name: string;
    ja: { hidden: boolean; style: string | null; output?: boolean };
    zh: { hidden: boolean; style: string | null; output?: boolean };
    hja?: number;
    hzh?: number;
  };
  /** Style 事务把该 Event 移入目标轨道；用于保留原目标行并把新行放入兄弟轨道。 */
  styleChange?: boolean;
}

type ProjectionTrackMetadata = NonNullable<ProjectionMetadata["projectionTrack"]>;

interface ProjectionItem {
  event: SharedAssEvent;
  t0: number;
  t1: number;
  segment: NnkProjectionSegment;
  order: number;
  projectionTrack?: ProjectionMetadata["projectionTrack"];
  styleChange?: boolean;
}

function preservedProjectionTrackIDs(items: readonly ProjectionItem[]): Set<string> {
  return new Set(items.flatMap(item => {
    const track = item.projectionTrack;
    return track && track.preserveID !== false ? [track.id] : [];
  }));
}

const projectionHash = (value: string): string => {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
};

function projectionTrackIdentity(id: string): { baseID: string; sibling: number; generated: boolean } {
  const generated = id.startsWith("ass-") && /-\d+$/.test(id);
  const siblingMatch = generated ? /-(\d+)$/.exec(id) : /-overlap-(\d+)$/.exec(id);
  return {
    baseID: generated ? id.replace(/-\d+$/, "") : id.replace(/-overlap-\d+$/, ""),
    sibling: siblingMatch ? Number(siblingMatch[1]) : 1,
    generated,
  };
}

function projectionSibling(track: ProjectionTrackMetadata | undefined, key: string, sibling: number): { id: string; ordinal: number } {
  if (!track || track.preserveID === false) return { id: `ass-${projectionHash(key)}-${sibling}`, ordinal: sibling };
  const identity = projectionTrackIdentity(track.id);
  const ordinal = identity.sibling + sibling - 1;
  const id = identity.generated
    ? `${identity.baseID}-${ordinal}`
    : ordinal === 1 ? identity.baseID : `${identity.baseID}-overlap-${ordinal}`;
  return { id, ordinal };
}

function persistedProjectionTrack(track: ProjectionTrackMetadata | undefined): Partial<NnkProjectionTrack> {
  if (!track) return {};
  const persisted = { ...track } as Partial<NnkProjectionTrack> & { preserveID?: boolean };
  delete persisted.preserveID;
  return persisted;
}

const projectionAttributes = (event: Pick<SharedAssEvent, "fields">) => ({
  speaker: typeof event.fields.name === "string" ? event.fields.name.trim() : "",
  purpose: assEffectText(event.fields.effect),
  style: typeof event.fields.style === "string" ? event.fields.style.trim() || null : null,
});

export const assNnkProjectionKey = (event: Pick<SharedAssEvent, "fields">): string => {
  const attributes = projectionAttributes(event);
  return JSON.stringify(attributes);
};

/** True when an ASS-derived projection lane still represents this Event's grouping key. */
export function assNnkProjectionTrackMatchesEvent(
  trackID: string,
  event: Pick<SharedAssEvent, "fields">,
): boolean {
  const identity = projectionTrackIdentity(trackID);
  return identity.generated && identity.baseID === `ass-${projectionHash(assNnkProjectionKey(event))}`;
}

const projectionKey = assNnkProjectionKey;

export const assNnkProjectionTrackName = (event: Pick<SharedAssEvent, "fields">): string => {
  const attributes = projectionAttributes(event);
  return attributes.speaker || attributes.purpose || attributes.style || "ASS 轨道";
};

const projectionTime = (event: SharedAssEvent): { t0: number; t1: number } | null => {
  const t0 = parseAssTime(event.fields.start);
  const t1 = parseAssTime(event.fields.end);
  return Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0 ? { t0, t1 } : null;
};

function canProjectAssEvent(event: SharedAssEvent, metadata: ProjectionMetadata | undefined): boolean {
  return event.kind === "Dialogue" && !isGeneratedAssEvent(event)
    && (projectAssTextForNnk(event.text).displayable
      // A routed Style edit reuses an already-bound NNK segment; it does not create a new projection from raw ASS.
      || !!metadata?.styleChange);
}

/** `Effect: fx` 是由模板生成的行，只参与预览和导出，不是 NNK 的源字幕段。 */
/** Effect 为 fx 的行由模板生成，默认不与普通编辑行混在一起。 */
export const assEffectText = (effect: unknown): string =>
  typeof effect === "string" ? effect.trim() : "";
export const isGeneratedAssEffect = (effect: unknown): boolean =>
  assEffectText(effect).toLowerCase() === "fx";
export const isGeneratedAssEvent = (event: SharedAssEvent): boolean => isGeneratedAssEffect(event.fields.effect);

/**
 * 将可安全编辑的普通 Dialogue 投影到 NNK 轨道。分组只看说话人、用途和样式，
 * 故意忽略 ASS Layer；同组重叠使用可见的兄弟轨道保留原始时间。
 */
export function projectAssToNnkTracks(
  document: SharedSubtitleDocument,
  existing: readonly ProjectionMetadata[] = [],
  unboundSide: "ja" | "zh" = "zh",
  options: { groupUnownedAssByStyle?: boolean } = {},
): NnkProjectionTrack[] {
  const eventByID = new Map(document.events.map(event => [event.id, event]));
  const metadataByEventID = new Map<string, ProjectionMetadata>();
  for (const segment of existing) {
    for (const eventID of Object.values(segment.ass_event_ids ?? {})) {
      if (eventID) metadataByEventID.set(eventID, segment);
    }
  }

  const seenSegments = new Set<ProjectionMetadata>();
  const items: ProjectionItem[] = [];
  for (const [order, event] of orderedEvents(document).entries()) {
    const metadata = metadataByEventID.get(event.id);
    if (!canProjectAssEvent(event, metadata)) continue;
    if (metadata && seenSegments.has(metadata)) continue;
    const targetID = metadata?.ass_event_ids?.zh ?? event.id;
    const target = eventByID.get(targetID) ?? event;
    if (!canProjectAssEvent(target, metadata)) continue;
    // A bound bilingual segment owns one shared time range. Aeg edits may arrive through either
    // output Event, so preserve the synchronized segment range until NNK writes it back to both.
    const sharedTiming = !!metadata?.ass_event_ids?.ja && !!metadata.ass_event_ids.zh;
    const segmentTiming = sharedTiming && metadata && Number.isFinite(metadata.t0) && Number.isFinite(metadata.t1)
      ? { t0: metadata.t0, t1: metadata.t1 }
      : null;
    const timing = segmentTiming ?? projectionTime(target);
    if (!timing) continue;

    const bindings = { ...(metadata?.ass_event_ids ?? {}) };
    if (!metadata) bindings[unboundSide] = target.id;
    const textFor = (lang: "ja" | "zh", fallback: string) => {
      const eventID = bindings[lang];
      const bound = eventID && eventByID.get(eventID);
      return bound ? projectAssTextForNnk(bound.text).text : fallback;
    };
    const { projectionTrack: _projectionTrack, styleChange: _styleChange, ...rawSegmentMetadata } = metadata ?? {};
    const segmentMetadata = Object.fromEntries(Object.entries(rawSegmentMetadata)
      .filter(([, value]) => value !== undefined));
    const segment: NnkProjectionSegment = {
      ...segmentMetadata,
      id: metadata?.id || `segment-${target.id}`,
      t0: timing.t0,
      t1: timing.t1,
      ja: textFor("ja", metadata?.ja ?? (unboundSide === "ja" ? projectAssTextForNnk(target.text).text : "")),
      zh: textFor("zh", metadata?.zh ?? (unboundSide === "zh" ? projectAssTextForNnk(target.text).text : "")),
      ass_event_ids: bindings,
    };
    if (metadata?.k) segment.k = metadata.k.map(unit => ({ ...unit }));
    if (metadata?.words) segment.words = metadata.words;
    if (metadata?.low_conf) segment.low_conf = true;
    if (metadata?.aeg_source_reference)
      segment.aeg_source_reference = { ...metadata.aeg_source_reference };
    items.push({ event: target, ...timing, segment, order,
      projectionTrack: metadata?.projectionTrack, styleChange: metadata?.styleChange });
    if (metadata) seenSegments.add(metadata);
  }

  const grouped = new Map<string, ProjectionItem[]>();
  const laneStyleOf = (item: ProjectionItem, side: "ja" | "zh") => {
    const styles = item.segment.style && typeof item.segment.style === "object"
      ? item.segment.style as Partial<Record<"ja" | "zh", string>>
      : undefined;
    const metadataStyle = styles?.[side];
    if (typeof metadataStyle === "string") return metadataStyle.trim();
    const eventStyle = eventByID.get(item.segment.ass_event_ids?.[side] ?? "")?.fields.style;
    return typeof eventStyle === "string" ? eventStyle.trim() : "";
  };
  const laneStylesOf = (item: ProjectionItem) =>
    [...new Set([laneStyleOf(item, "ja"), laneStyleOf(item, "zh")].filter(Boolean))];
  const laneStyleSignatureOf = (item: ProjectionItem) => {
    const ja = laneStyleOf(item, "ja");
    const zh = laneStyleOf(item, "zh");
    return [ja || zh, zh || ja];
  };
  for (const item of items) {
    // A saved NNK lane owns its rows even when their source Events have different
    // ASS actors/styles. Reclassify generated lanes only when their metadata says
    // the previous ID is no longer authoritative.
    const preserveTrack = item.projectionTrack && item.projectionTrack.preserveID !== false;
    const styleKey = options.groupUnownedAssByStyle
      ? JSON.stringify(["style", laneStyleSignatureOf(item)])
      : "";
    const key = preserveTrack
      ? JSON.stringify(["preserved", item.projectionTrack!.id])
      : options.groupUnownedAssByStyle
        ? styleKey
        : JSON.stringify([projectionKey(item.event), item.projectionTrack?.id ?? null]);
    const group = grouped.get(key) ?? [];
    group.push(item);
    grouped.set(key, group);
  }

  const tracks: NnkProjectionTrack[] = [];
  const usedTrackIDs = new Set<string>();
  const reservedTrackIDs = preservedProjectionTrackIDs(items);
  for (const [groupingKey, group] of grouped) {
    group.sort((left, right) => Number(!!left.styleChange) - Number(!!right.styleChange)
      || left.t0 - right.t0 || left.order - right.order);
    const first = group[0].event;
    const styleGrouped = options.groupUnownedAssByStyle
      && group.every(item => !item.projectionTrack || item.projectionTrack.preserveID === false);
    const key = styleGrouped ? groupingKey : projectionKey(first);
    const attributes = projectionAttributes(first);
    const groupTrackIDs = preservedProjectionTrackIDs(group);
    const siblings: Array<{
      track: NnkProjectionTrack;
      intervals: Array<{ t0: number; t1: number; ja: boolean; zh: boolean }>;
    }> = [];
    for (const item of group) {
      let sibling = siblings.find(candidate => candidate.intervals.every(interval => {
        const timeIsSeparate = interval.t1 <= item.t0 || item.t1 <= interval.t0;
        if (timeIsSeparate) return true;
        if (!options.groupUnownedAssByStyle) return false;
        return !(item.segment.ja && interval.ja) && !(item.segment.zh && interval.zh);
      }));
      if (!sibling) {
        const priorTrack = item.projectionTrack;
        let siblingIndex = siblings.length + 1;
        let projectionSiblingInfo = projectionSibling(priorTrack, key, siblingIndex);
        const available = (candidate: string) => !usedTrackIDs.has(candidate)
          && (!reservedTrackIDs.has(candidate) || groupTrackIDs.has(candidate));
        while (!available(projectionSiblingInfo.id)) {
          projectionSiblingInfo = projectionSibling(priorTrack, key, ++siblingIndex);
        }
        const { id, ordinal } = projectionSiblingInfo;
        const styleName = styleGrouped ? laneStylesOf(item).join(" / ") || "ASS 轨道" : "";
        const hasReliablePriorTrack = !!priorTrack && priorTrack.preserveID !== false;
        const baseName = hasReliablePriorTrack
          ? priorTrack.name.replace(/（重叠 \d+）$/, "")
          : styleGrouped ? styleName : priorTrack?.name || assNnkProjectionTrackName(first);
        const name = baseName + (ordinal === 1 ? "" : `（重叠 ${ordinal}）`);
        usedTrackIDs.add(id);
        sibling = {
          intervals: [],
          track: {
            ...persistedProjectionTrack(priorTrack),
            id,
            name,
            ja: hasReliablePriorTrack ? { ...priorTrack!.ja } : {
              ...priorTrack?.ja,
              hidden: priorTrack?.ja.hidden ?? false,
              style: styleGrouped ? laneStyleOf(item, "ja") || null : priorTrack?.ja.style ?? null,
            },
            zh: hasReliablePriorTrack ? { ...priorTrack!.zh } : {
              ...priorTrack?.zh,
              hidden: priorTrack?.zh.hidden ?? false,
              style: styleGrouped ? laneStyleOf(item, "zh") || null : priorTrack?.zh.style ?? attributes.style,
            },
            hja: priorTrack?.hja,
            hzh: priorTrack?.hzh,
            segs: [],
          },
        };
        siblings.push(sibling);
        tracks.push(sibling.track);
      }
      if (styleGrouped) {
        const jaStyle = laneStyleOf(item, "ja");
        const zhStyle = laneStyleOf(item, "zh");
        if (!sibling.track.ja.style && jaStyle) sibling.track.ja.style = jaStyle;
        if (!sibling.track.zh.style && zhStyle) sibling.track.zh.style = zhStyle;
      }
      sibling.track.segs.push(item.segment);
      sibling.intervals.push({ t0: item.t0, t1: item.t1, ja: !!item.segment.ja, zh: !!item.segment.zh });
    }
  }
  return tracks;
}

/** 把 NNK 时间线的文本和时间写回已关联的输出事件，不触碰全局 Event 顺序。 */
export function syncNnkProjection(
  document: SharedSubtitleDocument,
  segments: readonly (AssProjectionSegment & { ass_event_ids?: Partial<Record<"ja" | "zh", string>> })[],
): void {
  for (const segment of segments) {
    for (const lang of ["ja", "zh"] as const) {
      const eventID = segment.ass_event_ids?.[lang];
      if (eventID && !updateProjectedEvent(document, eventID, segment.t0, segment.t1, segment[lang]))
        updateProjectedEventTimes(document, eventID, segment.t0, segment.t1);
    }
  }
}

/** Copy NNK timing for any bound ordinary Dialogue, even when its body is read-only. */
export function updateProjectedEventTimes(document: SharedSubtitleDocument, eventID: string, t0: number, t1: number): boolean {
  const event = document.events.find(candidate => candidate.id === eventID);
  if (!event || event.kind !== "Dialogue" || isGeneratedAssEvent(event)) return false;
  event.fields.start = formatAssTime(t0);
  event.fields.end = formatAssTime(t1);
  return true;
}

/** Copy only NNK segment times to bound Dialogue events, preserving ASS Text verbatim. */
export function syncNnkProjectionTimes(
  document: SharedSubtitleDocument,
  segments: readonly (AssProjectionSegment & { ass_event_ids?: Partial<Record<"ja" | "zh", string>> })[],
): void {
  for (const segment of segments) {
    for (const lang of ["ja", "zh"] as const) {
      const eventID = segment.ass_event_ids?.[lang];
      if (eventID) updateProjectedEventTimes(document, eventID, segment.t0, segment.t1);
    }
  }
}

/** 只关联时间与可见正文都唯一匹配的 Dialogue；来源歧义时保留未绑定状态。 */
export function bindProjectionEvents(
  document: SharedSubtitleDocument,
  segments: readonly (AssProjectionSegment & { ass_event_ids?: Partial<Record<"ja" | "zh", string>> })[],
): Array<Partial<Record<"ja" | "zh", string>>> {
  return bindProjectionEventsWithReport(document, segments).bindings;
}

export interface ProjectionBindingResult {
  bindings: Array<Partial<Record<"ja" | "zh", string>>>;
  /** Unbound source sides without one unique Event, including zero-candidate sides. */
  unresolvedSides: number;
}

/** Bind unique sources and count sides with zero or multiple matching Events. */
export function bindProjectionEventsWithReport(
  document: SharedSubtitleDocument,
  segments: readonly (AssProjectionSegment & { ass_event_ids?: Partial<Record<"ja" | "zh", string>> })[],
): ProjectionBindingResult {
  const reserved = new Set(segments.flatMap(segment => Object.values(segment.ass_event_ids ?? {})).filter(Boolean));
  const sides = segments.flatMap((segment, index) => (["ja", "zh"] as const).flatMap(lang => {
    const text = projectAssTextForNnk(segment[lang]).text;
    if (!text || segment.ass_event_ids?.[lang]) return [];
    const candidates = document.events.filter(candidate => candidate.kind === "Dialogue"
      && !isGeneratedAssEvent(candidate) && !reserved.has(candidate.id)
      && Math.abs(parseAssTime(candidate.fields.start) - segment.t0) < .011
      && Math.abs(parseAssTime(candidate.fields.end) - segment.t1) < .011
      && projectAssTextForNnk(candidate.text).displayable
      && projectAssTextForNnk(candidate.text).text === text);
    return [{ index, lang, candidates }];
  }));
  const eventUseCount = new Map<string, number>();
  for (const side of sides) for (const candidate of side.candidates)
    eventUseCount.set(candidate.id, (eventUseCount.get(candidate.id) ?? 0) + 1);
  const bindings = segments.map(() => ({} as Partial<Record<"ja" | "zh", string>>));
  const unresolved = new Set<string>();
  for (const side of sides) {
    if (side.candidates.length !== 1) {
      unresolved.add(`${side.index}:${side.lang}`);
      continue;
    }
    const event = side.candidates[0];
    if (eventUseCount.get(event.id) === 1) bindings[side.index][side.lang] = event.id;
    else unresolved.add(`${side.index}:${side.lang}`);
  }
  return { bindings, unresolvedSides: unresolved.size };
}

export function updateProjectedEvent(document: SharedSubtitleDocument, eventID: string, t0: number, t1: number, text: string): boolean {
  const event = document.events.find(candidate => candidate.id === eventID);
  if (!event || event.kind !== "Dialogue" || isGeneratedAssEvent(event)) return false;
  const nextText = replaceAssTextFromNnk(event.text, text, assTextProjectionOptionsForEvent(document, event));
  if (nextText === null) return false;
  event.fields.start = formatAssTime(t0);
  event.fields.end = formatAssTime(t1);
  event.text = nextText;
  return true;
}

function formatAssTime(seconds: number): string {
  const centiseconds = Math.max(0, Math.round(seconds * 100));
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor(centiseconds / 6000) % 60;
  const whole = Math.floor(centiseconds / 100) % 60;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${String(centiseconds % 100).padStart(2, "0")}`;
}

/** 在预览与导出共用的权威数据中修改文档样式。 */
export function updateAssStyle(
  document: SharedSubtitleDocument,
  styleID: string,
  fields: Record<string, string>,
): SharedAssStyle {
  const style = document.styles.find(candidate => candidate.id === styleID);
  if (!style) throw new Error(`未知的 ASS 样式 ${styleID}`);
  for (const [name, value] of Object.entries(fields)) style.fields[keyOf(name)] = value;
  return style;
}

/** Expand an ASS Style Format only when a requested property is absent; unknown columns survive. */
export function ensureAssStyleFields(document: SharedSubtitleDocument, styleID: string): SharedAssStyle {
  const target = document.styles.find(candidate => candidate.id === styleID);
  if (!target) throw new Error(`未知的 ASS 样式 ${styleID}`);
  const targetNode = document.nodes.findIndex(node => node.kind === "style" && node.styleId === styleID);
  if (targetNode < 0) throw new Error("ASS 样式缺少文档节点，无法安全扩展字段");
  const isStyleSection = (name: string) => ["v4+ styles", "v4.00+ styles", "v4 styles"].includes(name);
  const formatLine = /^\s*format\s*:/i;
  const heading = /^\s*\[([^\]]+)]\s*$/;
  let section = "";
  let formatNode = -1;
  for (let index = 0; index < targetNode; index++) {
    const node = document.nodes[index];
    if (node.kind !== "raw") continue;
    const sectionMatch = heading.exec(node.text);
    if (sectionMatch) { section = sectionMatch[1].trim().toLowerCase(); continue; }
    if (isStyleSection(section) && formatLine.test(node.text)) formatNode = index;
  }
  if (formatNode < 0) throw new Error("ASS 样式 Format 行不存在，无法安全扩展字段");
  let endNode = document.nodes.length;
  for (let index = formatNode + 1; index < document.nodes.length; index++) {
    const node = document.nodes[index];
    if (node.kind !== "raw") continue;
    const sectionMatch = heading.exec(node.text);
    if (sectionMatch) { endNode = index; break; }
    if (formatLine.test(node.text)) { endNode = index; break; }
  }
  const rowIDs = new Set(document.nodes.slice(formatNode + 1, endNode)
    .filter((node): node is Extract<SharedAssNode, { kind: "style" }> => node.kind === "style")
    .map(node => node.styleId));
  const extraNames = target.format.filter(name => !ASS_FMT_DEFAULT.includes(keyOf(name)));
  const format = [...ASS_STYLE_FORMAT.slice(7).split(",").map(value => value.trim()), ...extraNames];
  const nextKeys = format.map(keyOf);
  for (const style of document.styles.filter(candidate => rowIDs.has(candidate.id))) {
    const oldRaw = new Map(style.format.map((name, index) => [keyOf(name), style.rawValues[index] ?? style.fields[keyOf(name)] ?? ""]));
    const oldFields = { ...style.fields };
    for (const key of ASS_FMT_DEFAULT) if (oldFields[key] === undefined) oldFields[key] = FIELD_FALLBACK[key] ?? "";
    style.fields = oldFields;
    style.format = [...format];
    style.rawValues = nextKeys.map(key => oldRaw.get(key) ?? style.fields[key] ?? FIELD_FALLBACK[key] ?? "");
    style.originalLine = style.prefix + style.rawValues.join(",");
  }
  const rawFormat = document.nodes[formatNode];
  if (rawFormat.kind !== "raw") throw new Error("ASS 样式 Format 节点无效");
  rawFormat.text = rawFormat.text.replace(/^(\s*format\s*:\s*).*$/i, `$1${format.join(", ")}`);
  return target;
}

/** Clone an existing source Style into the same ASS Style section. */
export function cloneAssStyleDefinition(
  document: SharedSubtitleDocument,
  fromName: string,
  toName: string,
): SharedAssStyle {
  const name = toName.replace(/[,\r\n]/g, " ").trim();
  if (!name) throw new Error("样式名不能为空");
  if (document.styles.some(style => style.fields.name === name)) throw new Error(`样式「${name}」已存在`);
  const source = document.styles.find(style => style.fields.name === fromName);
  if (!source) throw new Error(`源 ASS 样式「${fromName}」不存在`);
  let suffix = document.styles.length;
  const ids = new Set(document.styles.map(style => style.id));
  let id = `style-${suffix++}`;
  while (ids.has(id)) id = `style-${suffix++}`;
  const fields: Record<string, string> = { ...source.fields, name };
  const rawValues = source.format.map((field, index) => keyOf(field) === "name" ? name : source.rawValues[index] ?? fields[keyOf(field)] ?? "");
  const style: SharedAssStyle = {
    ...source, id, fields, format: [...source.format], rawValues,
    originalLine: source.prefix + rawValues.join(","),
  };
  const sourceNode = document.nodes.findIndex(node => node.kind === "style" && node.styleId === source.id);
  if (sourceNode < 0) throw new Error("源 ASS 样式缺少文档节点，无法安全复制");
  // Format rows apply until the next Format or section heading. Keep the clone
  // beside its source so the same field order and Style section govern both.
  document.nodes.splice(sourceNode + 1, 0, { kind: "style", styleId: id });
  document.styles.push(style);
  return style;
}

/** Remove one Style row only when its parsed row and document node are both unique. */
export function removeAssStyleDefinition(document: SharedSubtitleDocument, styleID: string): boolean {
  const styleIndex = document.styles.findIndex(style => style.id === styleID);
  const nodeIndexes = document.nodes.flatMap((node, index) =>
    node.kind === "style" && node.styleId === styleID ? [index] : []);
  if (styleIndex < 0 || nodeIndexes.length !== 1) return false;
  document.styles.splice(styleIndex, 1);
  document.nodes.splice(nodeIndexes[0], 1);
  return true;
}

/** Add new Style rows from the text editor without replacing existing definitions. */
export function addAssStyleDefinitions(
  document: SharedSubtitleDocument,
  incoming: SharedSubtitleDocument,
): string[] {
  if (!incoming.styles.length) throw new Error("没有可保存的 ASS Style 行");
  if (!document.styles.length) throw new Error("共享 ASS 没有 Style Format，无法安全添加样式");
  const added: string[] = [];
  for (const source of incoming.styles) {
    const name = source.fields.name;
    if (!name) throw new Error("ASS Style 名称不能为空");
    const sourceFields = new Map(source.format.map((field, index) => [keyOf(field), source.fields[keyOf(field)] ?? source.rawValues[index] ?? ""]));
    let target = document.styles.find(style => style.fields.name === name);
    if (target) {
      const targetFields = new Set(target.format.map(keyOf));
      const changed = [...sourceFields].some(([key, value]) =>
        targetFields.has(key) && target!.fields[key] !== value);
      if (changed) throw new Error(`既有样式「${name}」请在右侧样式面板编辑；文本编辑只添加新样式`);
      continue;
    }
    target = cloneAssStyleDefinition(document, document.styles[0].fields.name, name);
    const missing = [...sourceFields.keys()].filter(key => !target!.format.some(field => keyOf(field) === key));
    if (missing.some(key => !ASS_FMT_DEFAULT.includes(key)))
      throw new Error(`样式「${name}」包含共享 ASS 无法表示的自定义字段`);
    if (missing.length) target = ensureAssStyleFields(document, target.id);
    const patch = Object.fromEntries([...sourceFields].filter(([key]) =>
      target!.format.some(field => keyOf(field) === key)));
    updateAssStyle(document, target.id, patch);
    added.push(name);
  }
  return added;
}

/** Apply the native NNK template editor's same-name replacements and additions in a shared ASS. */
export function applyAssStyleDefinitions(
  document: SharedSubtitleDocument,
  incoming: SharedSubtitleDocument,
): { added: string[]; updated: string[] } {
  if (!incoming.styles.length) throw new Error("没有可保存的 ASS Style 行");
  if (!document.styles.length) throw new Error("共享 ASS 没有 Style Format，无法安全保存样式");
  const added: string[] = [];
  const updated: string[] = [];
  for (const source of incoming.styles) {
    const name = source.fields.name;
    if (!name) throw new Error("ASS Style 名称不能为空");
    const sourceFields = new Map(source.format.map((field, index) =>
      [keyOf(field), source.fields[keyOf(field)] ?? source.rawValues[index] ?? ""]));
    let target = document.styles.find(style => style.fields.name === name);
    if (!target) {
      target = cloneAssStyleDefinition(document, document.styles[0].fields.name, name);
      const missing = [...sourceFields.keys()].filter(key => !target!.format.some(field => keyOf(field) === key));
      if (missing.some(key => !ASS_FMT_DEFAULT.includes(key)))
        throw new Error(`样式「${name}」包含共享 ASS 无法表示的自定义字段`);
      if (missing.length) target = ensureAssStyleFields(document, target.id);
      const patch = Object.fromEntries([...sourceFields].filter(([key]) =>
        target!.format.some(field => keyOf(field) === key)));
      updateAssStyle(document, target.id, patch);
      added.push(name);
      continue;
    }

    const missing = [...sourceFields.keys()].filter(key => !target!.format.some(field => keyOf(field) === key));
    if (missing.some(key => !ASS_FMT_DEFAULT.includes(key)))
      throw new Error(`样式「${name}」包含共享 ASS 无法表示的自定义字段`);
    const expanded = missing.length > 0;
    if (missing.length) target = ensureAssStyleFields(document, target.id);
    const patch = Object.fromEntries([...sourceFields].filter(([key]) =>
      target!.format.some(field => keyOf(field) === key)));
    if (expanded || [...Object.entries(patch)].some(([key, value]) => target!.fields[key] !== value)) {
      updateAssStyle(document, target.id, patch);
      updated.push(name);
    }
  }
  return { added, updated };
}

/** 替换字幕表顺序，不与轨道或时间戳顺序耦合。 */
export function setAssEventOrder(document: SharedSubtitleDocument, eventOrder: readonly string[]): void {
  const known = new Set(document.events.map(event => event.id));
  if (eventOrder.length !== known.size || new Set(eventOrder).size !== known.size
    || eventOrder.some(id => !known.has(id))) throw new Error("ASS 事件顺序必须恰好包含每个事件一次");
  document.eventOrder = [...eventOrder];
}

function orderedEvents(document: SharedSubtitleDocument): SharedAssEvent[] {
  const byID = new Map(document.events.map(event => [event.id, event]));
  const expected = document.events.length;
  if (document.eventOrder.length !== expected || new Set(document.eventOrder).size !== expected
    || document.eventOrder.some(id => !byID.has(id))) return document.events;
  return document.eventOrder.map(id => byID.get(id) as SharedAssEvent);
}

/** Serialize the authoritative document, optionally replacing selected source rows only in the output. */
export function exportAssDocument(
  document: SharedSubtitleDocument,
  eventOverrides?: ReadonlyMap<string, readonly string[]>,
): string {
  const styles = new Map(document.styles.map(style => [style.id, style]));
  const eventByID = new Map(document.events.map(event => [event.id, event]));
  const events = orderedEvents(document);
  let eventIndex = 0;
  return document.nodes.map(node => {
    if (node.kind === "raw") return node.text + node.ending;
    if (node.kind === "style") {
      const style = styles.get(node.styleId);
      return style ? renderStyle(style) + style.ending : "";
    }
    const event = events[eventIndex++];
    if (!event) return "";
    const ending = node.ending ?? eventByID.get(node.eventId)?.ending ?? event.ending;
    const replacement = eventOverrides?.get(event.id);
    if (replacement) {
      if (!replacement.length) return "";
      const separator = ending || "\n";
      return replacement.join(separator) + ending;
    }
    return renderEvent(event) + ending;
  }).join("");
}

/** Render one transient event line without inserting it into the document's event collection. */
export const renderAssEventLine = (event: SharedAssEvent): string => renderEvent(event);

/** Return the raw lines belonging to a section, preserving duplicate keys and their order. */
function sharedAssRawSectionLines(document: SharedSubtitleDocument, targetSection: string): string[] {
  const lines: string[] = [];
  let section = "";
  for (const node of document.nodes) {
    if (node.kind !== "raw") continue;
    const heading = sectionName(node.text);
    if (heading !== null) {
      section = heading;
      if (section === targetSection) lines.push(node.text);
      continue;
    }
    if (section === targetSection) lines.push(node.text);
  }
  return lines;
}

/** A normalized view of the source document's own Styles block for preview calculations. */
export function sharedAssStylesText(document: SharedSubtitleDocument): string {
  const playRes = new Map<string, string>();
  for (const line of sharedAssRawSectionLines(document, "script info")) {
    if (sectionName(line) !== null) continue;
    const match = /^\s*(playresx|playresy)\s*:\s*(.*?)\s*$/i.exec(line);
    if (match) playRes.set(match[1].toLowerCase(), match[2]);
  }
  const fallbackFormat = [
    "Name", "Fontname", "Fontsize", "PrimaryColour", "SecondaryColour", "OutlineColour", "BackColour",
    "Bold", "Italic", "Underline", "StrikeOut", "ScaleX", "ScaleY", "Spacing", "Angle",
    "BorderStyle", "Outline", "Shadow", "Alignment", "MarginL", "MarginR", "MarginV", "Encoding",
  ];
  const format = document.styles.length ? (() => {
    const names = [...document.styles[0].format];
    const seen = new Set(names.map(keyOf));
    for (const style of document.styles) for (const name of style.format) {
      if (seen.has(keyOf(name))) continue;
      seen.add(keyOf(name));
      names.push(name);
    }
    return names;
  })() : fallbackFormat;
  const rows = document.styles.map(style => "Style: " + format.map(name =>
    style.fields[keyOf(name)] ?? style.rawValues[style.format.findIndex(field => keyOf(field) === keyOf(name))]
      ?? (keyOf(name) === "name" ? style.fields.name : "")).join(","));
  return [
    "[Script Info]",
    ...(playRes.has("playresx") ? [`PlayResX: ${playRes.get("playresx")}`] : []),
    ...(playRes.has("playresy") ? [`PlayResY: ${playRes.get("playresy")}`] : []),
    "[V4+ Styles]", `Format: ${format.join(", ")}`, ...rows, "[Events]",
  ].join("\n");
}

/** Return the source Script Info lines without coalescing duplicate keys. */
export function sharedAssScriptInfoText(document: SharedSubtitleDocument): string {
  return sharedAssRawSectionLines(document, "script info").join("\n");
}

export interface LinkedTranslationSegment {
  t0: number;
  t1: number;
  ja: string;
  zh: string;
  ass_event_ids?: Partial<Record<"ja" | "zh", string>>;
}

export interface LinkedTranslationWriteResult {
  changed: boolean;
  eventID: string | null;
  created: boolean;
  removedEventID?: string;
  styleName?: string;
  error?: string;
}

/** Append a blank source Dialogue for a newly added NNK segment in a generated shared ASS. */
export function appendNnkSourceEvent<T extends LinkedTranslationSegment & { id?: string }>(
  document: SharedSubtitleDocument,
  segment: T,
  styleName: string | null,
  trackName: string,
): { eventID: string | null; error?: string } {
  if (segment.ass_event_ids?.ja)
    return { eventID: null, error: "原文已有 ASS Event 绑定，没有重复新增" };

  const template = document.events.find(event => event.kind === "Dialogue"
    && event.format.some(field => keyOf(field) === "start")
    && event.format.some(field => keyOf(field) === "end")
    && event.format.some(field => keyOf(field) === "style")
    && event.format.some(field => keyOf(field) === "text"));
  let format = template?.format;
  if (!format) {
    let section = "";
    for (const node of document.nodes) {
      if (node.kind !== "raw") continue;
      const heading = sectionName(node.text);
      if (heading !== null) { section = heading; continue; }
      if (section !== "events") continue;
      const candidate = formatOf(node.text);
      if (candidate) { format = candidate; break; }
    }
  }
  format ??= [...ASS_EVENT_FIELDS];
  const keys = new Set(format.map(keyOf));
  if (!["start", "end", "style", "text"].every(key => keys.has(key)))
    return { eventID: null, error: "共享 ASS 的 Event Format 不支持安全新增 NNK 原文" };

  const values: Record<string, string> = {
    layer: "0",
    start: formatAssTime(segment.t0),
    end: formatAssTime(segment.t1),
    style: styleName?.trim() ?? "",
    name: trackName.replace(/[,\r\n]/g, " ").trim(),
    marginl: "0",
    marginr: "0",
    marginv: "0",
    effect: "",
    text: "",
  };
  const fields = Object.fromEntries(format.map(name => [keyOf(name), values[keyOf(name)] ?? ""]));
  const eventID = nextSharedEventID(document);
  const event: SharedAssEvent = {
    id: eventID,
    kind: "Dialogue",
    format: [...format],
    fields,
    text: "",
    prefix: template?.prefix.replace(/^\s*(?:dialogue|comment)(\s*:)/i, "Dialogue$1") || "Dialogue: ",
    rawValues: format.map(name => fields[keyOf(name)] ?? ""),
    originalLine: "",
    ending: template?.ending ?? "",
  };
  insertAssEventAtOrder(document, document.eventOrder.length, event);
  segment.ass_event_ids = { ...(segment.ass_event_ids ?? {}), ja: eventID };
  if (!segment.id) segment.id = `nnk-${eventID}`;
  return { eventID };
}

const foldedStyleName = (value: string) => value.trim().toLowerCase();

function nextSharedEventID(document: SharedSubtitleDocument): string {
  const known = new Set(document.events.map(event => event.id));
  let suffix = document.events.length;
  let id = `event-${suffix++}`;
  while (known.has(id)) id = `event-${suffix++}`;
  return id;
}

function styleNameError(document: SharedSubtitleDocument, name: string): string | null {
  const matches = document.styles.filter(style => foldedStyleName(style.fields.name ?? "") === foldedStyleName(name));
  return matches.length > 1 ? `共享 ASS 中存在重复样式「${name}」，无法安全创建译文` : null;
}

function styleNameIsUsed(document: SharedSubtitleDocument, name: string): boolean {
  const target = foldedStyleName(name);
  return document.styles.some(style => foldedStyleName(style.fields.name ?? "") === target)
    || document.events.some(event => foldedStyleName(event.fields.style ?? "") === target
      || assTextReferencesStyle(event.text, target));
}

function assTextReferencesStyle(text: string, target: string): boolean {
  for (const block of text.matchAll(/\{([^}]*)\}/g)) {
    for (const reset of block[1].matchAll(/\\r([^\\}]*)/gi)) {
      if (foldedStyleName(reset[1]) === target) return true;
    }
  }
  return false;
}

function existingStyleTableError(document: SharedSubtitleDocument): string | null {
  const modernSections = new Set(["v4+ styles", "v4.00+ styles"]);
  let section = "";
  const formats: string[][] = [];
  let hasSSA = false;
  for (const node of document.nodes) {
    if (node.kind !== "raw") continue;
    const heading = sectionName(node.text);
    if (heading !== null) {
      section = heading;
      if (section === "v4 styles") hasSSA = true;
      continue;
    }
    if (!modernSections.has(section)) continue;
    const match = /^\s*format\s*:\s*(.*)$/i.exec(node.text);
    if (match) formats.push(match[1].split(",").map(field => field.trim()).filter(Boolean));
  }
  if (hasSSA) return "共享 ASS 使用 SSA Style 段，无法安全添加 NNK 回退样式";
  if (formats.length !== 1) return "共享 ASS 的 Style Format 不唯一，无法安全添加 NNK 回退样式";
  const fields = formats[0].map(keyOf);
  if (new Set(fields).size !== fields.length) return "共享 ASS 的 Style Format 含重复列，无法安全添加 NNK 回退样式";
  return null;
}

function styleWithName(source: SharedAssStyle, name: string): SharedAssStyle {
  const fields: Record<string, string> = { ...source.fields, name };
  const rawValues = source.format.map((field, index) => keyOf(field) === "name"
    ? name : source.rawValues[index] ?? fields[keyOf(field)] ?? "");
  return { ...source, fields, format: [...source.format], rawValues,
    originalLine: source.prefix + rawValues.join(",") };
}

function nextSharedStyleID(document: SharedSubtitleDocument): string {
  const known = new Set(document.styles.map(style => style.id));
  let suffix = document.styles.length;
  let id = `style-${suffix++}`;
  while (known.has(id)) id = `style-${suffix++}`;
  return id;
}

function addFallbackStyleToEmptyDocument(
  document: SharedSubtitleDocument,
  source: SharedAssStyle,
  name: string,
): string | null {
  const styleSections = new Set(["v4+ styles", "v4.00+ styles", "v4 styles"]);
  const formats: Array<{ index: number; fields: string[]; section: string }> = [];
  const seenSections = new Set<string>();
  let section = "";
  for (const [index, node] of document.nodes.entries()) {
    if (node.kind !== "raw") continue;
    const heading = sectionName(node.text);
    if (heading !== null) {
      section = heading;
      if (styleSections.has(section)) seenSections.add(section);
      continue;
    }
    if (!styleSections.has(section)) continue;
    const match = /^\s*format\s*:\s*(.*)$/i.exec(node.text);
    if (match) formats.push({ index, fields: match[1].split(",").map(field => field.trim()).filter(Boolean), section });
  }

  const modernFormats = formats.filter(format => format.section !== "v4 styles");
  if (formats.length && modernFormats.length !== formats.length)
    return "共享 ASS 使用 SSA Style 段，无法安全落实 NNK 回退样式";
  if (modernFormats.length > 1 || seenSections.size > 1)
    return "共享 ASS 的 Style Format 不唯一，无法安全落实 NNK 回退样式";

  let formatIndex: number;
  let format: string[];
  let ending = "\n";
  if (modernFormats.length === 1) {
    ({ index: formatIndex, fields: format } = modernFormats[0]);
    const formatNode = document.nodes[formatIndex];
    if (formatNode.kind !== "raw") return "共享 ASS 的 Style Format 节点无效，未写入译文";
    ending = formatNode.ending || "\n";
  } else if (seenSections.size === 1) {
    return "共享 ASS 的 Style Format 行缺失，无法安全落实 NNK 回退样式";
  } else {
    format = ASS_FMT_DEFAULT.map(field => field[0].toUpperCase() + field.slice(1));
    formatIndex = -1;
    const eventHeading = document.nodes.findIndex(node => node.kind === "raw" && sectionName(node.text) === "events");
    if (eventHeading < 0) return "共享 ASS 缺少可定位的 Events 段，无法安全添加样式";
    formatIndex = eventHeading - 1;
  }

  if (!format.some(field => keyOf(field) === "name"))
    return "共享 ASS 的 Style Format 缺少 Name 列，无法安全添加样式";
  const formatKeys = format.map(keyOf);
  if (new Set(formatKeys).size !== formatKeys.length)
    return "共享 ASS 的 Style Format 含重复列，无法安全添加样式";
  if (modernFormats.length === 1) {
    const standardFields = ASS_STYLE_FORMAT.replace(/^Format:\s*/i, "").split(",").map(field => field.trim());
    const missingStandard = standardFields.filter(field => !formatKeys.includes(keyOf(field)));
    if (missingStandard.length) {
      const customFields = format.filter(field => !ASS_FMT_DEFAULT.includes(keyOf(field)));
      format = [...standardFields, ...customFields];
      const formatNode = document.nodes[formatIndex];
      if (formatNode.kind !== "raw") return "共享 ASS 的 Style Format 节点无效，未写入译文";
      formatNode.text = formatNode.text.replace(/^(\s*format\s*:\s*).*$/i, `$1${format.join(", ")}`);
    }
  }
  const fields = Object.fromEntries(format.map(field => {
    const key = keyOf(field);
    return [key, key === "name" ? name : source.fields[key] ?? FIELD_FALLBACK[key] ?? ""];
  }));
  const rawValues = format.map(field => fields[keyOf(field)] ?? "");
  const id = nextSharedStyleID(document);
  const style: SharedAssStyle = {
    id, format: [...format], fields, prefix: "Style: ", rawValues,
    originalLine: "Style: " + rawValues.join(","), ending,
  };

  if (modernFormats.length === 1) {
    const formatNode = document.nodes[formatIndex];
    if (formatNode.kind !== "raw") return "共享 ASS 的 Style Format 节点无效，未写入译文";
    if (!formatNode.ending) formatNode.ending = ending;
    document.styles.push(style);
    document.nodes.splice(formatIndex + 1, 0, { kind: "style", styleId: id });
  } else {
    const eventHeading = document.nodes.findIndex(node => node.kind === "raw" && sectionName(node.text) === "events");
    const sectionHeading: SharedAssNode = { kind: "raw", text: "[V4+ Styles]", ending };
    const formatLine: SharedAssNode = { kind: "raw", text: ASS_STYLE_FORMAT, ending };
    document.styles.push(style);
    document.nodes.splice(eventHeading, 0, sectionHeading, formatLine, { kind: "style", styleId: id });
  }
  return null;
}

function materializeEffectiveTranslationStyle(
  document: SharedSubtitleDocument,
  requestedStyle: string | null,
  profile: "aeg" | "nnk" = "aeg",
): { name: string } | { error: string } {
  const requested = requestedStyle?.trim() ?? "";
  if (!requested) return { name: "" };
  const requestedDuplicates = styleNameError(document, requested);
  if (requestedDuplicates) return { error: requestedDuplicates };
  const requestedDefinition = document.styles.find(style => style.fields.name === requested)
    ?? (profile === "nnk" ? document.styles.find(style =>
      foldedStyleName(style.fields.name ?? "") === foldedStyleName(requested)) : undefined);
  if (requestedDefinition) return { name: requestedDefinition.fields.name };

  const sheet = composeSheet(sharedAssStylesText(document));
  const effectiveName = resolveStyleIn(sheet, requested, "zh");
  const effectiveDuplicates = styleNameError(document, effectiveName);
  if (effectiveDuplicates) return { error: effectiveDuplicates };
  const effectiveDefinition = document.styles.find(style => style.fields.name === effectiveName)
    ?? (profile === "nnk" ? document.styles.find(style =>
      foldedStyleName(style.fields.name ?? "") === foldedStyleName(effectiveName)) : undefined);
  if (effectiveDefinition) return { name: effectiveDefinition.fields.name };

  const fallback = importAssDocument(sheet.stylesBlock).styles.find(style => style.fields.name === effectiveName);
  if (!fallback) return { error: `找不到 NNK 当前译文回退样式「${effectiveName}」，没有创建译文` };
  const baseName = effectiveName.replace(/[\r\n,]/g, " ").trim();
  if (!baseName) return { error: "NNK 当前译文回退样式名称无效，没有创建译文" };
  let name = baseName;
  const isNnkDefaultStyle = profile === "nnk" && [ORIGIN_STYLE, CN_STYLE].includes(name);
  if (styleNameIsUsed(document, name) && !isNnkDefaultStyle) {
    name = `${baseName} (NNK)`;
    let suffix = 2;
    while (styleNameIsUsed(document, name)) name = `${baseName} (NNK ${suffix++})`;
  }

  const styleTableError = document.styles.length ? existingStyleTableError(document) : null;
  if (styleTableError) return { error: styleTableError };

  const candidate: SharedSubtitleDocument = {
    ...document,
    styles: document.styles.map(style => ({ ...style, format: [...style.format], fields: { ...style.fields }, rawValues: [...style.rawValues] })),
    nodes: document.nodes.map(node => ({ ...node })),
  };
  const incomingStyle = styleWithName(fallback, name);
  if (candidate.styles.length) {
    try {
      addAssStyleDefinitions(candidate, { schema: 1, styles: [incomingStyle], events: [], eventOrder: [], nodes: [] });
    } catch (error) {
      return { error: error instanceof Error ? error.message : "共享 ASS 样式无法安全添加，没有创建译文" };
    }
  } else {
    const error = addFallbackStyleToEmptyDocument(candidate, incomingStyle, name);
    if (error) return { error };
  }
  document.styles = candidate.styles;
  document.nodes = candidate.nodes;
  return { name };
}

/** Materialize the fixed NNK fallback rows before a new NNK lane binds to them. */
export function ensureNnkStyleDefinitions(
  document: SharedSubtitleDocument,
  styleNames: readonly string[],
): { styles: string[] } | { error: string } {
  const resolvedStyles: string[] = [];
  for (const name of styleNames) {
    if (!name) { resolvedStyles.push(""); continue; }
    const duplicateError = styleNameError(document, name);
    if (duplicateError) return { error: duplicateError };
    const existing = document.styles.find(style =>
      foldedStyleName(style.fields.name ?? "") === foldedStyleName(name));
    if (existing) { resolvedStyles.push(existing.fields.name); continue; }
    const result = materializeEffectiveTranslationStyle(document, name, "nnk");
    if ("error" in result) return { error: result.error };
    if (foldedStyleName(result.name) !== foldedStyleName(name))
      return { error: `共享 ASS 无法安全创建 NNK 默认样式「${name}」` };
    resolvedStyles.push(result.name);
  }
  return { styles: resolvedStyles };
}

/** First non-empty linked translation creates its Event and effective NNK Style together. */
export function writeLinkedTranslationText<T extends LinkedTranslationSegment>(
  document: SharedSubtitleDocument,
  segment: T,
  text: string,
  defaultStyle: string | null,
  options: { createEmptyTranslation?: boolean; styleProfile?: "aeg" | "nnk" } = {},
): LinkedTranslationWriteResult {
  const translationEventID = segment.ass_event_ids?.zh;
  const translationEvent = translationEventID
    ? document.events.find(event => event.id === translationEventID) ?? null
    : null;
  if (translationEventID && !translationEvent)
    return { changed: false, eventID: null, created: false, error: "译文 ASS Event 绑定已失效，没有写入" };
  if (translationEvent && (translationEvent.kind !== "Dialogue" || isGeneratedAssEvent(translationEvent)))
    return { changed: false, eventID: null, created: false, error: "译文绑定不是普通 Dialogue，没有写入" };
  const createEmptyTranslation = options.createEmptyTranslation === true
    && !text && !translationEvent && !segment.zh;
  if (!createEmptyTranslation && segment.zh === text && (text ? translationEvent?.text === text : !translationEvent))
    return { changed: false, eventID: translationEvent?.id ?? null, created: false };

  if (!text) {
    if (createEmptyTranslation) {
      // An explicit Enter confirmation may create an empty linked Dialogue; blur/Escape still do not.
    } else if (!translationEvent) {
      const changed = segment.zh !== "";
      segment.zh = "";
      return { changed, eventID: null, created: false };
    } else {
      segment.zh = "";
      removeAssEvents(document, new Set([translationEvent.id]));
      if (segment.ass_event_ids) {
        delete segment.ass_event_ids.zh;
        if (!Object.keys(segment.ass_event_ids).length) delete segment.ass_event_ids;
      }
      return { changed: true, eventID: null, created: false, removedEventID: translationEvent.id };
    }
  }

  if (translationEvent) {
    segment.zh = text;
    if (translationEvent.text !== text) updateAssEvent(document, translationEvent.id, { text });
    return { changed: true, eventID: translationEvent.id, created: false };
  }
  if (segment.zh)
    return { changed: false, eventID: null, created: false, error: "译文正文没有可靠 ASS Event 绑定，没有创建新行" };

  const originalEventID = segment.ass_event_ids?.ja;
  const originalEvent = originalEventID
    ? document.events.find(event => event.id === originalEventID) ?? null
    : null;
  if (!originalEvent || originalEvent.kind !== "Dialogue" || isGeneratedAssEvent(originalEvent))
    return { changed: false, eventID: null, created: false, error: "原文没有可靠的普通 Dialogue 绑定，没有创建译文" };
  if (!originalEvent.format.some(field => keyOf(field) === "style")
    || !originalEvent.format.some(field => keyOf(field) === "text"))
    return { changed: false, eventID: null, created: false, error: "原文 ASS Event 缺少 Style 或 Text 列，没有创建译文" };

  const style = materializeEffectiveTranslationStyle(document, defaultStyle, options.styleProfile ?? "aeg");
  if ("error" in style) return { changed: false, eventID: null, created: false, error: style.error };
  const fields = { ...originalEvent.fields };
  fields.start = formatAssTime(Math.round(segment.t0 * 100) / 100);
  fields.end = formatAssTime(Math.round(segment.t1 * 100) / 100);
  fields.style = style.name;
  fields.text = text;
  const rawValues = originalEvent.format.map((name, index) => {
    const key = keyOf(name);
    return key in fields ? fields[key] : originalEvent.rawValues[index] ?? "";
  });
  const event: SharedAssEvent = {
    ...originalEvent,
    id: nextSharedEventID(document),
    kind: "Dialogue",
    fields,
    text,
    prefix: originalEvent.prefix.replace(/^(\s*)(?:dialogue|comment)(\s*:)/i, "$1Dialogue$2") || "Dialogue: ",
    rawValues,
    originalLine: "",
  };
  const originalOrder = document.eventOrder.indexOf(originalEvent.id);
  insertAssEventAtOrder(document, originalOrder < 0 ? document.eventOrder.length : originalOrder + 1, event);
  segment.zh = text;
  segment.ass_event_ids = { ...(segment.ass_event_ids ?? {}), zh: event.id };
  return { changed: true, eventID: event.id, created: true, styleName: style.name };
}
