import type { AegStoredDocument, AegStoredEvent, AegStoredNode, EditDocument, EditSegment, EditTrack } from "../documents/types.ts";
import type { AxisRow } from "../subtitles/assAxis.ts";
import { ASS_EVENTS_HEAD } from "../subtitles/constants.ts";
import { assNm, assTs } from "../subtitles/format.ts";
import { parseAssFile } from "../subtitles/ass/file.ts";
import { writeImportedAss } from "../subtitles/ass/write.ts";
import { assHeadOf, composeSheet, resolveStyleIn } from "../subtitles/styles.ts";
import { replaceAssTextFromNnk } from "../subtitles/assTextProjection.ts";
import { normalizeSegAss } from "../subtitles/segment.ts";
import type { SubtitleSegment } from "../subtitles/types.ts";
import {
  importAssDocument, insertAssEventAtOrder, parseAssTime, sharedSegmentIDForAssEvent,
  sharedAssStylesText, type SharedAssEvent, type SharedAssNode, type SharedSubtitleDocument,
} from "../subtitles/sharedDocument.ts";

type SharedSegmentLocation = { segment: EditSegment; track: EditTrack | null };
type EventBinding = { segment: EditSegment; side: "ja" | "zh" };
type SharedDocumentRows = Pick<EditDocument, "subtitles" | "tracks" | "track_meta" | "styles"> & {
  aeg_document?: AegStoredDocument;
};
type SharedSideStyles = Record<"ja" | "zh", string>;
type SharedStyleContext = {
  sheet: ReturnType<typeof composeSheet>;
  fallbackStyles: SharedSideStyles;
};

export interface AegDirectAssImport {
  rows: AxisRow[];
  styles: string;
  aegDocument: AegStoredDocument;
}

function directAssRowTrackGroup(row: AxisRow): string {
  const speaker = row.spk.trim();
  if (speaker) return speaker;
  const hasJa = Boolean(row.ass_event_ids?.ja || row.ja.trim());
  const hasZh = Boolean(row.ass_event_ids?.zh || row.zh.trim());
  if (hasJa === hasZh) return "";
  return row.style?.[hasJa ? "ja" : "zh"]?.trim() ?? "";
}

function rowsOverlapOnSharedSide(left: AxisRow, right: AxisRow): boolean {
  if (left.t0 >= right.t1 || right.t0 >= left.t1) return false;
  const sharesJa = Boolean(left.ass_event_ids?.ja || left.ja.trim())
    && Boolean(right.ass_event_ids?.ja || right.ja.trim());
  const sharesZh = Boolean(left.ass_event_ids?.zh || left.zh.trim())
    && Boolean(right.ass_event_ids?.zh || right.zh.trim());
  return sharesJa || sharesZh;
}

/** Keep direct-Aeg import lane ownership in the shared document's existing track fields. */
function assignAegDirectImportTrackGroups(rows: AxisRow[]): void {
  const groups = new Map<string, number[]>();
  rows.forEach((row, index) => {
    const group = directAssRowTrackGroup(row);
    const members = groups.get(group) ?? [];
    members.push(index);
    groups.set(group, members);
  });

  const lanesByGroup = new Map<string, number[][]>();
  for (const [group, members] of groups) {
    const ordered = [...members].sort((left, right) =>
      rows[left].t0 - rows[right].t0 || rows[left].t1 - rows[right].t1 || left - right);
    const lanes: number[][] = [];
    const activeByLane: number[][] = [];
    for (const index of ordered) {
      const row = rows[index];
      let lane = activeByLane.findIndex(activeRows => {
        const stillActive = activeRows.filter(previous => rows[previous].t1 > row.t0);
        activeRows.splice(0, activeRows.length, ...stillActive);
        return !stillActive.some(previous => rowsOverlapOnSharedSide(rows[previous], row));
      });
      if (lane < 0) {
        lane = lanes.length;
        lanes.push([]);
        activeByLane.push([]);
      }
      lanes[lane].push(index);
      activeByLane[lane].push(index);
    }
    lanesByGroup.set(group, lanes);
  }

  const defaultGroup = lanesByGroup.get("") ?? [];
  const needsNamedDefault = defaultGroup.length > 1 || groups.size > 1;
  const defaultNameConflicts = groups.has("默认轨");
  const reservedLabels = new Set([...groups.keys()].filter(Boolean));
  if (needsNamedDefault) reservedLabels.add("默认轨");
  const usedLabels = new Set<string>();
  const nextAvailableLabel = (base: string, firstSuffix: number): string => {
    let suffix = firstSuffix;
    let candidate = `${base} (${suffix})`;
    while (reservedLabels.has(candidate) || usedLabels.has(candidate)) {
      suffix++;
      candidate = `${base} (${suffix})`;
    }
    return candidate;
  };

  for (const [group, lanes] of lanesByGroup) {
    const nameBase = group || "默认轨";
    const shouldName = Boolean(group) || lanes.length > 1 || needsNamedDefault;
    if (!shouldName) continue;
    for (const [laneIndex, members] of lanes.entries()) {
      let label: string;
      if (laneIndex === 0 && group) {
        label = group;
      } else if (laneIndex === 0 && !usedLabels.has(nameBase)
        && (group !== "" || !defaultNameConflicts)) {
        label = nameBase;
      } else {
        label = nextAvailableLabel(nameBase, laneIndex === 0 ? 2 : laneIndex + 1);
      }
      usedLabels.add(label);
      for (const index of members) rows[index].spk = label;
    }
  }
}

type SegmentCollections = { subtitles: EditSegment[]; tracks: { segs: EditSegment[] }[] };

function segmentsOf(document: SegmentCollections): EditSegment[] {
  return [...document.subtitles, ...document.tracks.flatMap(track => track.segs)];
}

function makeSegmentID(): string {
  const random = globalThis.crypto?.randomUUID?.()
    ?? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  return "aeg-row-" + random;
}

/** Common row IDs are the stable anchors referenced from aeg_document. */
export function ensureAegSegmentIDs(
  document: SegmentCollections,
  sourceIdentity?: string,
): boolean {
  const used = new Set<string>();
  let changed = false;
  for (const segment of segmentsOf(document)) {
    if (typeof segment.id === "string" && segment.id.trim() && !used.has(segment.id)) {
      used.add(segment.id);
      continue;
    }
    const sourceEventID = segment.ass_event_ids?.ja ?? segment.ass_event_ids?.zh;
    let id = sourceEventID ? sharedSegmentIDForAssEvent(sourceEventID, sourceIdentity) : makeSegmentID();
    while (used.has(id)) id = makeSegmentID();
    segment.id = id;
    used.add(id);
    changed = true;
  }
  return changed;
}

function locateSharedSegment(
  document: Pick<EditDocument, "subtitles" | "tracks">,
  segmentID: string,
): SharedSegmentLocation | null {
  const matches: SharedSegmentLocation[] = [];
  for (const segment of document.subtitles) if (segment.id === segmentID) matches.push({ segment, track: null });
  for (const track of document.tracks)
    for (const segment of track.segs) if (segment.id === segmentID) matches.push({ segment, track });
  return matches.length === 1 ? matches[0] : null;
}

function laneStyle(location: SharedSegmentLocation, side: "ja" | "zh", document: SharedDocumentRows): string | null {
  return location.segment.style?.[side]
    ?? (location.track ? location.track[side].style : document.track_meta[side].style)
    ?? null;
}

function sharedStyleContext(edit: SharedDocumentRows): SharedStyleContext {
  const sheet = composeSheet(edit.styles ?? "");
  return {
    sheet,
    fallbackStyles: {
      ja: resolveStyleIn(sheet, "JP", "ja"),
      zh: resolveStyleIn(sheet, "CN", "zh"),
    },
  };
}

function setCommonStyle(
  location: SharedSegmentLocation,
  side: "ja" | "zh",
  styleName: string,
  edit: SharedDocumentRows,
  styleContext: SharedStyleContext,
): void {
  const next = { ...(location.segment.style ?? {}) };
  const explicit = location.segment.style?.[side];
  const resolve = (name: string) => resolveStyleIn(styleContext.sheet, name, side);
  if (explicit !== undefined && styleName === explicit) return;
  if (explicit && styleName && resolve(explicit) === resolve(styleName)) return;
  const inherited = location.track
    ? location.track[side].style ?? null
    : edit.track_meta[side].style ?? null;
  const matchesInherited = inherited !== null && resolve(styleName) === resolve(inherited);
  const matchesFallback = inherited === null && resolve(styleName) === styleContext.fallbackStyles[side];
  if (styleName && !matchesInherited && !matchesFallback)
    next[side] = styleName;
  else delete next[side];
  if (Object.keys(next).length) location.segment.style = next;
  else delete location.segment.style;
}

function bindEvent(segment: EditSegment, side: "ja" | "zh", eventID: string): void {
  segment.ass_event_ids = { ...segment.ass_event_ids, [side]: eventID };
}

function normalizedHardBreakText(text: string): string {
  return text.replace(/\\N/g, "\n").replace(/\r\n?/g, "\n");
}

function commonEventFields(event: SharedAssEvent, mapped: boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(event.fields).filter(([name]) =>
    name !== "text" && (!mapped || !["start", "end", "style"].includes(name))));
}

function bindingsByEvent(segments: readonly EditSegment[]): Map<string, EventBinding> {
  const result = new Map<string, EventBinding>();
  for (const segment of segments) {
    for (const side of ["ja", "zh"] as const) {
      const eventID = segment.ass_event_ids?.[side];
      if (!eventID) continue;
      if (result.has(eventID)) throw new Error("同一个 ASS Event 不能关联多个共享字幕侧：" + eventID);
      result.set(eventID, { segment, side });
    }
  }
  return result;
}

function parseStoredNode(value: unknown, styles: SharedSubtitleDocument["styles"]): SharedAssNode {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Aeg 文档节点格式无效");
  const raw = value as Record<string, unknown>;
  if (raw.kind === "raw" && typeof raw.text === "string" && typeof raw.ending === "string")
    return { kind: "raw", text: raw.text, ending: raw.ending };
  if (raw.kind === "event" && typeof raw.eventId === "string")
    return { kind: "event", eventId: raw.eventId,
      ...(typeof raw.ending === "string" ? { ending: raw.ending } : {}) };
  if (raw.kind === "style" && typeof raw.name === "string") {
    const matches = styles.filter(style => (style.fields.name ?? "") === raw.name);
    const occurrence = raw.occurrence;
    if (occurrence === undefined) {
      if (matches.length !== 1)
        throw new Error(`Aeg 节点 Style 名称 ${raw.name} 缺失或不唯一`);
      return { kind: "style", styleId: matches[0].id };
    }
    if (matches.length < 2 || typeof occurrence !== "number" || !Number.isInteger(occurrence)
      || occurrence < 0 || occurrence >= matches.length)
      throw new Error(`Aeg 节点 Style 名称 ${raw.name} 的重复序号无效`);
    return { kind: "style", styleId: matches[occurrence].id };
  }
  throw new Error("Aeg 文档包含不受支持的节点");
}

function validAegDocument(value: unknown): value is AegStoredDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return raw.schema === 1 && raw.body_format === "ass" && Array.isArray(raw.events)
    && Array.isArray(raw.nodes);
}

function parseStoredEvent(value: unknown): AegStoredEvent {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Aeg Event 格式无效");
  const event = value as Record<string, unknown>;
  if (typeof event.id !== "string" || !event.id
    || (event.kind !== "Dialogue" && event.kind !== "Comment")
    || !Array.isArray(event.format) || !event.format.every(item => typeof item === "string")
    || !event.fields || typeof event.fields !== "object" || Array.isArray(event.fields))
    throw new Error("Aeg Event 身份或格式无效");
  const fields = event.fields as Record<string, unknown>;
  if (Object.values(fields).some(item => typeof item !== "string"))
    throw new Error("Aeg Event 字段值必须是文本");
  const mapped = typeof event.segment_id === "string" && (event.side === "ja" || event.side === "zh");
  if ((event.segment_id !== undefined || event.side !== undefined) && !mapped)
    throw new Error("Aeg Event 的共同字幕关联不完整");
  if (!mapped && typeof event.text !== "string") throw new Error("未关联的 Aeg Event 缺少 Text");
  if (mapped && ["start", "end", "style", "text"].some(name => name in fields))
    throw new Error("已关联 Aeg Event 在扩展中重复保存共同字幕字段");
  return {
    id: event.id,
    kind: event.kind,
    format: event.format as string[],
    prefix: typeof event.prefix === "string" ? event.prefix : event.kind + ": ",
    ending: typeof event.ending === "string" ? event.ending : "\n",
    fields: fields as Record<string, string>,
    ...(mapped ? { segment_id: event.segment_id as string, side: event.side as "ja" | "zh" } : {}),
    ...(!mapped ? { text: event.text as string } : {}),
  };
}

function applyStoredAegDocument(
  document: SharedSubtitleDocument,
  source: AegStoredDocument,
  edit: EditDocument,
): SharedSubtitleDocument {
  const sourceStyles = importAssDocument(edit.styles ?? "").styles;
  const styleContext = sharedStyleContext(edit);
  if (sourceStyles.length) document.styles = sourceStyles;
  const storedEvents = source.events.map(parseStoredEvent);
  const locations = new Map<string, SharedSegmentLocation>();
  const index = (segment: EditSegment, track: EditTrack | null) => {
    if (segment.id) locations.set(segment.id, { segment, track });
  };
  for (const segment of edit.subtitles) index(segment, null);
  for (const track of edit.tracks) for (const segment of track.segs) index(segment, track);
  const eventIDs = new Set<string>();
  const events: SharedAssEvent[] = [];
  const boundSides = new Set<string>();
  for (const saved of storedEvents) {
    if (eventIDs.has(saved.id)) throw new Error("Aeg 文档包含重复 Event ID：" + saved.id);
    eventIDs.add(saved.id);
    const mapped = !!saved.segment_id;
    const location = mapped ? locations.get(saved.segment_id!) : null;
    if (mapped && !location) throw new Error("Aeg Event 引用了不存在或重复的共享字幕行：" + saved.segment_id);
    const side = mapped ? saved.side! : null;
    const fields = { ...saved.fields };
    let text = saved.text ?? "";
    if (location && side) {
      const bindingKey = `${saved.segment_id}\u0000${side}`;
      if (boundSides.has(bindingKey))
        throw new Error(`共享字幕侧被多个 Aeg Event 关联：${saved.segment_id}/${side}`);
      boundSides.add(bindingKey);
      text = (location.segment[side] ?? "").replace(/\r\n?/g, "\n").replace(/\n/g, "\\N");
      fields.start = assTs(location.segment.t0);
      fields.end = assTs(location.segment.t1);
      fields.style = laneStyle(location, side, edit) ?? styleContext.fallbackStyles[side];
      bindEvent(location.segment, side, saved.id);
    }
    const rawValues = saved.format.map(name => {
      const key = name.trim().toLowerCase();
      return key === "text" ? text : fields[key] ?? "";
    });
    events.push({
      id: saved.id,
      kind: saved.kind,
      format: [...saved.format],
      fields,
      text,
      prefix: saved.prefix,
      rawValues,
      originalLine: "",
      ending: saved.ending,
    });
  }
  const orderedIDs = events.map(event => event.id);
  const nodes: SharedAssNode[] = [];
  for (const storedNode of source.nodes) {
    const node = parseStoredNode(storedNode, document.styles);
    if (node.kind === "event") {
      if (!eventIDs.has(node.eventId)) throw new Error("Aeg 节点引用了不存在的 Event：" + node.eventId);
      nodes.push(node);
      continue;
    }
    nodes.push(node);
  }
  document.events = events;
  document.eventOrder = [...orderedIDs];
  document.nodes = nodes;
  document.sourceFormat = source.source_format;
  document.aeg_show_original = source.show_original;
  document.karaokeTemplaterInputFingerprint = source.karaoke_templater_input_fingerprint;
  document.karaokeTemplaterVideoSize = source.karaoke_templater_video_size;
  return document;
}

function mergeLegacyAssDocument(
  document: SharedSubtitleDocument,
  edit: SharedDocumentRows,
): SharedSubtitleDocument {
  const eventByID = new Map(document.events.map(event => [event.id, event]));
  for (const segment of segmentsOf(edit)) {
    for (const side of ["ja", "zh"] as const) {
      const eventID = segment.ass_event_ids?.[side];
      const event = eventID ? eventByID.get(eventID) : undefined;
      if (!event || event.kind !== "Dialogue") continue;
      event.fields.start = assTs(segment.t0);
      event.fields.end = assTs(segment.t1);
      event.fields.style = segment.style?.[side] ?? event.fields.style ?? "";
      const replacement = replaceAssTextFromNnk(event.text, segment[side] ?? "");
      if (replacement !== null) event.text = replacement;
    }
  }
  return document;
}

export interface AegDocumentBuildResult {
  document: SharedSubtitleDocument;
  initialImport: boolean;
}

function buildSharedAssInput(edit: EditDocument, skipBound = false): { ass: string; sources: EventBinding[] } {
  const sheet = composeSheet(edit.styles ?? "");
  const lines: string[] = [];
  const sources: EventBinding[] = [];
  const lanes: SharedSegmentLocation[][] = [
    edit.subtitles.map(segment => ({ segment, track: null })),
    ...edit.tracks.map(track => track.segs.map(segment => ({ segment, track }))),
  ];
  const defaultNames = { ja: "JP", zh: "CN" } as const;

  for (const lane of lanes) {
    const track = lane[0]?.track ?? null;
    const name = track?.name ?? edit.track_meta.name;
    for (const side of ["zh", "ja"] as const) {
      const ordered = lane
        .map((location, index) => ({ location, index }))
        .filter(({ location }) => Boolean(location.segment[side]?.trim())
          && !(skipBound && location.segment.ass_event_ids?.[side]))
        .sort((left, right) => left.location.segment.t0 - right.location.segment.t0
          || left.location.segment.t1 - right.location.segment.t1 || left.index - right.index);
      for (const { location } of ordered) {
        const { segment } = location;
        const requestedStyle = laneStyle(location, side, edit) ?? defaultNames[side];
        const style = resolveStyleIn(sheet, requestedStyle, side);
        const eventText = (segment[side] ?? "").replace(/\r?\n/g, "\\N");
        lines.push(`Dialogue: 0,${assTs(segment.t0)},${assTs(segment.t1)},${style},${assNm(name)},0,0,0,,${eventText}`);
        sources.push({ segment, side });
      }
    }
  }

  return { ass: assHeadOf(sheet) + ASS_EVENTS_HEAD + lines.join("\n") + "\n", sources };
}

function buildFromImportedAss(edit: EditDocument, text: string): SharedSubtitleDocument {
  const file = parseAssFile(text);
  const styles = edit.styles ?? "";
  const rows = new Map<SubtitleSegment, EditSegment>();
  const imported = (segments: EditSegment[]) => segments.flatMap(segment => {
    const ass = normalizeSegAss(segment.ass);
    if (!ass || segment.pos) return [];
    const sourceRow = { ...segment, ass };
    rows.set(sourceRow, segment);
    delete segment.ass_event_ids;
    return [sourceRow];
  });
  const visible = <T extends { ja: { hidden: boolean }; zh: { hidden: boolean } }>(track: T): T =>
    ({ ...track, ja: { ...track.ja, hidden: false }, zh: { ...track.zh, hidden: false } });
  const lineBindings = new Map<number, EventBinding>();
  const ass = writeImportedAss(file, edit.ass_import!, {
    segs: imported(edit.subtitles),
    trackMeta: visible(edit.track_meta),
    tracks: edit.tracks.map(track => visible({ ...track, segs: imported(track.segs) })),
    effects: [],
  }, styles, composeSheet(styles), {}, (line, segment, side) => {
    const row = rows.get(segment);
    if (row) lineBindings.set(line, { segment: row, side });
  });
  const document = importAssDocument(ass, (line, event) => {
    const binding = lineBindings.get(line);
    if (!binding) return;
    if (binding.segment.style?.[binding.side] === "" && "style" in event.fields)
      event.fields.style = "";
    bindEvent(binding.segment, binding.side, event.id);
  });
  document.sourceFormat = file.sections.some(section => section.name === "v4 styles") ? "ssa" : "ass";
  const remaining = buildSharedAssInput(edit, true);
  for (const [index, event] of importAssDocument(remaining.ass).events.entries()) {
    const { segment, side } = remaining.sources[index];
    event.id = `event-${document.events.length}`;
    insertAssEventAtOrder(document, document.eventOrder.length, event);
    bindEvent(segment, side, event.id);
  }
  return document;
}

/** Assemble a transient ASS editor view; common EditDocument rows stay authoritative. */
export function buildAegSharedDocument(edit: EditDocument, sourceAss?: string): AegDocumentBuildResult {
  ensureAegSegmentIDs(edit);
  const empty = importAssDocument(assHeadOf(composeSheet(edit.styles ?? ""))
    + ASS_EVENTS_HEAD);
  if (edit.aeg_document) {
    if (!validAegDocument(edit.aeg_document)) throw new Error("Aeg 扩展格式或正文类型标记无效");
    return { document: applyStoredAegDocument(empty, edit.aeg_document, edit), initialImport: false };
  }
  if (edit.ass_document)
    return { document: mergeLegacyAssDocument(structuredClone(edit.ass_document), edit), initialImport: true };
  if (edit.ass_import && sourceAss !== undefined)
    return { document: buildFromImportedAss(edit, sourceAss), initialImport: true };

  const built = buildSharedAssInput(edit);
  const document = importAssDocument(built.ass);
  if (built.sources.length !== document.events.length)
    throw new Error("共享字幕行与临时 ASS Event 数量不一致");
  for (const [index, source] of built.sources.entries()) {
    const event = document.events[index];
    const { segment, side } = source;
    if (!event || event.kind !== "Dialogue" || !segment.id)
      throw new Error("无法为共享字幕行建立稳定的 ASS Event 关联");
    bindEvent(segment, side, event.id);
  }
  return { document, initialImport: true };
}

/** Update only rows already associated with these Events; never build a NNK projection. */
export function syncAegEventToSharedRow(
  event: SharedAssEvent,
  edit: SharedDocumentRows,
  options: { text?: boolean; time?: boolean; style?: boolean; preserveAssText?: boolean; styleContext?: SharedStyleContext } = {},
): boolean {
  const bindings = bindingsByEvent(segmentsOf(edit));
  const binding = bindings.get(event.id);
  if (!binding) return false;
  const location = locateSharedSegment(edit, binding.segment.id ?? "");
  if (!location) throw new Error("Aeg Event 的共享字幕行身份无效：" + event.id);
  if (options.text !== false) {
    const currentText = location.segment[binding.side] ?? "";
    if (normalizedHardBreakText(currentText) !== normalizedHardBreakText(event.text))
      location.segment[binding.side] = options.preserveAssText ? event.text : normalizedHardBreakText(event.text);
  }
  if (options.time !== false) {
    const start = parseAssTime(event.fields.start ?? "");
    const end = parseAssTime(event.fields.end ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < 0)
      throw new Error("Aeg Event 时间无效：" + event.id);
    location.segment.t0 = start;
    location.segment.t1 = end;
  }
  if (options.style !== false)
    setCommonStyle(location, binding.side, event.fields.style ?? "", edit,
      options.styleContext ?? sharedStyleContext(edit));
  return true;
}

export function syncAegEventsToSharedRows(document: SharedSubtitleDocument, edit: SharedDocumentRows): void {
  const eventsByID = new Map(document.events.map(event => [event.id, event]));
  const styleContext = sharedStyleContext(edit);
  for (const segment of segmentsOf(edit)) {
    const linked: SharedAssEvent[] = [];
    for (const side of ["ja", "zh"] as const) {
      const eventID = segment.ass_event_ids?.[side];
      if (!eventID) continue;
      const event = eventsByID.get(eventID);
      if (!event) continue;
      syncAegEventToSharedRow(event, edit, {
        time: false, preserveAssText: Boolean(document.sourceFormat), styleContext,
      });
      linked.push(event);
    }
    if (!linked.length) continue;
    const times = linked.map(event => ({
      start: parseAssTime(event.fields.start ?? ""),
      end: parseAssTime(event.fields.end ?? ""),
    }));
    if (times.some(time => !Number.isFinite(time.start) || !Number.isFinite(time.end)
      || time.start < 0 || time.end < 0))
      throw new Error("共享字幕行关联的 Aeg Event 时间无效：" + segment.id);
    if (times.some(time => Math.abs(time.start - times[0].start) > 0.011
      || Math.abs(time.end - times[0].end) > 0.011))
      throw new Error("共享字幕行关联的原译 Event 时间不一致：" + segment.id);
    if (assTs(segment.t0) !== assTs(times[0].start)) segment.t0 = times[0].start;
    if (assTs(segment.t1) !== assTs(times[0].end)) segment.t1 = times[0].end;
  }
}

/** Persist a newly inserted ordinary Dialogue directly as one common subtitle side. */
export function insertAegDialogueAsSharedRow(
  document: SharedSubtitleDocument,
  eventID: string,
  edit: SharedDocumentRows,
  sourceEventID?: string,
): void {
  const event = document.events.find(candidate => candidate.id === eventID);
  const bindings = bindingsByEvent(segmentsOf(edit));
  if (!event || event.kind !== "Dialogue" || event.fields.effect?.trim().toLowerCase() === "fx"
    || bindings.has(eventID)) return;

  const source = sourceEventID ? bindings.get(sourceEventID) : undefined;
  const sourceLocation = source ? locateSharedSegment(edit, source.segment.id ?? "") : null;
  const track = sourceLocation?.track ?? null;
  const side = source?.side ?? "zh";
  const destination = track?.segs ?? edit.subtitles;
  const start = parseAssTime(event.fields.start ?? "");
  const end = parseAssTime(event.fields.end ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < 0)
    throw new Error("新建的 Aeg Dialogue 时间无效：" + event.id);

  const segment: EditSegment = {
    t0: start, t1: end, ja: "", zh: "", [side]: event.text, ass_event_ids: { [side]: event.id },
  };
  const inheritedStyle = track?.[side].style ?? edit.track_meta[side].style ?? null;
  const style = event.fields.style?.trim() ?? "";
  if (style && style !== inheritedStyle) segment.style = { [side]: style };

  const orderByRow = destination.map((row, index) => {
    const indices = Object.values(row.ass_event_ids ?? {})
      .map(id => document.eventOrder.indexOf(id ?? ""))
      .filter(index => index >= 0);
    return { index, order: indices.length ? Math.min(...indices) : Number.POSITIVE_INFINITY };
  });
  const eventIndex = document.eventOrder.indexOf(eventID);
  const insertionIndex = orderByRow.find(item => Number.isFinite(item.order) && item.order > eventIndex)?.index
    ?? destination.length;
  destination.splice(insertionIndex, 0, segment);
  ensureAegSegmentIDs(edit);
}

/** Save ASS-only details; mapped body, time and Style remain on the common row. */
export function saveAegDocumentExtension(
  document: SharedSubtitleDocument,
  edit: SharedDocumentRows,
): AegStoredDocument {
  ensureAegSegmentIDs(edit);
  const currentEvents = new Map(document.events.map(event => [event.id, event]));
  if (currentEvents.size !== document.events.length || document.eventOrder.length !== document.events.length
    || new Set(document.eventOrder).size !== document.eventOrder.length
    || document.eventOrder.some(eventID => !currentEvents.has(eventID)))
    throw new Error("Aeg Event 顺序与 Event 集合不一致");
  for (const segment of segmentsOf(edit)) {
    for (const side of ["ja", "zh"] as const) {
      const eventID = segment.ass_event_ids?.[side];
      if (!eventID) continue;
      const event = currentEvents.get(eventID);
      if (event) continue;
      delete segment.ass_event_ids?.[side];
      segment[side] = "";
    }
    if (segment.ass_event_ids && !segment.ass_event_ids.ja && !segment.ass_event_ids.zh)
      delete segment.ass_event_ids;
  }
  syncAegEventsToSharedRows(document, { ...edit, styles: commonStylesForAegDocument(document) });
  const segments = segmentsOf(edit);
  const bindings = bindingsByEvent(segments);
  const events: AegStoredEvent[] = [];
  for (const eventID of document.eventOrder) {
    const event = currentEvents.get(eventID)!;
    const binding = bindings.get(event.id);
    const mapped = !!binding;
    events.push({
      id: event.id,
      kind: event.kind,
      format: [...event.format],
      prefix: event.prefix,
      ending: event.ending,
      fields: commonEventFields(event, mapped),
      ...(mapped && binding ? { segment_id: binding.segment.id!, side: binding.side } : {}),
      ...(!mapped ? { text: event.text } : {}),
    });
  }
  const previous = validAegDocument(edit.aeg_document) ? edit.aeg_document : null;
  const retainedPrevious: Record<string, unknown> = previous ? { ...previous } : {};
  delete retainedPrevious.event_order;
  delete retainedPrevious.style_ids;
  const styleCounts = new Map<string, number>();
  for (const style of document.styles) {
    const name = style.fields.name ?? "";
    styleCounts.set(name, (styleCounts.get(name) ?? 0) + 1);
  }
  const styleNodes: AegStoredNode[] = document.nodes.map(node => {
    if (node.kind !== "style") return { ...node };
    const styleIndex = document.styles.findIndex(candidate => candidate.id === node.styleId);
    if (styleIndex < 0) throw new Error("Aeg 节点引用了不存在的 Style：" + node.styleId);
    const style = document.styles[styleIndex];
    const name = style.fields.name ?? "";
    const occurrence = document.styles.slice(0, styleIndex)
      .filter(candidate => (candidate.fields.name ?? "") === name).length;
    return {
      kind: "style",
      name,
      ...(styleCounts.get(name)! > 1 ? { occurrence } : {}),
    };
  });
  return {
    ...retainedPrevious,
    schema: 1,
    body_format: "ass",
    source_format: document.sourceFormat,
    show_original: document.aeg_show_original,
    events,
    nodes: styleNodes,
    karaoke_templater_input_fingerprint: document.karaokeTemplaterInputFingerprint,
    karaoke_templater_video_size: document.karaokeTemplaterVideoSize,
  };
}

/** Prepare the first persisted Aeg document without writing a legacy ASS shadow. */
export function prepareAegDirectAssImport(
  source: SharedSubtitleDocument,
  sourceRows: readonly AxisRow[],
  includeAllDialogues = false,
): AegDirectAssImport {
  const eventsByID = new Map(source.events.map(event => [event.id, event]));
  const rows = (includeAllDialogues
    ? source.events.flatMap(event => {
      if (event.kind !== "Dialogue" || event.fields.effect?.trim().toLowerCase() === "fx") return [];
      const t0 = parseAssTime(event.fields.start ?? "");
      const t1 = parseAssTime(event.fields.end ?? "");
      if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0 || t0 < 0) return [];
      return [{
        t0, t1, ja: "", zh: event.text, spk: "", ass_event_ids: { zh: event.id },
        ...(event.fields.style !== undefined ? { style: { zh: event.fields.style } } : {}),
      } satisfies AxisRow];
    })
    : sourceRows.map(row => {
      const next: AxisRow = structuredClone(row);
      if (!Object.keys(next.ass_event_ids ?? {}).length && row.source_ass_event_id)
        next.ass_event_ids = { ja: row.source_ass_event_id };
      const styles: Partial<Record<"ja" | "zh", string>> = { ...row.style };
      for (const side of ["ja", "zh"] as const) {
        const eventID = next.ass_event_ids?.[side];
        if (!eventID) continue;
        const event = eventsByID.get(eventID);
        if (!event || event.kind !== "Dialogue")
          throw new Error(`Aeg 直导字幕行引用了不存在的 Dialogue Event：${eventID}`);
        next[side] = event.text;
        if (event.fields.style !== undefined) styles[side] = event.fields.style;
        else delete styles[side];
      }
      if (Object.keys(styles).length) next.style = styles;
      else delete next.style;
      return next;
    })).map(row => ({ ...row }));

  assignAegDirectImportTrackGroups(rows);

  const edit: SharedDocumentRows = {
    subtitles: rows as EditSegment[],
    tracks: [],
    track_meta: {
      name: "默认轨",
      ja: { hidden: false, style: null },
      zh: { hidden: false, style: null },
    },
    styles: commonStylesForAegDocument(source),
  };
  for (const segment of segmentsOf(edit)) {
    const sourceEventID = segment.ass_event_ids?.ja ?? segment.ass_event_ids?.zh;
    if (sourceEventID)
      segment.id = sharedSegmentIDForAssEvent(sourceEventID, source.sourceIdentity);
  }
  ensureAegSegmentIDs(edit, source.sourceIdentity);
  return {
    rows: rows.map(({ ass_event_ids: _eventIDs, ...row }) => row),
    styles: edit.styles ?? "",
    aegDocument: saveAegDocumentExtension(source, edit),
  };
}

export function serializeAegSharedSegment(segment: EditSegment): EditSegment {
  const { ass_event_ids: _assEventIDs, ...stored } = segment;
  return structuredClone(stored) as EditSegment;
}

export function serializeAegSharedTrack(track: EditTrack): EditTrack {
  return {
    ...track,
    segs: track.segs.map(serializeAegSharedSegment),
  };
}

export function commonStylesForAegDocument(document: SharedSubtitleDocument): string {
  return sharedAssStylesText(document);
}
