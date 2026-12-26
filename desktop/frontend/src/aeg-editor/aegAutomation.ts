import {
  assEventFormatAtOrderPosition, exportAssDocument, insertAssEventAtOrder, recordKaraokeTemplaterInput, removeAssEvents, setAssEventOrder,
  type KaraokeTemplaterVideoSize, type SharedAssEvent, type SharedAssStyle, type SharedSubtitleDocument,
} from "../subtitles/sharedDocument.ts";
import { formatAegAssTime, parseAegAssTime } from "./aegWorkspace.ts";
import { insertAegDialogueAsSharedRow } from "./aegDocumentFormat.ts";
import { planAegGridBilingualDelete, type AegGridState } from "./aegGrid.ts";
import { video } from "./lib/media.ts";
import type { AutomationScript } from "../bridge/automation.ts";
import type { Seg, Track, TrackMeta } from "./types.ts";

type AegSharedRows = { segs: Seg[]; tracks: Track[]; trackMeta: TrackMeta | null };

export interface AutomationOutput {
  lines: Record<string, unknown>[];
  selection: number[];
  active: number;
  undoPoint: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAutomationOutput(value: unknown): AutomationOutput {
  if (!isRecord(value) || !Array.isArray(value.lines) || !value.lines.every(isRecord)
    || !Array.isArray(value.selection) || !value.selection.every(item => typeof item === "number" && Number.isInteger(item))
    || typeof value.active !== "number" || !Number.isInteger(value.active)
    || typeof value.undoPoint !== "string") {
    throw new Error("自动化返回的结果格式无效");
  }
  return {
    lines: value.lines as Record<string, unknown>[],
    selection: value.selection as number[],
    active: value.active,
    undoPoint: value.undoPoint,
  };
}

/** Identify the bundled Aegisub 3.4.2 macro without relying on its localized menu label. */
export function isOfficialKaraokeTemplaterRun(
  script: Pick<AutomationScript, "path" | "autoload" | "author" | "version">,
  output: Pick<AutomationOutput, "undoPoint">,
  userAutoloadDirectory: string,
): boolean {
  const normalizePath = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const path = normalizePath(script.path);
  const userDirectory = normalizePath(userAutoloadDirectory);
  if (!userDirectory) return false;
  const inUserAutoload = path === userDirectory || path.startsWith(`${userDirectory}/`);
  return script.autoload
    && !inUserAutoload
    && path.endsWith("/autoload/kara-templater.lua")
    && script.author === "Niels Martin Hansen"
    && script.version === "2.1.7"
    && output.undoPoint === "apply karaoke template";
}

/** Advance the stored input baseline only for a successful bundled Templater result. */
export function recordOfficialKaraokeTemplaterInput(
  document: SharedSubtitleDocument,
  script: Pick<AutomationScript, "path" | "autoload" | "author" | "version">,
  output: Pick<AutomationOutput, "undoPoint">,
  userAutoloadDirectory: string,
  videoSize: KaraokeTemplaterVideoSize | null = null,
): boolean {
  if (!isOfficialKaraokeTemplaterRun(script, output, userAutoloadDirectory)) return false;
  recordKaraokeTemplaterInput(document, videoSize);
  return true;
}

export function automationLine(event: SharedAssEvent) {
  const line: Record<string, unknown> = { ...event.fields };
  line._nnk_id = event.id;
  line.class = "dialogue";
  line.comment = event.kind === "Comment";
  line.text = event.text;
  line.style = event.fields.style ?? "";
  line.effect = event.fields.effect ?? "";
  line.actor = event.fields.name ?? "";
  line.start_time = Math.round(parseAegAssTime(event.fields.start) * 1000);
  line.end_time = Math.round(parseAegAssTime(event.fields.end) * 1000);
  line.layer = Number(event.fields.layer ?? 0);
  line.margin_l = Number(event.fields.marginl ?? 0);
  line.margin_r = Number(event.fields.marginr ?? 0);
  line.margin_t = Number(event.fields.marginv ?? 0);
  line.margin_b = Number(event.fields.marginv ?? 0);
  return line;
}

function infoLines(document: SharedSubtitleDocument) {
  let section = "";
  return document.nodes.flatMap((node, index) => {
    if (node.kind !== "raw") return [];
    const heading = /^\s*\[([^\]]+)]\s*$/.exec(node.text);
    if (heading) { section = heading[1].trim().toLowerCase(); return []; }
    if (section !== "script info") return [];
    const record = /^\s*([^:]+?)\s*:\s*(.*)$/.exec(node.text);
    return record ? [{ class: "info", key: record[1].trim(), value: record[2].trim(), _nnk_id: `info-node-${index}` }] : [];
  });
}

const numberField = (value: string | undefined, fallback: number) => {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
};

function automationStyle(style: SharedAssStyle) {
  const fields = style.fields;
  const flag = (name: string) => numberField(fields[name], 0) !== 0;
  return {
    ...fields,
    class: "style",
    _nnk_id: style.id,
    name: fields.name ?? "",
    fontname: fields.fontname ?? "",
    fontsize: numberField(fields.fontsize, 20),
    color1: fields.primarycolour ?? fields.primarycolor ?? "&H00FFFFFF",
    color2: fields.secondarycolour ?? fields.secondarycolor ?? "&H000000FF",
    color3: fields.outlinecolour ?? fields.outlinecolor ?? "&H00000000",
    color4: fields.backcolour ?? fields.backcolor ?? "&H00000000",
    bold: flag("bold"), italic: flag("italic"), underline: flag("underline"), strikeout: flag("strikeout"),
    scale_x: numberField(fields.scalex, 100), scale_y: numberField(fields.scaley, 100),
    spacing: numberField(fields.spacing, 0), angle: numberField(fields.angle, 0),
    borderstyle: numberField(fields.borderstyle, 1), outline: numberField(fields.outline, 2),
    shadow: numberField(fields.shadow, 0), align: numberField(fields.alignment, 2),
    margin_l: numberField(fields.marginl, 0), margin_r: numberField(fields.marginr, 0),
    margin_t: numberField(fields.marginv, 0), margin_b: numberField(fields.marginv, 0),
    encoding: numberField(fields.encoding, 1),
  };
}

export function automationInput(document: SharedSubtitleDocument, grid: Pick<AegGridState, "selectedEventIDs" | "activeEventID">) {
  const orderedIDs = document.eventOrder;
  const information = infoLines(document);
  const styles = document.styles.map(automationStyle);
  const events = orderedIDs.flatMap(eventID => {
    const event = document.events.find(candidate => candidate.id === eventID);
    return event ? [automationLine(event)] : [];
  });
  const eventOffset = information.length + styles.length;
  const currentVideo = video();
  return {
    lines: [...information, ...styles, ...events],
    selection: orderedIDs.flatMap((eventID, index) => grid.selectedEventIDs.has(eventID) ? [eventOffset + index + 1] : []),
    active: grid.activeEventID ? Math.max(0, eventOffset + orderedIDs.indexOf(grid.activeEventID) + 1) : 0,
    videoSize: currentVideo?.videoWidth && currentVideo.videoHeight
      ? { width: currentVideo.videoWidth, height: currentVideo.videoHeight, type: 0 } : undefined,
  };
}

function macroFieldAlias(field: string): string {
  switch (field) {
    case "start": return "start_time";
    case "end": return "end_time";
    case "name": return "actor";
    case "marginv": return "margin_t";
    default: return field;
  }
}

function formatAutomationTime(milliseconds: number): string {
  return formatAegAssTime(milliseconds / 1000);
}

function macroFieldValue(row: Record<string, unknown>, field: string, fallback: string): string {
  if (field === "marginv") {
    for (const alias of ["margin_t", "margin_b"]) {
      if (!Object.hasOwn(row, alias) || row[alias] == null) continue;
      const value = String(row[alias]);
      if (value !== fallback && Number(value) !== Number(fallback)) return value;
    }
  }
  const alias = macroFieldAlias(field);
  const value = Object.hasOwn(row, alias) ? row[alias] : row[field];
  if (value === undefined || value === null) return fallback;
  if (field === "start" || field === "end") {
    if (typeof value === "string" && /^\d+:\d{1,2}:\d{1,2}(?:\.\d{1,3})?$/.test(value.trim())) return value.trim();
    const milliseconds = typeof value === "number" ? value : Number(value);
    return Number.isFinite(milliseconds) ? formatAutomationTime(milliseconds) : fallback;
  }
  if (typeof value === "number" && Number.isFinite(value) && Number(value) === Number(fallback)) return fallback;
  return String(value);
}

function invalidDialogueField(name: string, expected: string): never {
  throw new Error(`对话字幕行的字段“${name}”缺失或无效（需要 ${expected}）`);
}

function requiredLuaString(row: Record<string, unknown>, name: string): string {
  const value = row[name];
  // Lua 5.1's lua_isstring also accepts numbers that lua_tostring can convert.
  if (typeof value !== "string" && typeof value !== "number") return invalidDialogueField(name, "string");
  return String(value);
}

function requiredLuaInteger(row: Record<string, unknown>, name: string): number {
  const value = row[name];
  const number = typeof value === "number" ? value
    : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  // Lua 5.1's lua_isnumber accepts numeric strings; get_int_field then truncates.
  if (!Number.isFinite(number)) return invalidDialogueField(name, "number");
  return Math.trunc(number);
}

function requiredLuaDialogue(row: Record<string, unknown>) {
  if (typeof row.class !== "string" && typeof row.class !== "number")
    throw new Error("表格缺少“class”字段，无法转换为 AssEntry");
  const className = String(row.class).toLowerCase();
  if (className !== "dialogue") throw new Error(`发现未识别类型的字幕行：${className}`);
  if (typeof row.comment !== "boolean") return invalidDialogueField("comment", "boolean");
  const kind: SharedAssEvent["kind"] = row.comment ? "Comment" : "Dialogue";
  const fields: Record<string, string> = {
    layer: String(requiredLuaInteger(row, "layer")),
    start: formatAutomationTime(requiredLuaInteger(row, "start_time")),
    end: formatAutomationTime(requiredLuaInteger(row, "end_time")),
    style: requiredLuaString(row, "style"),
    name: requiredLuaString(row, "actor"),
    marginl: String(requiredLuaInteger(row, "margin_l")),
    marginr: String(requiredLuaInteger(row, "margin_r")),
    marginv: String(requiredLuaInteger(row, "margin_t")),
    effect: requiredLuaString(row, "effect"),
  };
  const text = requiredLuaString(row, "text");
  return { kind, fields, text };
}

function updateAutomationEvent(event: SharedAssEvent, row: Record<string, unknown>) {
  const values = requiredLuaDialogue(row);
  const inputValues = requiredLuaDialogue(automationLine(event));
  const { kind } = values;
  if (kind !== event.kind) {
    event.kind = kind;
    event.prefix = event.prefix.replace(/^(\s*)(?:dialogue|comment)(\s*:)/i, `$1${kind}$2`);
  }
  for (const [field, value] of Object.entries(values.fields)) {
    if (value !== inputValues.fields[field]) event.fields[field] = value;
  }
  event.text = values.text;
  for (const field of event.format) {
    const key = field.trim().toLowerCase();
    if (key === "text" || Object.hasOwn(values.fields, key)) continue;
    const previous = event.fields[key] ?? "";
    const next = macroFieldValue(row, key, previous);
    if (next !== previous) event.fields[key] = next;
  }
}

function createAutomationEvent(document: SharedSubtitleDocument, row: Record<string, unknown>): SharedAssEvent {
  const { kind, fields, text } = requiredLuaDialogue(row);
  const format = assEventFormatAtOrderPosition(document, document.eventOrder.length);
  const values = new Map<string, string>(Object.entries(fields));
  values.set("text", text);
  for (const field of format) {
    const key = field.trim().toLowerCase();
    if (values.has(key)) fields[key] = values.get(key)!;
    else {
      const value = Object.hasOwn(row, key) ? row[key] : undefined;
      fields[key] = value == null ? "" : String(value);
    }
  }
  const event: SharedAssEvent = {
    id: `automation-${crypto.randomUUID()}`, kind, format, fields,
    text,
    prefix: `${kind}: `,
    rawValues: [], originalLine: "", ending: "",
  };
  event.rawValues = event.format.map(field => field.trim().toLowerCase() === "text"
    ? event.text : fields[field.trim().toLowerCase()] ?? "");
  return event;
}

function styleFieldAlias(field: string): string {
  switch (field.trim().toLowerCase()) {
    case "primarycolour": case "primarycolor": return "color1";
    case "secondarycolour": case "secondarycolor": return "color2";
    case "outlinecolour": case "outlinecolor": return "color3";
    case "backcolour": case "backcolor": return "color4";
    case "scalex": return "scale_x";
    case "scaley": return "scale_y";
    case "alignment": return "align";
    case "marginl": return "margin_l";
    case "marginr": return "margin_r";
    case "marginv": return "margin_t";
    default: return field.trim().toLowerCase();
  }
}

function styleFieldValue(row: Record<string, unknown>, field: string, fallback: string): string {
  const key = field.trim().toLowerCase();
  const alias = styleFieldAlias(key);
  const value = Object.hasOwn(row, alias) ? row[alias] : row[key];
  if (value === undefined || value === null) return fallback;
  if (["bold", "italic", "underline", "strikeout"].includes(key) && typeof value === "boolean") return value ? "-1" : "0";
  return String(value);
}

function updateAutomationStyle(style: SharedAssStyle, row: Record<string, unknown>) {
  for (const [index, field] of style.format.entries()) {
    const key = field.trim().toLowerCase();
    const fallback = style.fields[key] ?? style.rawValues[index] ?? "";
    const value = styleFieldValue(row, key, fallback);
    if (value !== fallback) style.fields[key] = value;
  }
}

function createAutomationStyle(template: SharedAssStyle, row: Record<string, unknown>): SharedAssStyle {
  const style: SharedAssStyle = {
    id: `automation-style-${crypto.randomUUID()}`,
    format: [...template.format], fields: { ...template.fields }, prefix: template.prefix,
    rawValues: [...template.rawValues], originalLine: "", ending: template.ending,
  };
  updateAutomationStyle(style, row);
  style.rawValues = style.format.map((field, index) => style.fields[field.trim().toLowerCase()] ?? style.rawValues[index] ?? "");
  style.originalLine = style.prefix + style.rawValues.join(",");
  return style;
}

function assertAutomationInfoUnchanged(document: SharedSubtitleDocument, lines: readonly Record<string, unknown>[]) {
  const expected = infoLines(document);
  const returned = lines.filter(line => String(line.class ?? "").toLowerCase() === "info");
  if (returned.length !== expected.length) throw new Error("自动化宏改动了 Script Info；当前事务只接受模板生成的 Style 和 Event 行");
  for (const [index, line] of returned.entries()) {
    if (line._nnk_id !== expected[index]._nnk_id || String(line.key ?? "") !== expected[index].key
      || String(line.value ?? "") !== expected[index].value) {
      throw new Error("自动化宏改动了 Script Info；候选文档未应用");
    }
  }
}

export function automationControlPlacement(control: Record<string, unknown>) {
  const integer = (value: unknown, fallback: number) => {
    const number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? Math.floor(number) : fallback;
  };
  const x = Math.max(0, integer(control.x, 0));
  const y = Math.max(0, integer(control.y, 0));
  const width = Math.max(1, integer(control.width, 1));
  const height = Math.max(1, integer(control.height, 1));
  return {
    column: x + 1,
    row: y + 1,
    columnSpan: width,
    rowSpan: height,
  };
}

export function automationControlColumnCount(controls: readonly Record<string, unknown>[]) {
  return controls.reduce((count, control) => {
    const placement = automationControlPlacement(control);
    return Math.max(count, placement.column + placement.columnSpan - 1);
  }, 1);
}

/**
 * Apply a macro candidate and its shared subtitle rows as one pure transaction plan.
 * No live ASS or common row changes until the caller accepts the full result.
 */
export function applyAutomationOutput(
  document: SharedSubtitleDocument,
  output: AutomationOutput,
  sourceRows: AegSharedRows,
) {
  if (!Array.isArray(output.lines)) throw new Error("自动化返回的字幕表格式无效");
  const candidate = structuredClone(document);
  assertAutomationInfoUnchanged(document, output.lines);
  const originalStyleIDs = new Set(candidate.styles.map(style => style.id));
  const originalStyleOrder = candidate.styles.map(style => style.id);
  const usedStyleIDs = new Set<string>();
  const outputStyles: SharedAssStyle[] = [];
  const outputOriginalStyleIDs: string[] = [];
  const outputNewStyles: SharedAssStyle[] = [];
  const originalIDs = new Set(candidate.events.map(event => event.id));
  const usedIDs = new Set<string>();
  const outputIDs: string[] = [];
  const outputEventIDByTableIndex: (string | null)[] = [];
  const insertedDialogueIDs: string[] = [];
  const styleTemplate = candidate.styles[0];
  let sawOriginalStyle = false;
  for (const row of output.lines) {
    const className = String(row.class ?? "").toLowerCase();
    if (className === "info") { outputEventIDByTableIndex.push(null); continue; }
    if (className === "style") {
      const rowID = typeof row._nnk_id === "string" ? row._nnk_id : "";
      let style = rowID && originalStyleIDs.has(rowID) && !usedStyleIDs.has(rowID)
        ? candidate.styles.find(item => item.id === rowID) : undefined;
      if (!style) {
        if (rowID) throw new Error("自动化返回了重复或未知的 ASS Style 身份");
        if (sawOriginalStyle) throw new Error("自动化在现有 ASS Style 之后插入了新 Style，候选文档未应用");
        if (!styleTemplate) throw new Error("没有可用于新建自动化样式的 ASS 格式");
        style = createAutomationStyle(styleTemplate, row);
        outputNewStyles.push(style);
      } else {
        sawOriginalStyle = true;
        outputOriginalStyleIDs.push(style.id);
        updateAutomationStyle(style, row);
      }
      usedStyleIDs.add(style.id);
      outputStyles.push(style);
      outputEventIDByTableIndex.push(null);
      continue;
    }
    if (className !== "dialogue") {
      if (!className) throw new Error("表格缺少“class”字段，无法转换为 AssEntry");
      throw new Error(`发现未识别类型的字幕行：${className}`);
    }
    const rowID = typeof row._nnk_id === "string" ? row._nnk_id : "";
    let event = rowID && originalIDs.has(rowID) && !usedIDs.has(rowID)
      ? candidate.events.find(item => item.id === rowID) : undefined;
    if (!event) {
      event = createAutomationEvent(candidate, row);
      insertAssEventAtOrder(candidate, candidate.eventOrder.length, event);
      if (event.kind === "Dialogue") insertedDialogueIDs.push(event.id);
    } else {
      updateAutomationEvent(event, row);
    }
    usedIDs.add(event.id);
    outputIDs.push(event.id);
    outputEventIDByTableIndex.push(event.id);
  }
  if (outputOriginalStyleIDs.length !== originalStyleOrder.length
    || outputOriginalStyleIDs.some((id, index) => id !== originalStyleOrder[index])) {
    throw new Error("自动化删除或重排了原有 ASS Style；候选文档未应用");
  }
  candidate.styles = outputStyles;
  if (outputNewStyles.length) {
    const firstStyleNode = candidate.nodes.findIndex(node => node.kind === "style");
    if (firstStyleNode < 0) throw new Error("ASS 文档缺少 Style 节点，无法安全插入自动化样式");
    candidate.nodes.splice(firstStyleNode, 0, ...outputNewStyles.map(style => ({ kind: "style" as const, styleId: style.id })));
  }
  const deletedIDs = new Set([...originalIDs].filter(id => !usedIDs.has(id)));
  const sharedRows = structuredClone(sourceRows);
  const sourceSegments = [...sharedRows.segs, ...sharedRows.tracks.flatMap(track => track.segs)];
  const deletePlan = planAegGridBilingualDelete(deletedIDs, sourceSegments);
  const removedSegments = new Set(deletePlan.segmentsToRemove);
  for (const { segment } of deletePlan.segmentsToUnbindOriginal) {
    if (!segment.ass_event_ids) continue;
    delete segment.ass_event_ids.ja;
    segment.ja = "";
    if (!Object.keys(segment.ass_event_ids).length) delete segment.ass_event_ids;
  }
  const deletedEventSet = deletePlan.eventIDs;
  for (const segment of sourceSegments) {
    if (removedSegments.has(segment) || !segment.ass_event_ids) continue;
    for (const side of ["ja", "zh"] as const) {
      const eventID = segment.ass_event_ids[side];
      if (!eventID || !deletedEventSet.has(eventID)) continue;
      delete segment.ass_event_ids[side];
      segment[side] = "";
    }
    if (!segment.ass_event_ids.ja && !segment.ass_event_ids.zh) delete segment.ass_event_ids;
  }
  sharedRows.segs = sharedRows.segs.filter(segment => !removedSegments.has(segment));
  sharedRows.tracks = sharedRows.tracks.map(track => ({
    ...track,
    segs: track.segs.filter(segment => !removedSegments.has(segment)),
  }));
  removeAssEvents(candidate, deletePlan.eventIDs);
  const survivingIDs = outputIDs.filter(id => !deletePlan.eventIDs.has(id));
  setAssEventOrder(candidate, survivingIDs);

  const formatRows = {
    subtitles: sharedRows.segs,
    tracks: sharedRows.tracks,
    track_meta: sharedRows.trackMeta ?? {
      name: "默认轨",
      ja: { hidden: false, style: null },
      zh: { hidden: false, style: null },
    },
  };
  for (const eventID of insertedDialogueIDs) {
    if (survivingIDs.includes(eventID)) insertAegDialogueAsSharedRow(candidate, eventID, formatRows);
  }

  const nextEvents = new Map(candidate.events.map(event => [event.id, event]));
  for (const original of document.events) {
    const next = nextEvents.get(original.id);
    if (!next) continue;
    const textChanged = original.text !== next.text;
    const timeChanged = original.fields.start !== next.fields.start || original.fields.end !== next.fields.end;
    const styleChanged = original.fields.style !== next.fields.style;
    if (!textChanged && !timeChanged && !styleChanged) continue;
    for (const segment of sourceSegments) {
      const eventIDs = segment.ass_event_ids ?? {};
      if (textChanged && eventIDs.ja === next.id) {
        segment.ja = next.text;
        delete segment.low_conf;
      }
      if (textChanged && eventIDs.zh === next.id) {
        segment.zh = next.text;
      }
      const side = eventIDs.ja === next.id ? "ja" : eventIDs.zh === next.id ? "zh" : null;
      if (side && styleChanged) {
        segment.style = { ...(segment.style ?? {}), [side]: next.fields.style ?? "" };
      }
      if (side && timeChanged) {
        segment.t0 = parseAegAssTime(next.fields.start);
        segment.t1 = parseAegAssTime(next.fields.end);
        for (const pairedID of Object.values(eventIDs)) {
          const paired = pairedID ? nextEvents.get(pairedID) : undefined;
          if (!paired) continue;
          paired.fields.start = formatAegAssTime(segment.t0);
          paired.fields.end = formatAegAssTime(segment.t1);
        }
      }
    }
  }
  const selection = Array.isArray(output.selection) ? output.selection : [];
  const selectedIDs = selection.flatMap(index => {
    if (!Number.isInteger(index) || index < 1 || index > outputEventIDByTableIndex.length) return [];
    const eventID = outputEventIDByTableIndex[index - 1];
    if (!eventID) return [];
    return deletePlan.eventIDs.has(eventID) ? [] : [eventID];
  });
  const activeOutputID = Number.isInteger(output.active) && output.active >= 1 && output.active <= outputEventIDByTableIndex.length
    ? outputEventIDByTableIndex[output.active - 1] : null;
  const activeID = activeOutputID && !deletePlan.eventIDs.has(activeOutputID) ? activeOutputID : null;
  return { document: candidate, orderedIDs: survivingIDs, selectedIDs, activeID, ...sharedRows };
}

export function automationOutputChangesDocument(
  sourceDocument: SharedSubtitleDocument,
  sourceRows: Pick<AegSharedRows, "segs" | "tracks">,
  result: ReturnType<typeof applyAutomationOutput>,
): boolean {
  return JSON.stringify(result.document.eventOrder) !== JSON.stringify(sourceDocument.eventOrder)
    || JSON.stringify(result.document.events) !== JSON.stringify(sourceDocument.events)
    || result.document.karaokeTemplaterInputFingerprint !== sourceDocument.karaokeTemplaterInputFingerprint
    || JSON.stringify(result.document.karaokeTemplaterVideoSize) !== JSON.stringify(sourceDocument.karaokeTemplaterVideoSize)
    || exportAssDocument(result.document) !== exportAssDocument(sourceDocument)
    || JSON.stringify({ segs: result.segs, tracks: result.tracks })
      !== JSON.stringify({ segs: sourceRows.segs, tracks: sourceRows.tracks });
}

/** Build one macro candidate and advance its Templater baseline only for the fixed bundled macro. */
export function applyAutomationMacroOutput(
  document: SharedSubtitleDocument,
  output: AutomationOutput,
  sourceRows: AegSharedRows,
  script: Pick<AutomationScript, "path" | "autoload" | "author" | "version">,
  userAutoloadDirectory: string,
  videoSize: KaraokeTemplaterVideoSize | null = null,
) {
  const applied = applyAutomationOutput(document, output, sourceRows);
  recordOfficialKaraokeTemplaterInput(applied.document, script, output, userAutoloadDirectory, videoSize);
  return applied;
}
