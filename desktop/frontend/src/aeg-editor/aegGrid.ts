import {
  importAssDocument, insertAssEventAtOrder, insertAssEventCopiesAtOrder, removeAssEvents,
  setAssEventKind, setAssEventOrder, updateAssEvent, isGeneratedAssEvent,
  writeLinkedTranslationText,
  type SharedAssEvent, type SharedSubtitleDocument,
} from "../subtitles/sharedDocument.ts";
import type { AegCommandID, AegCommandHandlerRegistration } from "./aegCommands.ts";
import { aegAssCharacterCount, DEFAULT_AEG_CHARACTER_COUNT_OPTIONS, type AegCharacterCountOptions } from "./aegEventFields.ts";

export type AegGridDocumentCommandID = Extract<AegCommandID,
  "subtitle/insert/before" | "subtitle/insert/after"
  | "subtitle/insert/before/videotime" | "subtitle/insert/after/videotime"
  | "grid/move/up" | "grid/move/down" | "grid/swap"
  | "time/snap/start_video" | "time/snap/end_video">;

export interface AegGridDocumentCommandResult {
  changed: boolean;
  insertedEventID?: string;
  changedEventIDs?: string[];
}

export interface AegGridDocumentCommandOptions {
  /** Current presented video frame's start, in seconds. */
  videoFrameTime?: number | null;
  /** Current frame's fixed START/END boundaries and physical media/slice limits, in integer milliseconds. */
  videoFrameBounds?: { startMs: number; endMs: number; physicalStartMs: number; physicalEndMs: number } | null;
  defaultDurationMs?: number;
}

export interface AegGridDocumentCommandHost {
  register: (id: AegGridDocumentCommandID, handler: AegCommandHandlerRegistration) => () => void;
  getVideoFrameTime: () => number | null;
  getVideoFrameBounds?: () => { startMs: number; endMs: number; physicalStartMs: number; physicalEndMs: number } | null;
  beforeCommit: () => void;
  afterCommit: (result: AegGridDocumentCommandResult) => void;
  defaultDurationMs?: number;
}

const aegGridDocumentCommands: readonly AegGridDocumentCommandID[] = [
  "subtitle/insert/before", "subtitle/insert/after",
  "subtitle/insert/before/videotime", "subtitle/insert/after/videotime",
  "grid/move/up", "grid/move/down", "grid/swap",
  "time/snap/start_video", "time/snap/end_video",
];
const defaultAegInsertDurationMs = 3000;

export interface AegGridState {
  activeEventID: string | null;
  selectedEventIDs: Set<string>;
  /** Aeg's per-document original visibility projection; NNK lane visibility is separate. */
  showOriginal: boolean;
  hiddenEventIDs: Set<string>;
  originalEventByTranslationID: Map<string, string>;
  /** Anchor updated by active-line changes and kept fixed while Shift extends a range. */
  selectionAnchorEventID: string | null;
  showGenerated: boolean;
  /** 对应 Aegisub 的 `Subtitle/Grid/Hide Overrides`：0 / 1 / 2。 */
  tagDisplayMode: AegGridTagDisplayMode;
  /** 对应 Aegisub 的 `Subtitle/Grid/Column`；Text 在此集合中始终可见。 */
  visibleColumns: Set<AegGridColumnKey>;
}

export type AegGridTagDisplayMode = "show" | "simplify" | "hide";
export type AegGridColumnKey = "number" | "layer" | "start" | "end" | "cps" | "style" | "actor" | "effect" | "marginLeft" | "marginRight" | "marginVert" | "text";

export interface AegGridColumn {
  key: AegGridColumnKey;
  header: string;
  description: string;
  canHide: boolean;
}

/** `grid_column.cpp::GetGridColumns()` 的固定顺序；Comment 是行状态，不是上游的列。 */
export const AEG_GRID_COLUMNS: readonly AegGridColumn[] = [
  { key: "number", header: "#", description: "行号", canHide: true },
  { key: "layer", header: "层", description: "层级", canHide: true },
  { key: "start", header: "开始时间", description: "开始时间", canHide: true },
  { key: "end", header: "结束时间", description: "结束时间", canHide: true },
  { key: "cps", header: "字/秒", description: "每秒字符数", canHide: true },
  { key: "style", header: "样式", description: "样式", canHide: true },
  { key: "actor", header: "说话人", description: "说话人", canHide: true },
  { key: "effect", header: "特效", description: "特效", canHide: true },
  { key: "marginLeft", header: "左边距", description: "左边距", canHide: true },
  { key: "marginRight", header: "右边距", description: "右边距", canHide: true },
  { key: "marginVert", header: "垂直边距", description: "垂直边距", canHide: true },
  { key: "text", header: "文本", description: "文本", canHide: false },
];

export interface AegGridRowState {
  active: boolean;
  selected: boolean;
  comment: boolean;
  inFrame: boolean;
  collision: boolean;
  background: "selected-comment" | "selected" | "comment" | "in-frame" | "default";
  foreground: "collision" | "selection" | "standard";
  cps: number | null;
  cpsWarning: boolean;
  cpsError: boolean;
  cpsTone: "error" | "warning" | "normal";
}

export const AEG_GRID_ROW_HEIGHT = 28;

export interface AegGridViewportWindow<T> {
  start: number;
  end: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
  scrollEndPaddingHeight: number;
  rows: readonly T[];
}

/** Returns the rows needed to paint a scroll viewport plus a small pre-rendered buffer. */
export function aegGridViewportWindow<T>(
  rows: readonly T[],
  scrollTop: number,
  viewportHeight: number,
  rowHeight = AEG_GRID_ROW_HEIGHT,
  overscan = 8,
): AegGridViewportWindow<T> {
  const height = rowHeight > 0 ? rowHeight : AEG_GRID_ROW_HEIGHT;
  const top = Math.max(0, scrollTop);
  const buffer = Math.max(0, Math.floor(overscan));
  const start = Math.max(0, Math.floor(top / height) - buffer);
  const end = Math.min(rows.length, Math.max(start,
    Math.ceil((top + Math.max(0, viewportHeight)) / height) + buffer));
  return {
    start, end, topSpacerHeight: start * height,
    bottomSpacerHeight: (rows.length - end) * height,
    // The sticky header already adds one row to the table's scroll height.
    // Add only enough tail space for the header and final row to fill the viewport.
    scrollEndPaddingHeight: rows.length ? Math.max(0, Math.max(0, viewportHeight) - 2 * height) : 0,
    rows: rows.slice(start, end),
  };
}

/** Mirrors BaseGrid::MakeRowVisible's one-row top and three-row bottom margins. */
export function aegGridActiveScrollTop(
  activeIndex: number,
  rowCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = AEG_GRID_ROW_HEIGHT,
): number {
  if (activeIndex < 0 || rowCount <= 0 || viewportHeight <= 0) return Math.max(0, scrollTop);
  const height = rowHeight > 0 ? rowHeight : AEG_GRID_ROW_HEIGHT;
  const visibleRows = Math.max(1, Math.floor(viewportHeight / height));
  // BaseGrid::ScrollTo clamps at GetRows() - 1, leaving empty grid space after the final row.
  const maxTop = Math.max(0, rowCount - 1);
  const currentTop = Math.min(maxTop, Math.max(0, Math.floor(Math.max(0, scrollTop) / height)));
  let targetTop = currentTop;

  if (activeIndex < currentTop + 1) targetTop = activeIndex - 1;
  else if (activeIndex > currentTop + visibleRows - 3) targetTop = activeIndex - visibleRows + 3;

  return Math.min(maxTop, Math.max(0, targetTop)) * height;
}

const stateByDocument = new WeakMap<SharedSubtitleDocument, AegGridState>();
const AEG_GRID_COLUMNS_KEY = "nonoka.aeg.grid.columns.v1";
const AEG_GRID_TAG_DISPLAY_KEY = "nonoka.aeg.grid.tags.v1";

export interface AegGridClipboardEvent {
  kind: SharedAssEvent["kind"];
  format: string[];
  fields: Record<string, string>;
  text: string;
  prefix: string;
  rawValues: string[];
  ending: string;
}

interface ClipboardPayload { version: 1; events: AegGridClipboardEvent[]; }

export interface AegGridClipboard {
  text: string;
  richText: string;
  events: AegGridClipboardEvent[];
  /** Selection identity is captured alongside the rows so async Cut never follows a later selection. */
  selectedEventIDs: string[];
}

export function hasAegGridClipboardText(
  items: readonly { types: readonly string[] }[],
  textByItem: readonly (string | undefined)[],
): boolean {
  return items.some((item, index) => item.types.some(type => type.split(";", 1)[0].trim().toLowerCase() === "text/plain")
    && typeof textByItem[index] === "string" && !!textByItem[index]!.trim());
}

export type AegPasteOverFieldKey = "comment" | "layer" | "start" | "end" | "style" | "name"
  | "marginl" | "marginr" | "marginv" | "effect" | "text";

export const AEG_PASTE_OVER_FIELDS: readonly { key: AegPasteOverFieldKey; label: string }[] = [
  { key: "comment", label: "注释" }, { key: "layer", label: "层级" },
  { key: "start", label: "开始时间" }, { key: "end", label: "结束时间" },
  { key: "style", label: "样式" }, { key: "name", label: "说话人" },
  { key: "marginl", label: "左边距" }, { key: "marginr", label: "右边距" },
  { key: "marginv", label: "垂直边距" }, { key: "effect", label: "特效" },
  { key: "text", label: "文本" },
];

const AEG_EVENT_CLIPBOARD_FORMAT = [
  "layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text",
] as const;
const AEG_PASTE_OVER_OPTIONS_KEY = "nonoka.aeg.paste-over-fields.v1";
export const AEG_GRID_CLIPBOARD_MIME = "application/x-nonoka-aeg-events+json";
let lastAegGridClipboard: AegGridClipboard | null = null;

const orderedEvents = (document: SharedSubtitleDocument): SharedAssEvent[] => {
  const byID = new Map(document.events.map(event => [event.id, event]));
  return document.eventOrder.map(id => byID.get(id)).filter((event): event is SharedAssEvent => !!event);
};

export const isGeneratedAegEvent = isGeneratedAssEvent;

function allAegGridColumnKeys(): AegGridColumnKey[] {
  return AEG_GRID_COLUMNS.map(column => column.key);
}

function loadAegGridColumnKeys(): Set<AegGridColumnKey> {
  try {
    const stored = JSON.parse(localStorage.getItem(AEG_GRID_COLUMNS_KEY) || "null");
    if (Array.isArray(stored)) {
      const known = new Set(allAegGridColumnKeys());
      const visible = new Set(stored.filter((key): key is AegGridColumnKey => typeof key === "string" && known.has(key as AegGridColumnKey)));
      visible.add("text");
      return visible;
    }
  } catch { /* 本机偏好不可用时保留 Aeg 的全列默认值。 */ }
  return new Set(allAegGridColumnKeys());
}

function loadAegGridTagDisplayMode(): AegGridTagDisplayMode {
  try {
    const value = localStorage.getItem(AEG_GRID_TAG_DISPLAY_KEY);
    if (value === "show" || value === "simplify" || value === "hide") return value;
  } catch { /* 无存储环境使用 Aeg 3.4.2 默认的简化标签模式。 */ }
  return "simplify";
}

function persistAegGridColumns(state: AegGridState): void {
  try { localStorage.setItem(AEG_GRID_COLUMNS_KEY, JSON.stringify([...state.visibleColumns])); } catch { /* 忽略隐私模式或配额失败。 */ }
}

function persistAegGridTagDisplayMode(state: AegGridState): void {
  try { localStorage.setItem(AEG_GRID_TAG_DISPLAY_KEY, state.tagDisplayMode); } catch { /* 保留当前会话状态即可。 */ }
}

export type AegGridRowProjection = Pick<AegGridState, "showGenerated"> & {
  hiddenEventIDs?: ReadonlySet<string>;
};

export function visibleAegGridRows(
  document: SharedSubtitleDocument,
  state: AegGridRowProjection = { showGenerated: false },
): SharedAssEvent[] {
  return orderedEvents(document).filter(event => {
    if (!state.showGenerated && isGeneratedAegEvent(event)) return false;
    if (state.hiddenEventIDs?.has(event.id)) return false;
    return true;
  });
}

/** Apply Aeg's visible source subset and keep selection/active identity on visible rows. */
export function syncAegGridOriginalVisibility(
  document: SharedSubtitleDocument,
  state: AegGridState,
  projection: {
    showOriginal: boolean;
    hiddenOriginalEventIDs: ReadonlySet<string>;
    translationEventByOriginalID: ReadonlyMap<string, string>;
  },
): boolean {
  const previousHidden = state.hiddenEventIDs;
  const hiddenChanged = previousHidden.size !== projection.hiddenOriginalEventIDs.size
    || [...previousHidden].some(eventID => !projection.hiddenOriginalEventIDs.has(eventID));
  let changed = state.showOriginal !== projection.showOriginal || hiddenChanged;
  state.showOriginal = projection.showOriginal;
  if (hiddenChanged) state.hiddenEventIDs = new Set(projection.hiddenOriginalEventIDs);

  const previousActive = state.activeEventID;
  const previousOriginalEventByTranslationID = state.originalEventByTranslationID;
  const previouslySelected = state.selectedEventIDs;
  const rows = visibleAegGridRows(document, state);
  const visibleIDs = new Set(rows.map(event => event.id));
  const selected = new Set([...previouslySelected].filter(eventID => visibleIDs.has(eventID)));
  const activeWasSelected = !!previousActive && previouslySelected.has(previousActive);
  if (previousActive && state.hiddenEventIDs.has(previousActive)) {
    const pairedTranslation = projection.translationEventByOriginalID.get(previousActive);
    state.activeEventID = pairedTranslation && visibleIDs.has(pairedTranslation)
      ? pairedTranslation : [...selected][0] ?? rows[0]?.id ?? null;
    if (activeWasSelected && state.activeEventID && visibleIDs.has(state.activeEventID)) selected.add(state.activeEventID);
    changed ||= state.activeEventID !== previousActive;
  } else if (!previousActive || !visibleIDs.has(previousActive)) {
    const restoredOriginal = previousActive
      ? previousOriginalEventByTranslationID.get(previousActive) : undefined;
    state.activeEventID = restoredOriginal && visibleIDs.has(restoredOriginal)
      ? restoredOriginal : [...selected][0] ?? rows[0]?.id ?? null;
    if (activeWasSelected && restoredOriginal && state.activeEventID === restoredOriginal) selected.add(restoredOriginal);
    changed ||= state.activeEventID !== previousActive;
  }
  state.originalEventByTranslationID = new Map(
    [...projection.translationEventByOriginalID].map(([originalID, translationID]) => [translationID, originalID]),
  );
  if (selected.size !== previouslySelected.size || [...previouslySelected].some(eventID => !selected.has(eventID))) {
    state.selectedEventIDs = selected;
    changed = true;
  }
  if (!state.selectionAnchorEventID || state.hiddenEventIDs.has(state.selectionAnchorEventID)
    || !visibleAegGridRows(document, state).some(event => event.id === state.selectionAnchorEventID)) {
    if (state.selectionAnchorEventID !== state.activeEventID) changed = true;
    state.selectionAnchorEventID = state.activeEventID;
  }
  return changed;
}

/** Insert commands use the active Event, even when a different selection is also selected. */
export function canRunAegGridDocumentCommand(
  commandID: AegGridDocumentCommandID,
  document: SharedSubtitleDocument,
  state: AegGridState,
  options: AegGridDocumentCommandOptions = {},
): boolean {
  const eventIDs = new Set(visibleAegGridRows(document, state).map(event => event.id));
  const selectedCount = state.selectedEventIDs.size;
  const selectedRowsExist = [...state.selectedEventIDs].every(id => eventIDs.has(id));
  if (!selectedRowsExist) return false;
  if (commandID === "grid/move/up" || commandID === "grid/move/down") return selectedCount > 0;
  if (commandID === "grid/swap") return selectedCount === 2;
  if (commandID === "time/snap/start_video" || commandID === "time/snap/end_video")
    return !!options.videoFrameBounds && Number.isFinite(options.videoFrameBounds.startMs)
      && Number.isFinite(options.videoFrameBounds.endMs)
      && Number.isFinite(options.videoFrameBounds.physicalStartMs)
      && Number.isFinite(options.videoFrameBounds.physicalEndMs)
      && options.videoFrameBounds.startMs <= options.videoFrameBounds.endMs;
  if (!selectedCount || !state.activeEventID || !eventIDs.has(state.activeEventID)) return false;
  if (commandID === "subtitle/insert/before/videotime" || commandID === "subtitle/insert/after/videotime")
    return Number.isFinite(options.videoFrameTime);
  return true;
}

function assGridTimeMilliseconds(value: string | undefined): number | null {
  const match = /^(-?)(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(value?.trim() ?? "");
  if (!match) return null;
  const [, sign, hours, minutes, seconds, fraction = ""] = match;
  const milliseconds = ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000
    + Number(fraction.padEnd(3, "0"));
  return sign === "-" ? -milliseconds : milliseconds;
}

function formatAegGridTime(milliseconds: number): string {
  // agi::Time clamps values to [0, 10h - 6ms] before ASS centisecond formatting.
  const boundedMilliseconds = Math.max(0, Math.min(35_999_994, milliseconds));
  const centiseconds = Math.round(boundedMilliseconds / 10);
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor(centiseconds % 360000 / 6000);
  const seconds = Math.floor(centiseconds % 6000 / 100);
  const fraction = String(centiseconds % 100).padStart(2, "0");
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${fraction}`;
}

/** Preserve Aeg's nearest-centisecond conversion, clipping only against the physical media/slice range. */
function formatAegGridTimeWithinPhysicalBounds(
  milliseconds: number,
  bounds: { physicalStartMs: number; physicalEndMs: number },
): string | null {
  const minimum = Math.ceil(bounds.physicalStartMs / 10) * 10;
  const maximum = Math.min(35_999_990, Math.floor(bounds.physicalEndMs / 10) * 10);
  if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum > maximum) return null;
  const rounded = Math.round(milliseconds / 10) * 10;
  return formatAegGridTime(Math.max(minimum, Math.min(maximum, rounded)));
}

function makeBlankAegGridEvent(
  active: SharedAssEvent,
  startMs: number,
  endMs: number,
  ending: string,
  id: string,
): SharedAssEvent {
  const fields: Record<string, string> = {
    layer: "0", start: formatAegGridTime(startMs), end: formatAegGridTime(endMs),
    style: active.fields.style ?? "Default", name: "", marginl: "0", marginr: "0", marginv: "0", effect: "",
  };
  for (const name of active.format) fields[name.trim().toLowerCase()] ??= "";
  const rawValues = active.format.map(name => name.trim().toLowerCase() === "text"
    ? "" : fields[name.trim().toLowerCase()] ?? "");
  return {
    id, kind: "Dialogue", format: [...active.format], fields, text: "", prefix: "Dialogue: ",
    rawValues, originalLine: "", ending,
  };
}

function nextAegEventID(document: SharedSubtitleDocument): string {
  const known = new Set(document.events.map(event => event.id));
  let suffix = document.events.length;
  while (known.has(`event-${suffix}`)) suffix++;
  return `event-${suffix}`;
}

function planAegGridMove(
  commandID: "grid/move/up" | "grid/move/down" | "grid/swap",
  document: SharedSubtitleDocument,
  state: AegGridState,
): string[] | null {
  const nextOrder = [...document.eventOrder];
  const selected = state.selectedEventIDs;
  if (commandID === "grid/swap") {
    const indexes = nextOrder.flatMap((id, index) => selected.has(id) ? [index] : []);
    if (indexes.length !== 2) return null;
    [nextOrder[indexes[0]], nextOrder[indexes[1]]] = [nextOrder[indexes[1]], nextOrder[indexes[0]]];
  } else if (commandID === "grid/move/up") {
    for (let index = 0; index < nextOrder.length; index++) {
      if (selected.has(nextOrder[index]) && index > 0 && !selected.has(nextOrder[index - 1]))
        [nextOrder[index - 1], nextOrder[index]] = [nextOrder[index], nextOrder[index - 1]];
    }
  } else {
    for (let index = nextOrder.length - 1; index >= 0; index--) {
      if (selected.has(nextOrder[index]) && index < nextOrder.length - 1 && !selected.has(nextOrder[index + 1]))
        [nextOrder[index], nextOrder[index + 1]] = [nextOrder[index + 1], nextOrder[index]];
    }
  }
  return nextOrder.some((id, index) => id !== document.eventOrder[index]) ? nextOrder : null;
}

function planAegGridInsert(
  commandID: AegGridDocumentCommandID,
  document: SharedSubtitleDocument,
  state: AegGridState,
  options: AegGridDocumentCommandOptions,
): { event: SharedAssEvent; orderIndex: number } | null {
  const active = document.events.find(event => event.id === state.activeEventID);
  if (!active) return null;
  const activeIndex = document.eventOrder.indexOf(active.id);
  if (activeIndex < 0) return null;
  const after = commandID === "subtitle/insert/after" || commandID === "subtitle/insert/after/videotime";
  const videoTime = commandID === "subtitle/insert/before/videotime" || commandID === "subtitle/insert/after/videotime";
  const durationMs = Math.max(0, Math.round(options.defaultDurationMs ?? defaultAegInsertDurationMs));
  let startMs: number;
  let endMs: number;

  if (videoTime) {
    startMs = Math.round((options.videoFrameTime as number) * 1000);
    endMs = startMs + durationMs;
  } else if (after) {
    const activeEnd = assGridTimeMilliseconds(active.fields.end);
    if (activeEnd === null) return null;
    startMs = activeEnd;
    endMs = startMs + durationMs;
    for (const event of orderedEvents(document)) {
      const start = assGridTimeMilliseconds(event.fields.start);
      if (start !== null && start >= startMs) endMs = Math.min(endMs, start);
    }
  } else {
    const activeStart = assGridTimeMilliseconds(active.fields.start);
    if (activeStart === null) return null;
    endMs = activeStart;
    startMs = endMs - durationMs;
    for (const event of orderedEvents(document)) {
      const end = assGridTimeMilliseconds(event.fields.end);
      if (end !== null && end <= endMs) startMs = Math.max(startMs, end);
    }
  }

  const orderIndex = activeIndex + (after ? 1 : 0);
  return {
    event: makeBlankAegGridEvent(active, startMs, endMs, active.ending, nextAegEventID(document)),
    orderIndex,
  };
}

function planAegVideoFrameSnap(
  commandID: "time/snap/start_video" | "time/snap/end_video",
  document: SharedSubtitleDocument,
  state: AegGridState,
  bounds: { startMs: number; endMs: number; physicalStartMs: number; physicalEndMs: number },
): { eventID: string; fields: Record<string, string> }[] | null {
  const selected = visibleAegGridRows(document, state).filter(event => state.selectedEventIDs.has(event.id));
  if (!selected.length) return [];

  const startVideo = commandID === "time/snap/start_video";
  const patches: { eventID: string; fields: Record<string, string> }[] = [];
  for (const event of selected) {
    const oldStart = assGridTimeMilliseconds(event.fields.start);
    const oldEnd = assGridTimeMilliseconds(event.fields.end);
    if (oldStart === null || oldEnd === null || oldStart > oldEnd) return null;

    const fields: Record<string, string> = {};
    const setStart = startVideo || oldStart > bounds.startMs;
    const setEnd = !startVideo || oldEnd < bounds.endMs;
    const formattedStart = setStart
      ? formatAegGridTimeWithinPhysicalBounds(bounds.startMs, bounds) : event.fields.start;
    const formattedEnd = setEnd
      ? formatAegGridTimeWithinPhysicalBounds(bounds.endMs, bounds) : event.fields.end;
    if (formattedStart === null || formattedEnd === null) return null;
    const start = assGridTimeMilliseconds(formattedStart);
    const end = assGridTimeMilliseconds(formattedEnd);
    if (start === null || end === null || start > end) return null;
    if (setStart && formattedStart !== event.fields.start) fields.start = formattedStart;
    if (setEnd && formattedEnd !== event.fields.end) fields.end = formattedEnd;
    if (Object.keys(fields).length) patches.push({ eventID: event.id, fields });
  }
  return patches;
}

/** Run one public Aeg document command; the supplied callback marks its single undo boundary. */
export function runAegGridDocumentCommand(
  commandID: AegGridDocumentCommandID,
  document: SharedSubtitleDocument,
  state: AegGridState,
  options: AegGridDocumentCommandOptions = {},
  beforeCommit: () => void = () => {},
): AegGridDocumentCommandResult {
  if (!canRunAegGridDocumentCommand(commandID, document, state, options)) return { changed: false };
  if (commandID === "grid/move/up" || commandID === "grid/move/down" || commandID === "grid/swap") {
    const nextOrder = planAegGridMove(commandID, document, state);
    if (!nextOrder) return { changed: false };
    beforeCommit();
    setAssEventOrder(document, nextOrder);
    return { changed: true };
  }
  if (commandID === "time/snap/start_video" || commandID === "time/snap/end_video") {
    const bounds = options.videoFrameBounds;
    if (!bounds) return { changed: false };
    const patches = planAegVideoFrameSnap(commandID, document, state, bounds);
    if (!patches?.length) return { changed: false };
    beforeCommit();
    for (const patch of patches) updateAssEvent(document, patch.eventID, { fields: patch.fields });
    return { changed: true, changedEventIDs: patches.map(patch => patch.eventID) };
  }
  const insertion = planAegGridInsert(commandID, document, state, options);
  if (!insertion) return { changed: false };

  beforeCommit();
  insertAssEventAtOrder(document, insertion.orderIndex, insertion.event);
  state.activeEventID = insertion.event.id;
  state.selectionAnchorEventID = insertion.event.id;
  state.selectedEventIDs = new Set([insertion.event.id]);
  return { changed: true, insertedEventID: insertion.event.id };
}

/** Register the fixed-version insert and reorder commands in Aeg's shared menu/hotkey registry. */
export function registerAegGridDocumentCommands(
  document: SharedSubtitleDocument,
  state: AegGridState,
  host: AegGridDocumentCommandHost,
): (() => void)[] {
  return aegGridDocumentCommands.map(commandID => host.register(commandID, {
    execute: () => {
      const videoSnap = commandID === "time/snap/start_video" || commandID === "time/snap/end_video";
      const videoTimeInsert = commandID === "subtitle/insert/before/videotime" || commandID === "subtitle/insert/after/videotime";
      const result = runAegGridDocumentCommand(commandID, document, state, {
        ...(videoSnap ? { videoFrameBounds: host.getVideoFrameBounds?.() ?? null } : {}),
        ...(videoTimeInsert ? { videoFrameTime: host.getVideoFrameTime() } : {}),
        defaultDurationMs: host.defaultDurationMs,
      }, host.beforeCommit);
      if (result.changed) host.afterCommit(result);
    },
    enabled: () => {
      const videoSnap = commandID === "time/snap/start_video" || commandID === "time/snap/end_video";
      const videoTimeInsert = commandID === "subtitle/insert/before/videotime" || commandID === "subtitle/insert/after/videotime";
      return canRunAegGridDocumentCommand(commandID, document, state, {
        ...(videoSnap ? { videoFrameBounds: host.getVideoFrameBounds?.() ?? null } : {}),
        ...(videoTimeInsert ? { videoFrameTime: host.getVideoFrameTime() } : {}),
        defaultDurationMs: host.defaultDurationMs,
      });
    },
  }));
}

export interface AegGridSelectAllCommandHost {
  register: (id: "subtitle/select/all", handler: AegCommandHandlerRegistration) => () => void;
  afterSelectionChange: () => void;
}

/** Register CMD135: its upstream Command has no Validate predicate and selects every ASS Event. */
export function registerAegGridSelectAllCommand(
  document: SharedSubtitleDocument,
  state: AegGridState,
  host: AegGridSelectAllCommandHost,
): () => void {
  return host.register("subtitle/select/all", {
    execute: () => {
      state.selectedEventIDs = new Set(visibleAegGridRows(document, state).map(event => event.id));
      host.afterSelectionChange();
    },
  });
}

export function createAegGridState(document: SharedSubtitleDocument): AegGridState {
  const activeEventID = visibleAegGridRows(document, { showGenerated: false })[0]?.id ?? null;
  return {
    activeEventID, selectionAnchorEventID: activeEventID,
    selectedEventIDs: new Set(), showOriginal: document.aeg_show_original !== false,
    hiddenEventIDs: new Set(), originalEventByTranslationID: new Map(), showGenerated: false,
    tagDisplayMode: loadAegGridTagDisplayMode(), visibleColumns: loadAegGridColumnKeys(),
  };
}

export function visibleAegGridColumns(state: Pick<AegGridState, "visibleColumns">): readonly AegGridColumn[] {
  return AEG_GRID_COLUMNS.filter(column => column.key === "text" || state.visibleColumns.has(column.key));
}

/** Mirrors GridColumn::UpdateWidth; one CSS pixel protects text edges from fractional table layout. */
export function aegGridColumnWidths(
  events: readonly SharedAssEvent[],
  columns: readonly AegGridColumn[],
  measureText: (value: string, column: AegGridColumnKey, part: "content" | "header") => number,
): Record<AegGridColumnKey, number> {
  const widths = Object.fromEntries(AEG_GRID_COLUMNS.map(column => [column.key, 0])) as Record<AegGridColumnKey, number>;

  for (const column of columns) {
    let contentWidth = 0;
    switch (column.key) {
      case "number":
        contentWidth = measureText(String(Math.max(1, events.length)), column.key, "content");
        break;
      case "layer": {
        let maxLayer = 0;
        for (const event of events) maxLayer = Math.max(maxLayer, aegGridIntegerValue(event.fields.layer));
        if (maxLayer > 0) contentWidth = measureText(String(maxLayer), column.key, "content");
        break;
      }
      case "start":
      case "end":
        contentWidth = measureText("0:00:00.00", column.key, "content");
        break;
      case "cps":
        contentWidth = measureText("999", column.key, "content");
        break;
      case "style":
      case "actor":
      case "effect": {
        const field = column.key === "style" ? "style" : column.key === "actor" ? "name" : "effect";
        for (const event of events) {
          const value = event.fields[field] ?? "";
          if (value) contentWidth = Math.max(contentWidth, measureText(value, column.key, "content"));
        }
        break;
      }
      case "marginLeft":
      case "marginRight":
      case "marginVert": {
        const field = column.key === "marginLeft" ? "marginl" : column.key === "marginRight" ? "marginr" : "marginv";
        let maxMargin = 0;
        for (const event of events) maxMargin = Math.max(maxMargin, aegGridIntegerValue(event.fields[field]));
        if (maxMargin > 0) contentWidth = measureText(String(maxMargin), column.key, "content");
        break;
      }
      case "text":
        contentWidth = 5000;
        break;
    }

    if (contentWidth) widths[column.key] = Math.ceil(10 + Math.max(contentWidth, measureText(column.header, column.key, "header"))) + 1;
  }
  return widths;
}

export function setAegGridColumnVisible(state: AegGridState, key: AegGridColumnKey, visible: boolean): void {
  if (key === "text") return;
  const columns = new Set(state.visibleColumns);
  if (visible) columns.add(key); else columns.delete(key);
  columns.add("text");
  state.visibleColumns = columns;
  persistAegGridColumns(state);
}

export function setAegGridTagDisplayMode(state: AegGridState, mode: AegGridTagDisplayMode): void {
  state.tagDisplayMode = mode;
  persistAegGridTagDisplayMode(state);
}

/** Aegisub 的 GridColumnText：0=完整、1=以默认 ☀ 替代覆写块、2=去除覆写块。 */
export function aegGridText(text: string, mode: AegGridTagDisplayMode): string {
  let displayed = text;
  if (mode !== "show") {
    displayed = "";
    let start = 0;
    let pos = -1;
    while ((pos = text.indexOf("{", start)) >= 0) {
      displayed += text.slice(start, pos);
      if (mode === "simplify") displayed += "☀";
      start = text.indexOf("}", pos);
      if (start < 0) {
        start = text.length + 1;
        break;
      }
      start++;
    }
    if (start <= text.length) displayed += text.slice(start);
  }
  return displayed.length > 512 ? displayed.slice(0, 512) + "..." : displayed;
}

export function cycleAegGridTagDisplayMode(state: AegGridState): AegGridTagDisplayMode {
  const next = state.tagDisplayMode === "show" ? "simplify" : state.tagDisplayMode === "simplify" ? "hide" : "show";
  setAegGridTagDisplayMode(state, next);
  return next;
}

function aegTimeMilliseconds(value: string | undefined): number | null {
  const match = /^(\d+):(\d{2}):(\d{2})\.(\d{2})$/.exec(value?.trim() ?? "");
  if (!match) return null;
  return ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4]) * 10;
}

function aegGridTimeValue(value: string | undefined): string {
  const milliseconds = aegTimeMilliseconds(value);
  if (milliseconds === null) return value ?? "";
  const centiseconds = Math.round(milliseconds / 10);
  const hours = Math.floor(centiseconds / 360_000);
  const minutes = Math.floor(centiseconds / 6_000) % 60;
  const seconds = Math.floor(centiseconds / 100) % 60;
  const fraction = centiseconds % 100;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(fraction).padStart(2, "0")}`;
}

function aegGridIntegerValue(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
}

/** 固定版 CPS 默认警示/错误阈值；完整可调 UI 由后续设置票负责。 */
const AEG_GRID_CPS_WARNING_THRESHOLD = 15;
const AEG_GRID_CPS_ERROR_THRESHOLD = 30;

/**
 * `GridColumnCPS::CPS` 按整条 Event 的字符总数计算；绘图正文仍参与统计。
 * 过滤与 Unicode 分段由固定版 `CharacterCount(..., IGNORE_BLOCKS)` 契约处理。
 */
export function aegGridCps(
  event: Pick<SharedAssEvent, "fields" | "text">,
  characterOptions: AegCharacterCountOptions = DEFAULT_AEG_CHARACTER_COUNT_OPTIONS,
): number | null {
  const start = aegTimeMilliseconds(event.fields.start);
  const end = aegTimeMilliseconds(event.fields.end);
  if (start === null || end === null) return null;
  const duration = end - start;
  if (duration <= 100 || new TextEncoder().encode(event.text).length > duration) return null;
  const characterCount = aegAssCharacterCount(event.text, characterOptions);
  return Math.floor(characterCount * 1000 / duration);
}

export function aegGridRowValues(
  event: SharedAssEvent,
  rowNumber: number,
  state: Pick<AegGridState, "tagDisplayMode">,
  characterOptions: AegCharacterCountOptions = DEFAULT_AEG_CHARACTER_COUNT_OPTIONS,
): Record<AegGridColumnKey, string> {
  const cps = aegGridCps(event, characterOptions);
  const margin = (field: "marginl" | "marginr" | "marginv") => {
    const value = aegGridIntegerValue(event.fields[field]);
    return value ? String(value) : "";
  };
  const layer = aegGridIntegerValue(event.fields.layer);
  return {
    number: String(rowNumber), layer: layer ? String(layer) : "",
    start: aegGridTimeValue(event.fields.start), end: aegGridTimeValue(event.fields.end), cps: cps === null || cps > 100 ? "" : String(cps),
    style: event.fields.style ?? "", actor: event.fields.name ?? "", effect: event.fields.effect ?? "",
    marginLeft: margin("marginl"), marginRight: margin("marginr"), marginVert: margin("marginv"),
    text: aegGridText(event.text, state.tagDisplayMode),
  };
}

/** `AssDialogue::CollidesWith` 与 `BaseGrid::IsDisplayed` 的时间语义，供 NNK 皮肤渲染行状态。 */
export function aegGridRowState(
  document: SharedSubtitleDocument,
  state: Pick<AegGridState, "activeEventID" | "selectedEventIDs">,
  event: SharedAssEvent,
  currentTime: number,
  activeOverride?: SharedAssEvent | null,
  characterOptions: AegCharacterCountOptions = DEFAULT_AEG_CHARACTER_COUNT_OPTIONS,
): AegGridRowState {
  const active = state.activeEventID === null ? null : activeOverride === undefined
    ? document.events.find(candidate => candidate.id === state.activeEventID) ?? null
    : activeOverride?.id === state.activeEventID ? activeOverride : null;
  const start = aegTimeMilliseconds(event.fields.start);
  const end = aegTimeMilliseconds(event.fields.end);
  const activeStart = active ? aegTimeMilliseconds(active.fields.start) : null;
  const activeEnd = active ? aegTimeMilliseconds(active.fields.end) : null;
  const collision = !!active && active.id !== event.id && start !== null && end !== null && activeStart !== null && activeEnd !== null
    && (start < activeStart ? activeStart < end : start < activeEnd);
  const cps = aegGridCps(event, characterOptions);
  const currentMilliseconds = currentTime * 1000;
  const inFrame = start !== null && end !== null && start <= currentMilliseconds && currentMilliseconds <= end;
  const selected = state.selectedEventIDs.has(event.id);
  const comment = event.kind === "Comment";
  const activeRow = state.activeEventID === event.id;
  const cpsWarning = cps !== null && cps <= 100 && cps > AEG_GRID_CPS_WARNING_THRESHOLD;
  const cpsError = cps !== null && cps <= 100 && cps >= AEG_GRID_CPS_ERROR_THRESHOLD;
  return {
    active: activeRow, selected, comment, inFrame, collision,
    background: selected ? (comment ? "selected-comment" : "selected") : comment ? "comment" : inFrame ? "in-frame" : "default",
    foreground: collision ? "collision" : selected ? "selection" : "standard",
    cps, cpsWarning, cpsError, cpsTone: cpsError ? "error" : cpsWarning ? "warning" : "normal",
  };
}

/** 同一已加载 ASS 文档对象会复用 Aeg 表格状态；新会话读入的新对象使用独立状态。 */
export function aegGridStateFor(document: SharedSubtitleDocument): AegGridState {
  let state = stateByDocument.get(document);
  if (!state) {
    state = createAegGridState(document);
    stateByDocument.set(document, state);
  }
  return state;
}

/** Undo/redo can replace the document object; retain its current grid state for the restored document. */
export function retainAegGridStateForDocument(document: SharedSubtitleDocument, state: AegGridState): void {
  stateByDocument.set(document, state);
}

/**
 * Aeg 根重新挂载时，由共享会话提供仍被选中的 Event ID。只恢复当前可见的行；
 * 若旧活动行仍在选择中则优先保留，避免同一双语段的另一输出 Event 抢走焦点。
 */
export function restoreAegGridSelection(
  document: SharedSubtitleDocument,
  state: AegGridState,
  selectedEventIDs: readonly string[],
  preferredActiveEventID: string | null,
): void {
  const rows = visibleAegGridRows(document, state);
  const visibleIDs = new Set(rows.map(event => event.id));
  const selected = new Set(selectedEventIDs.filter(eventID => visibleIDs.has(eventID)));
  state.selectedEventIDs = selected;
  if (preferredActiveEventID && visibleIDs.has(preferredActiveEventID)) {
    state.activeEventID = preferredActiveEventID;
  } else if (!state.activeEventID || !visibleIDs.has(state.activeEventID)) {
    state.activeEventID = [...selected][0] ?? rows[0]?.id ?? null;
  }
  if (!state.selectionAnchorEventID || !visibleIDs.has(state.selectionAnchorEventID))
    state.selectionAnchorEventID = state.activeEventID;
}

export function selectAegGridRow(
  document: SharedSubtitleDocument,
  state: AegGridState,
  eventID: string,
  options: { toggle?: boolean; range?: boolean; activeOnly?: boolean; forceAnchor?: boolean } = {},
): void {
  const rows = visibleAegGridRows(document, state);
  const index = rows.findIndex(event => event.id === eventID);
  if (index < 0) return;
  const visibleIDs = new Set(rows.map(event => event.id));
  state.selectedEventIDs = new Set([...state.selectedEventIDs].filter(selectedID => visibleIDs.has(selectedID)));
  if (options.activeOnly) {
    const activeChanged = state.activeEventID !== eventID;
    state.activeEventID = eventID;
    if (activeChanged || options.forceAnchor) state.selectionAnchorEventID = eventID;
    return;
  }
  if (options.range) {
    const anchorID = state.selectionAnchorEventID ?? state.activeEventID ?? eventID;
    const anchorIndex = rows.findIndex(event => event.id === anchorID);
    const [start, end] = [Math.min(anchorIndex < 0 ? index : anchorIndex, index), Math.max(anchorIndex < 0 ? index : anchorIndex, index)];
    const selected = options.toggle ? new Set(state.selectedEventIDs) : new Set<string>();
    for (const row of rows.slice(start, end + 1)) selected.add(row.id);
    state.selectedEventIDs = selected;
  } else if (options.toggle) {
    const wasSelected = state.selectedEventIDs.has(eventID);
    if (wasSelected && state.selectedEventIDs.size === 1) {
      const activeChanged = state.activeEventID !== eventID;
      state.activeEventID = eventID;
      if (activeChanged || options.forceAnchor) state.selectionAnchorEventID = eventID;
      return;
    }
    const selected = new Set(state.selectedEventIDs);
    if (wasSelected) selected.delete(eventID); else selected.add(eventID);
    state.selectedEventIDs = selected;
  } else {
    state.selectedEventIDs = new Set([eventID]);
  }
  const activeChanged = state.activeEventID !== eventID;
  state.activeEventID = eventID;
  if (!options.range && (activeChanged || options.forceAnchor)) state.selectionAnchorEventID = eventID;
}

export interface AegGridPointerModifiers {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

/** Apply the fixed grid's ordinary, Ctrl, Shift, Ctrl+Shift, or Alt row click. */
export function selectAegGridRowFromPointer(
  document: SharedSubtitleDocument,
  state: AegGridState,
  eventID: string,
  modifiers: AegGridPointerModifiers,
): void {
  const command = !!(modifiers.ctrlKey || modifiers.metaKey);
  if (modifiers.altKey && !modifiers.shiftKey && !command) {
    selectAegGridRow(document, state, eventID, { activeOnly: true, forceAnchor: true });
  } else if (modifiers.shiftKey && !modifiers.altKey) {
    selectAegGridRow(document, state, eventID, { range: true, toggle: command });
  } else if (command && !modifiers.shiftKey && !modifiers.altKey) {
    selectAegGridRow(document, state, eventID, { toggle: true, forceAnchor: true });
  } else {
    selectAegGridRow(document, state, eventID, { forceAnchor: true });
  }
}

export interface AegGridDoubleClickActions {
  beforeActivate(): void;
  syncSelection(state: AegGridState): void;
  scrollAudioToActiveLine(event: SharedAssEvent): void;
  seekVideoToEventStart(event: SharedAssEvent): void;
  repaint(): void;
}

/** Apply BaseGrid's unmodified double-click: make one Event active, then follow it in audio and video. */
export function handleAegGridRowDoubleClick(
  document: SharedSubtitleDocument,
  state: AegGridState,
  eventID: string,
  modifiers: AegGridPointerModifiers,
  actions: AegGridDoubleClickActions,
): boolean {
  if (modifiers.ctrlKey || modifiers.metaKey || modifiers.shiftKey || modifiers.altKey) return false;
  const event = visibleAegGridRows(document, state).find(row => row.id === eventID);
  if (!event) return false;

  actions.beforeActivate();
  selectAegGridRow(document, state, eventID, { forceAnchor: true });
  actions.syncSelection(state);
  actions.scrollAudioToActiveLine(event);
  actions.seekVideoToEventStart(event);
  actions.repaint();
  return true;
}

/** 按当前显示的全局 ASS 行序移动；不会按时间或 NNK 轨道重新排序。 */
export function moveAegGridActive(document: SharedSubtitleDocument, state: AegGridState, delta: number, extend = false): void {
  const rows = visibleAegGridRows(document, state);
  if (!rows.length) return;
  const previous = rows.findIndex(event => event.id === state.activeEventID);
  const next = Math.min(rows.length - 1, Math.max(0, (previous < 0 ? 0 : previous) + delta));
  selectAegGridRow(document, state, rows[next].id, extend ? { range: true } : {});
}

export function toggleAegGridComments(document: SharedSubtitleDocument, state: AegGridState): void {
  const selected = visibleAegGridRows(document, state).filter(event => state.selectedEventIDs.has(event.id));
  if (!selected.length) return;
  const target = selected.every(event => event.kind === "Comment") ? "Dialogue" : "Comment";
  selected.forEach(event => setAssEventKind(document, event.id, target));
}

function copyClipboardEvent(event: SharedAssEvent): AegGridClipboardEvent {
  return {
    kind: event.kind, format: [...event.format], fields: { ...event.fields }, text: event.text,
    prefix: event.prefix, rawValues: [...event.rawValues], ending: event.ending,
  };
}

function nativeAegEventLine(event: AegGridClipboardEvent): string {
  const field = (name: string, fallback = "") => event.fields[name] ?? fallback;
  const nonEmpty = (name: string, fallback: string) => field(name, fallback) || fallback;
  const unsafe = (name: string, fallback = "") => field(name, fallback).replaceAll(",", ";");
  const values = [
    nonEmpty("layer", "0"), nonEmpty("start", "0:00:00.00"), nonEmpty("end", "0:00:00.00"),
    unsafe("style", "Default") || "Default", unsafe("name", field("actor")),
    nonEmpty("marginl", "0"), nonEmpty("marginr", "0"), nonEmpty("marginv", "0"),
    unsafe("effect"), event.text.replace(/[\r\n]/g, ""),
  ];
  return `${event.kind}: ${values.join(",")}`;
}

/** Native `text/plain` format follows AssDialogue::GetEntryData; the companion MIME preserves custom columns in this process. */
export function captureAegGridClipboard(document: SharedSubtitleDocument, state: AegGridState): AegGridClipboard {
  const selected = visibleAegGridRows(document, state).filter(event => state.selectedEventIDs.has(event.id));
  const events = selected.map(copyClipboardEvent);
  const text = events.map(nativeAegEventLine).join("\r\n");
  return { text, richText: JSON.stringify({ version: 1, events } satisfies ClipboardPayload), events,
    selectedEventIDs: selected.map(event => event.id) };
}

export function serializeAegGridRows(document: SharedSubtitleDocument, state: AegGridState): string {
  return captureAegGridClipboard(document, state).text;
}

export function rememberAegGridClipboard(clipboard: AegGridClipboard): void {
  lastAegGridClipboard = {
    text: clipboard.text,
    richText: clipboard.richText,
    events: clipboard.events.map(event => ({ ...event, format: [...event.format], fields: { ...event.fields }, rawValues: [...event.rawValues] })),
    selectedEventIDs: [...clipboard.selectedEventIDs],
  };
}

function normalizedClipboardText(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Returns internal fidelity data only while the OS clipboard still contains the text we wrote. */
export function cachedAegGridClipboardRichText(value: string): string | null {
  if (lastAegGridClipboard && normalizedClipboardText(lastAegGridClipboard.text) === normalizedClipboardText(value))
    return lastAegGridClipboard.richText;
  lastAegGridClipboard = null;
  return null;
}

export interface AegGridPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function gridPreferenceStorage(storage?: AegGridPreferenceStorage): AegGridPreferenceStorage | null {
  if (storage) return storage;
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

export function loadAegPasteOverOptions(storage?: AegGridPreferenceStorage): boolean[] {
  try {
    const value = gridPreferenceStorage(storage)?.getItem(AEG_PASTE_OVER_OPTIONS_KEY);
    if (!value) return Array(AEG_PASTE_OVER_FIELDS.length).fill(false);
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return Array(AEG_PASTE_OVER_FIELDS.length).fill(false);
    return Array.from({ length: AEG_PASTE_OVER_FIELDS.length }, (_, index) => parsed[index] === true);
  } catch { return Array(AEG_PASTE_OVER_FIELDS.length).fill(false); }
}

/** The Paste Over dialog calls this only after confirmation; Cancel never changes the remembered choice. */
export function saveAegPasteOverOptions(options: readonly boolean[], storage?: AegGridPreferenceStorage): void {
  const normalized = Array.from({ length: AEG_PASTE_OVER_FIELDS.length }, (_, index) => options[index] === true);
  try { gridPreferenceStorage(storage)?.setItem(AEG_PASTE_OVER_OPTIONS_KEY, JSON.stringify(normalized)); } catch { /* Keep the confirmed selection for this operation. */ }
}

function isClipboardEvent(value: unknown): value is AegGridClipboardEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<AegGridClipboardEvent>;
  return (event.kind === "Dialogue" || event.kind === "Comment") && Array.isArray(event.format)
    && event.format.every(field => typeof field === "string")
    && Array.isArray(event.rawValues) && event.rawValues.every(field => typeof field === "string")
    && !!event.fields && typeof event.fields === "object"
    && Object.values(event.fields).every(field => typeof field === "string")
    && typeof event.text === "string" && typeof event.prefix === "string" && typeof event.ending === "string";
}

function parseRichClipboardEvents(value: string): AegGridClipboardEvent[] | null {
  try {
    const payload: unknown = JSON.parse(value);
    if (!payload || typeof payload !== "object") return null;
    const candidate = payload as Partial<ClipboardPayload>;
    if (candidate.version !== 1 || !Array.isArray(candidate.events) || !candidate.events.every(isClipboardEvent)) return null;
    return candidate.events.map(event => ({ ...event, format: [...event.format], fields: { ...event.fields }, rawValues: [...event.rawValues] }));
  } catch { return null; }
}

function blankClipboardEvent(text: string): AegGridClipboardEvent {
  const fields = {
    layer: "0", start: "0:00:00.00", end: "0:00:00.00", style: "Default", name: "",
    marginl: "0", marginr: "0", marginv: "0", effect: "", text,
  };
  return {
    kind: "Dialogue", format: [...AEG_EVENT_CLIPBOARD_FORMAT], fields, text,
    prefix: "Dialogue: ", rawValues: AEG_EVENT_CLIPBOARD_FORMAT.map(name => fields[name]), ending: "",
  };
}

function parseNativeAegClipboardEvent(value: string): AegGridClipboardEvent {
  const line = value.trim();
  const record = /^\s*(dialogue|comment)\s*:\s*/i.exec(line);
  if (!record) return blankClipboardEvent(line);

  const body = line.slice(record[0].length);
  const separators = [...body].filter(character => character === ",").length;
  const standardPrefix = [...AEG_EVENT_CLIPBOARD_FORMAT.slice(0, -1)].map(field =>
    field === "name" ? "Name" : field[0].toUpperCase() + field.slice(1)).join(", ");
  if (separators < AEG_EVENT_CLIPBOARD_FORMAT.length - 1) return blankClipboardEvent(line);
  const rawColumns = body.split(",", AEG_EVENT_CLIPBOARD_FORMAT.length);
  const layer = rawColumns[0]?.trim() ?? "";
  const marginsValid = [5, 6, 7].every(index => /^[-+]?\d+$/.test(rawColumns[index]?.trim() ?? ""));
  if ((!/^[-+]?\d+$/.test(layer) && !/^marked=/i.test(layer)) || !marginsValid) return blankClipboardEvent(line);

  const parsed = importAssDocument(`[Events]\nFormat: ${standardPrefix}, Text\n${line}`).events[0];
  return parsed ? copyClipboardEvent(parsed) : blankClipboardEvent(line);
}

function parseAegGridClipboardEvents(value: string, richText?: string): AegGridClipboardEvent[] {
  const privatePayload = richText ? parseRichClipboardEvents(richText) : null;
  if (privatePayload) return privatePayload;
  const cachedPayload = cachedAegGridClipboardRichText(value);
  const cachedEvents = cachedPayload ? parseRichClipboardEvents(cachedPayload) : null;
  if (cachedEvents) return cachedEvents;

  // Keep compatibility with older in-app clipboard text, while native ASS rows are primary.
  const legacyPayload = value.trimStart().startsWith("{") ? parseRichClipboardEvents(value) : null;
  if (legacyPayload) return legacyPayload;
  return value.split(/\r\n|\n|\r/).map(line => line.trim()).filter(Boolean).map(parseNativeAegClipboardEvent);
}

export function pasteAegGridRows(
  document: SharedSubtitleDocument,
  state: AegGridState,
  value: string,
  richText?: string,
): SharedAssEvent[] {
  const copies = parseAegGridClipboardEvents(value, richText);
  if (!copies.length) return [];
  if (!state.activeEventID || !visibleAegGridRows(document, state).some(event => event.id === state.activeEventID))
    throw new Error("没有可见的活动字幕行，无法粘贴字幕行");
  const orderIndex = state.activeEventID ? document.eventOrder.indexOf(state.activeEventID) : -1;
  if (orderIndex < 0) throw new Error("没有活动字幕行，无法粘贴字幕行");
  const inserted = insertAssEventCopiesAtOrder(document, orderIndex, copies);
  state.selectedEventIDs = new Set(inserted.map(event => event.id));
  state.activeEventID = inserted[0]?.id ?? state.activeEventID;
  state.selectionAnchorEventID = state.activeEventID;
  return inserted;
}

export interface AegGridPasteOverResult {
  changed: boolean;
  changedEvents: SharedAssEvent[];
  textChangedEventIDs: string[];
  timeChangedEventIDs: string[];
}

/** Apply only the fields checked in Paste Over; all other raw ASS values stay untouched. */
export function applyAegGridPasteOver(
  document: SharedSubtitleDocument,
  state: AegGridState,
  value: string,
  selectedFields: readonly boolean[],
  richText?: string,
  beforeCommit: () => void = () => {},
): AegGridPasteOverResult {
  if (!state.selectedEventIDs.size) return { changed: false, changedEvents: [], textChangedEventIDs: [], timeChangedEventIDs: [] };
  const incoming = parseAegGridClipboardEvents(value, richText);
  if (!incoming.length) return { changed: false, changedEvents: [], textChangedEventIDs: [], timeChangedEventIDs: [] };
  const ordered = visibleAegGridRows(document, state);
  if ([...state.selectedEventIDs].some(eventID => !ordered.some(event => event.id === eventID)))
    return { changed: false, changedEvents: [], textChangedEventIDs: [], timeChangedEventIDs: [] };
  const activeIndex = ordered.findIndex(event => event.id === state.activeEventID);
  if (state.selectedEventIDs.size < 2 && activeIndex < 0)
    return { changed: false, changedEvents: [], textChangedEventIDs: [], timeChangedEventIDs: [] };
  const targets = state.selectedEventIDs.size < 2
    ? ordered.slice(activeIndex)
    : ordered.filter(event => state.selectedEventIDs.has(event.id));
  const edits: { target: SharedAssEvent; patch: Record<string, string>; kind?: SharedAssEvent["kind"]; textChanged: boolean; timeChanged: boolean }[] = [];
  const count = Math.min(incoming.length, targets.length);

  for (let index = 0; index < count; index++) {
    const source = incoming[index];
    const target = targets[index];
    let changed = false;
    let textChanged = false;
    let timeChanged = false;
    const patch: Record<string, string> = {};
    let kind: SharedAssEvent["kind"] | undefined;
    for (let fieldIndex = 0; fieldIndex < AEG_PASTE_OVER_FIELDS.length; fieldIndex++) {
      if (selectedFields[fieldIndex] !== true) continue;
      const key = AEG_PASTE_OVER_FIELDS[fieldIndex].key;
      if (key === "comment") {
        if ((target.kind === "Comment") !== (source.kind === "Comment")) {
          kind = source.kind;
          changed = true;
        }
      } else if (key === "text") {
        if (target.text !== source.text) { patch.text = source.text; changed = true; textChanged = true; }
      } else {
        const value = source.fields[key] ?? "";
        if (target.fields[key] !== value) {
          patch[key] = value;
          changed = true;
          if (key === "start" || key === "end") timeChanged = true;
        }
      }
    }
    if (changed) edits.push({ target, patch, kind, textChanged, timeChanged });
  }
  if (!edits.length) return { changed: false, changedEvents: [], textChangedEventIDs: [], timeChangedEventIDs: [] };

  beforeCommit();
  for (const edit of edits) {
    if (edit.kind) setAssEventKind(document, edit.target.id, edit.kind);
    if (Object.keys(edit.patch).length) updateAssEvent(document, edit.target.id, { fields: edit.patch });
  }
  const changedEvents = edits.map(edit => edit.target);
  return {
    changed: changedEvents.length > 0,
    changedEvents,
    textChangedEventIDs: edits.filter(edit => edit.textChanged).map(edit => edit.target.id),
    timeChangedEventIDs: edits.filter(edit => edit.timeChanged).map(edit => edit.target.id),
  };
}

export interface AegGridDeleteResult {
  changed: boolean;
  removedEventIDs: string[];
  activeEventID: string | null;
  insertedEventID?: string;
}

function blankEventAfterDelete(document: SharedSubtitleDocument, source: SharedAssEvent): SharedAssEvent {
  const fields: Record<string, string> = {
    layer: "0", start: "0:00:00.00", end: "0:00:00.00", style: "Default", name: "",
    marginl: "0", marginr: "0", marginv: "0", effect: "",
  };
  for (const name of source.format) fields[name.trim().toLowerCase()] ??= "";
  const rawValues = source.format.map(name => fields[name.trim().toLowerCase()] ?? "");
  const prefix = source.prefix.replace(/^(\s*)(?:dialogue|comment)(\s*:)/i, "$1Dialogue$2") || "Dialogue: ";
  return {
    id: nextAegEventID(document), kind: "Dialogue", format: [...source.format], fields, text: "",
    prefix, rawValues, originalLine: "", ending: source.ending,
  };
}

/** Remove selected Event IDs in global ASS order and restore Aeg's neighbor/empty-row selection. */
export function runAegGridDeleteRows(
  document: SharedSubtitleDocument,
  state: AegGridState,
  requestedEventIDs: ReadonlySet<string>,
  beforeCommit: () => void = () => {},
): AegGridDeleteResult {
  const events = orderedEvents(document);
  const visibleIDs = new Set(visibleAegGridRows(document, state).map(event => event.id));
  const removed = events.filter(event => visibleIDs.has(event.id) && requestedEventIDs.has(event.id));
  if (!removed.length) return { changed: false, removedEventIDs: [], activeEventID: state.activeEventID };
  const removedIDs = new Set(removed.map(event => event.id));
  const firstRemovedIndex = events.findIndex(event => removedIDs.has(event.id));
  const next = events.slice(firstRemovedIndex + 1).find(event => visibleIDs.has(event.id) && !removedIDs.has(event.id));
  const previous = events.slice(0, firstRemovedIndex).reverse().find(event => visibleIDs.has(event.id) && !removedIDs.has(event.id));

  beforeCommit();
  removeAssEvents(document, removedIDs);
  let active = next ?? previous;
  let insertedEventID: string | undefined;
  if (!document.events.length) {
    const blank = blankEventAfterDelete(document, removed[0]);
    insertAssEventAtOrder(document, 0, blank);
    active = blank;
    insertedEventID = blank.id;
  }
  state.activeEventID = active?.id ?? document.eventOrder[0] ?? null;
  state.selectionAnchorEventID = state.activeEventID;
  state.selectedEventIDs = state.activeEventID ? new Set([state.activeEventID]) : new Set();
  return { changed: true, removedEventIDs: [...removedIDs], activeEventID: state.activeEventID, insertedEventID };
}

export interface AegGridBilingualSegmentRef {
  ass_event_ids?: Partial<Record<"ja" | "zh", string>>;
}

export interface AegGridLinkedTranslationSegment extends AegGridBilingualSegmentRef {
  t0: number; t1: number; ja: string; zh: string;
}

export interface AegGridLinkedTranslationEditResult {
  changed: boolean;
  eventID: string | null;
  created: boolean;
  removedEventID?: string;
  styleName?: string;
  error?: string;
}

/** Update a linked translation; empty Event creation requires an explicit user confirmation. */
export function writeAegGridLinkedTranslationText<T extends AegGridLinkedTranslationSegment>(
  document: SharedSubtitleDocument,
  segment: T,
  text: string,
  defaultStyle: string | null,
  options: { createEmptyTranslation?: boolean } = {},
): AegGridLinkedTranslationEditResult {
  return writeLinkedTranslationText(document, segment, text, defaultStyle, options);
}

/** Check the existing first-write transaction on copies before offering its UI entry point. */
export function canCreateAegGridLinkedTranslation<T extends AegGridLinkedTranslationSegment>(
  document: SharedSubtitleDocument,
  segment: T,
  defaultStyle: string | null,
): boolean {
  if (segment.ass_event_ids?.zh || segment.zh) return false;
  const candidateDocument = structuredClone(document);
  const candidateSegment = structuredClone(segment);
  return writeAegGridLinkedTranslationText(candidateDocument, candidateSegment, " ", defaultStyle).created;
}

export function planAegGridBilingualDelete<T extends AegGridBilingualSegmentRef>(
  selectedEventIDs: ReadonlySet<string>,
  segments: readonly T[],
): { eventIDs: Set<string>; segmentsToRemove: T[]; segmentsToUnbindOriginal: { segment: T; eventID: string }[] } {
  const segmentsToRemove = segments.filter(segment => {
    const translationEventID = segment.ass_event_ids?.zh;
    return !!translationEventID && selectedEventIDs.has(translationEventID);
  });
  const removedSegments = new Set(segmentsToRemove);
  const eventIDs = new Set(selectedEventIDs);
  for (const segment of segmentsToRemove) {
    for (const eventID of Object.values(segment.ass_event_ids ?? {})) if (eventID) eventIDs.add(eventID);
  }
  const segmentsToUnbindOriginal = segments.flatMap(segment => {
    const originalEventID = segment.ass_event_ids?.ja;
    return originalEventID && selectedEventIDs.has(originalEventID) && !removedSegments.has(segment)
      ? [{ segment, eventID: originalEventID }] : [];
  });
  return { eventIDs, segmentsToRemove, segmentsToUnbindOriginal };
}

export interface AegGridNnkProjectionState<T extends AegGridBilingualSegmentRef, TTrack extends { segs: T[] }> {
  segs: T[];
  tracks: TTrack[];
}

/** Delete ASS rows and apply the corresponding shared NNK cascade as one transaction plan. */
export function runAegGridBilingualDelete<T extends AegGridBilingualSegmentRef, TTrack extends { segs: T[] }>(
  document: SharedSubtitleDocument,
  grid: AegGridState,
  requestedEventIDs: ReadonlySet<string>,
  projection: AegGridNnkProjectionState<T, TTrack>,
  beforeCommit: () => void = () => {},
): AegGridDeleteResult & { segs: T[]; tracks: TTrack[] } {
  const visibleIDs = new Set(visibleAegGridRows(document, grid).map(event => event.id));
  const visibleRequestedIDs = new Set([...requestedEventIDs].filter(eventID => visibleIDs.has(eventID)));
  const plan = planAegGridBilingualDelete(visibleRequestedIDs, [...projection.segs, ...projection.tracks.flatMap(track => track.segs)]);
  const result = runAegGridDeleteRows(document, grid, plan.eventIDs, beforeCommit);
  if (!result.changed) return { ...result, segs: projection.segs, tracks: projection.tracks };

  for (const { segment } of plan.segmentsToUnbindOriginal) {
    if (segment.ass_event_ids) {
      delete segment.ass_event_ids.ja;
      if (!Object.keys(segment.ass_event_ids).length) delete segment.ass_event_ids;
    }
  }
  const removedSegments = new Set(plan.segmentsToRemove);
  return {
    ...result,
    segs: projection.segs.filter(segment => !removedSegments.has(segment)),
    tracks: projection.tracks.map(track => ({ ...track, segs: track.segs.filter(segment => !removedSegments.has(segment)) })),
  };
}

/** Cut's destructive half is deliberately unreachable until the OS clipboard write resolves successfully. */
export async function runAegGridCut(
  clipboard: AegGridClipboard,
  writeClipboard: (clipboard: AegGridClipboard) => Promise<boolean>,
  deleteRows: (selectedEventIDs: ReadonlySet<string>) => boolean,
): Promise<boolean> {
  if (!(await writeClipboard(clipboard))) return false;
  rememberAegGridClipboard(clipboard);
  return deleteRows(new Set(clipboard.selectedEventIDs));
}
