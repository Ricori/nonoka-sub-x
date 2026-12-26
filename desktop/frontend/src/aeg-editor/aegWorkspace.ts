import { importAssDocument, updateAssEvent, type SharedAssEvent, type SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import type { BuiltAssSourceRef } from "./lib/assProjection.ts";
import { DEFAULT_AEG_AUDIO_LEAD_IN_MS, DEFAULT_AEG_AUDIO_LEAD_OUT_MS } from "./aegAudioDefaults.ts";

export { DEFAULT_AEG_AUDIO_LEAD_IN_MS, DEFAULT_AEG_AUDIO_LEAD_OUT_MS } from "./aegAudioDefaults.ts";

export { setAegVideoPosition } from "./aegCrossPosition.ts";

export interface AegAudioRange { start: number; end: number; }

export interface AegAudioDraftBaseline {
  event: SharedAssEvent;
  start: string;
  end: string;
}

export interface AegAudioDraftCommitUpdate {
  eventID: string;
  start: string;
  end: string;
}

export type AegAudioDraftCommitPreparation =
  | { ok: true; document: SharedSubtitleDocument; updates: AegAudioDraftCommitUpdate[] }
  | { ok: false; message: string };

export interface AegAudioViewport extends AegAudioRange { duration: number; }

export interface AegAudioWorkspace {
  activeEventID: string | null;
  editingRange: AegAudioRange | null;
  visibleEventIDs: ReadonlySet<string> | null;
  draft: AegAudioRange;
  /** Event IDs explicitly marked by Lead commands or absolute pointer edits for paired timing sync. */
  pairedTimeSyncEventIDs: Set<string>;
  /** 非活动的已选行只在当前音频手势期间保存瞬态时间。 */
  draftByEventID: Map<string, AegAudioRange>;
  /** 第一次编辑每个目标时捕获身份及原始时间字段，供整批提交预检。 */
  draftBaselineByEventID: Map<string, AegAudioDraftBaseline>;
  /** null 表示跟随活动行；拖到边缘后保存独立视窗左侧以继续打长轴。 */
  viewportStart: number | null;
  /** 生产音频组件每次按视图宽度和全局缩放重算；此值供无 DOM 的平移/手势辅助函数保留范围。 */
  viewportDuration: number | null;
  /** 最近一次按固定像素/秒计算视窗跨度时的 CSS 像素宽度。 */
  viewportWidth: number | null;
  viewportZoomFactor: number | null;
  keyframes: number[];
  snapDistance: number;
  snapEnabled: boolean;
  subtitleBoundaries: number[];
}

export interface AegAudioWorkspaceOptions {
  keyframes?: readonly number[];
  /** 与关键帧相差不超过此秒数时吸附；0 表示关闭吸附。 */
  snapDistance?: number;
  snapEnabled?: boolean;
}

export interface AegTimeRulerTick {
  time: number;
  label: string;
  major: boolean;
}

export type AegAudioGesture =
  | { kind: "set-start" | "set-end"; time: number; snapTargets?: readonly number[]; snapDistance?: number; snapEnabled?: boolean; shiftKey?: boolean }
  | { kind: "drag-start" | "drag-end"; time: number; snapTargets?: readonly number[]; snapDistance?: number; snapEnabled?: boolean; shiftKey?: boolean };

export interface AegAudioPointerMarker { eventID: string; edge: "start" | "end"; }

export interface AegAudioPointerDrag {
  mode: "absolute" | "translate";
  clickTime: number;
  markers: Array<AegAudioPointerMarker & { initial: number }>;
  /** Both boundary identities stay tracked so Aeg can swap their roles on crossing. */
  trackedMarkers: Array<AegAudioPointerMarker & { initial: number }>;
}

type AegVideoSnapTarget = { time: number; source: "keyframe" | "video" | "subtitle" };
type AegAudioSnapTargets = readonly number[] | readonly AegVideoSnapTarget[];

export type AegAudioSnapTargetProvider = (
  movingMarkers: readonly AegAudioPointerMarker[],
  mode: AegAudioPointerDrag["mode"],
) => AegAudioSnapTargets;

/** Return the nearest active edge only when the pointer is within Aeg's hit radius. */
export function hitAegAudioBoundary(time: number, range: AegAudioRange, hitDistance: number): "start" | "end" | null {
  const startDistance = Math.abs(time - range.start);
  const endDistance = Math.abs(time - range.end);
  if (Math.min(startDistance, endDistance) > Math.max(0, hitDistance)) return null;
  return startDistance <= endDistance ? "start" : "end";
}

/** Map an absolute pointer time to the current viewport without pinning off-screen times to an edge. */
export function aegAudioPointerGuideFraction(time: number, range: AegAudioRange): number | null {
  const duration = range.end - range.start;
  if (!Number.isFinite(time) || !Number.isFinite(range.start) || !Number.isFinite(range.end) || duration <= 0
    || time < range.start || time > range.end) return null;
  return (time - range.start) / duration;
}

/** Keep slider zoom under a visible pointer time; after leave or pan-out, use the viewport center. */
export function aegAudioZoomAnchorFraction(pointerTime: number | null, range: AegAudioRange): number {
  return pointerTime === null ? .5 : aegAudioPointerGuideFraction(pointerTime, range) ?? .5;
}

export interface AegAudioPointerDownOptions {
  button: "left" | "right";
  time: number;
  hitDistance: number;
  selectedEventIDs: ReadonlySet<string>;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  snapEnabled?: boolean;
  snapTargets?: readonly number[];
  getSnapTargets?: AegAudioSnapTargetProvider;
  snapDistance?: number;
  /** Fixed Windows profile default from Aegisub 3.4.2. */
  dragTiming?: boolean;
}

export interface AegAudioPointerMoveOptions {
  time: number;
  snapTargets?: readonly number[];
  getSnapTargets?: AegAudioSnapTargetProvider;
  snapDistance?: number;
  snapEnabled?: boolean;
  shiftKey?: boolean;
}

const minimumDuration = .01;

// agi::Time(int) stores milliseconds, clamps at zero/10 hours, and uses integer math at ASS boundaries.
const maximumAegAudioTimeMilliseconds = 10 * 60 * 60 * 1000 - 10;

/** Apply the configured native lead amounts to the active timing markers as one transient draft. */
export function applyAegAudioLead(
  workspace: AegAudioWorkspace,
  edge: "in" | "out" | "both",
  leadInMs = DEFAULT_AEG_AUDIO_LEAD_IN_MS,
  leadOutMs = DEFAULT_AEG_AUDIO_LEAD_OUT_MS,
): boolean {
  if (!workspace.activeEventID) return false;
  const previous = workspace.draft;
  if (!Number.isFinite(previous.start) || !Number.isFinite(previous.end)) return false;
  const previousStartMilliseconds = Math.round(previous.start * 1000);
  const previousEndMilliseconds = Math.round(previous.end * 1000);
  const start = edge === "in" || edge === "both"
    ? Math.min(maximumAegAudioTimeMilliseconds, Math.max(0, previousStartMilliseconds - leadInMs)) / 1000
    : previous.start;
  const end = edge === "out" || edge === "both"
    ? Math.min(maximumAegAudioTimeMilliseconds, previousEndMilliseconds + leadOutMs) / 1000
    : previous.end;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  workspace.draft = { start, end };
  const changed = start !== previous.start || end !== previous.end;
  if (changed) workspace.pairedTimeSyncEventIDs.add(workspace.activeEventID);
  return changed;
}

function draftMatchesAegAudioBaseline(workspace: AegAudioWorkspace, eventID: string, draft: AegAudioRange): boolean {
  const baseline = workspace.draftBaselineByEventID.get(eventID);
  if (!baseline) return false;
  const baselineRange = rangeOf(baseline.event);
  return (draft.start === baselineRange.start && draft.end === baselineRange.end)
    || (formatAegAssTime(draft.start) === baseline.start && formatAegAssTime(draft.end) === baseline.end);
}

/** Drop a pending paired-time commit if a later edit restores the saved range. */
function reconcileAegAudioPairedTimeSyncOptIn(
  workspace: AegAudioWorkspace,
  eventID: string,
  draft: AegAudioRange,
): void {
  if (!workspace.pairedTimeSyncEventIDs.has(eventID) || !draftMatchesAegAudioBaseline(workspace, eventID, draft)) return;
  workspace.pairedTimeSyncEventIDs.delete(eventID);
}

/** Drop a pending audio sync opt-in when a later active-row edit restores its saved range. */
export function reconcileAegAudioLeadSyncOptIn(workspace: AegAudioWorkspace): void {
  const eventID = workspace.activeEventID;
  if (eventID) reconcileAegAudioPairedTimeSyncOptIn(workspace, eventID, workspace.draft);
}

function audioViewportBounds(mediaDuration: number, bounds?: AegAudioRange): AegAudioRange {
  const mediaEnd = mediaDuration > 0 && Number.isFinite(mediaDuration) ? mediaDuration : Infinity;
  const start = Math.max(0, bounds && Number.isFinite(bounds.start) ? bounds.start : 0);
  const end = Math.max(start, Math.min(mediaEnd, bounds && Number.isFinite(bounds.end) ? bounds.end : mediaEnd));
  return { start, end };
}

function clampAudioViewport(visible: AegAudioRange, bounds: AegAudioRange): AegAudioViewport {
  const requested = Math.max(minimumDuration, visible.end - visible.start);
  const maximumStart = Math.max(bounds.start, bounds.end - requested);
  const start = Math.max(bounds.start, Math.min(maximumStart,
    Number.isFinite(visible.start) ? visible.start : bounds.start));
  const span = requested;
  const end = start + span;
  return { start, end, duration: span };
}

/** ASS 时间码转为绝对秒；异常字段按零处理，避免拖动时写出 NaN。 */
export function parseAegAssTime(value: string | undefined): number {
  const match = /^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(value?.trim() ?? "");
  if (!match) return 0;
  const [, hours, minutes, seconds, fraction = ""] = match;
  const result = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
    + Number(fraction.padEnd(3, "0")) / 1000;
  return Number.isFinite(result) ? result : 0;
}

/** 双击 Aeg 字幕表行时使用该行入点定位视频，不依赖当前活动行的异步刷新。 */
export function aegEventStartTime(event: Pick<SharedAssEvent, "fields">): number {
  return parseAegAssTime(event.fields.start);
}

/** Aeg stores millisecond markers and rounds 5 ms upward when serializing ASS centiseconds. */
export function formatAegAssTime(seconds: number): string {
  const milliseconds = Math.round(seconds * 1000);
  const centiseconds = Math.max(0, Math.floor((milliseconds + 5) / 10));
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor(centiseconds % 360000 / 6000);
  const wholeSeconds = Math.floor(centiseconds % 6000 / 100);
  const fraction = String(centiseconds % 100).padStart(2, "0");
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(wholeSeconds).padStart(2, "0")}.${fraction}`;
}

function orderedEvents(document: SharedSubtitleDocument): SharedAssEvent[] {
  const events = new Map(document.events.map(event => [event.id, event]));
  return document.eventOrder.map(id => events.get(id)).filter((event): event is SharedAssEvent => !!event);
}

function aegAudioEventIntersectsRange(event: SharedAssEvent, range: AegAudioRange | null): boolean {
  if (!range) return true;
  const start = parseAegAssTime(event.fields.start);
  const end = parseAegAssTime(event.fields.end);
  return end > range.start && start < range.end;
}

function aegAudioEventIsVisible(
  event: SharedAssEvent,
  range: AegAudioRange | null,
  visibleEventIDs: ReadonlySet<string> | null,
): boolean {
  return (!visibleEventIDs || visibleEventIDs.has(event.id)) && aegAudioEventIntersectsRange(event, range);
}

function sameEventIDs(left: ReadonlySet<string> | null, right: ReadonlySet<string> | null): boolean {
  if (left === right) return true;
  if (!left || !right || left.size !== right.size) return false;
  for (const eventID of left) if (!right.has(eventID)) return false;
  return true;
}

export function aegAudioEventsInRange(
  document: SharedSubtitleDocument,
  range: AegAudioRange | null,
  visibleEventIDs: ReadonlySet<string> | null = null,
): SharedAssEvent[] {
  return orderedEvents(document).filter(event => aegAudioEventIsVisible(event, range, visibleEventIDs));
}

/** Keep audio editing targets and transient drafts on the same visible Event projection as the grid. */
export function setAegAudioEditingRange(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  range: AegAudioRange | null,
  visibleEventIDs: ReadonlySet<string> | null = null,
): boolean {
  const next = range && Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start
    ? { start: range.start, end: range.end } : null;
  const changed = workspace.editingRange?.start !== next?.start || workspace.editingRange?.end !== next?.end
    || !sameEventIDs(workspace.visibleEventIDs, visibleEventIDs);
  if (!changed) return false;
  workspace.editingRange = next;
  workspace.visibleEventIDs = visibleEventIDs ? new Set(visibleEventIDs) : null;
  for (const eventID of workspace.draftByEventID.keys()) {
    const event = document.events.find(candidate => candidate.id === eventID);
    const baseline = workspace.draftBaselineByEventID.get(eventID);
    const baselineStillCurrent = !!event && !!baseline && event === baseline.event
      && event.fields.start === baseline.start && event.fields.end === baseline.end;
    if (baselineStillCurrent && !aegAudioEventIsVisible(event, next, workspace.visibleEventIDs)) {
      workspace.draftByEventID.delete(eventID);
      workspace.draftBaselineByEventID.delete(eventID);
    }
  }
  if (workspace.activeEventID) {
    const active = document.events.find(event => event.id === workspace.activeEventID);
    const baseline = workspace.draftBaselineByEventID.get(workspace.activeEventID);
    const baselineStillCurrent = !!active && !!baseline && active === baseline.event
      && active.fields.start === baseline.start && active.fields.end === baseline.end;
    if (active && baselineStillCurrent && !aegAudioEventIsVisible(active, next, workspace.visibleEventIDs)) {
      cancelAegAudioDraft(document, workspace);
      workspace.activeEventID = null;
      workspace.draft = { start: 0, end: 0 };
      workspace.draftBaselineByEventID.clear();
    }
  }
  return true;
}

function rangeOf(event: SharedAssEvent | undefined): AegAudioRange {
  const start = parseAegAssTime(event?.fields.start);
  const end = parseAegAssTime(event?.fields.end);
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

interface AegSnapSettings { targets?: AegAudioSnapTargets; distance?: number; enabled?: boolean; shiftKey?: boolean; }

function resolveSnapSettings(workspace: AegAudioWorkspace, settings: AegSnapSettings = {}) {
  return {
    enabled: settings.shiftKey ? !(settings.enabled ?? workspace.snapEnabled) : (settings.enabled ?? workspace.snapEnabled),
    distance: settings.distance ?? workspace.snapDistance,
    targets: settings.targets ?? [...workspace.keyframes, ...workspace.subtitleBoundaries],
  };
}

// Preserve native provider order for ties when subtracting times stored in seconds.
const snapTieTolerance = 1e-9;

function closestSnapTarget(
  value: number,
  targets: AegAudioSnapTargets,
  distance: number,
  groupEnd = value + distance,
): number | null {
  const tolerance = typeof targets[0] === "object" ? snapTieTolerance : 0;
  let near: number | null = null;
  let bestDistance = Infinity;
  for (const target of targets) {
    const time = typeof target === "number" ? target : target.time;
    const absolute = Math.abs(time - value);
    if (!Number.isFinite(time) || absolute > distance + tolerance) continue;
    // Native video markers use each moving edge's half-open range; subtitle markers use the group's range.
    if (typeof target !== "number" && target.source !== "keyframe"
      && time >= (target.source === "video" ? value + distance : groupEnd) - tolerance)
      continue;
    if (absolute >= bestDistance - tolerance) continue;
    near = time;
    bestDistance = absolute;
  }
  return near;
}

function snapped(value: number, workspace: AegAudioWorkspace, options: AegSnapSettings = {}): number {
  const { enabled, distance, targets } = resolveSnapSettings(workspace, options);
  return enabled && distance > 0 ? closestSnapTarget(value, targets, distance) ?? value : value;
}

/** 启动流程完成前不能以空工程创建 ASS；完成后首次进入才建立共享文档。 */
export function ensureAegDocumentAfterBoot(
  bootDone: boolean,
  document: SharedSubtitleDocument | null,
  build: () => string | { ass: string; sources: readonly BuiltAssSourceRef[] },
): SharedSubtitleDocument | null {
  if (!bootDone || document) return document;
  const built = build();
  const next = importAssDocument(typeof built === "string" ? built : built.ass);
  if (typeof built !== "string") {
    for (const [index, source] of built.sources.entries()) {
      const event = next.events[index];
      if (!event || event.kind !== "Dialogue") continue;
      const segment = source.segment as typeof source.segment & { ass_event_ids?: Partial<Record<"ja" | "zh", string>> };
      segment.ass_event_ids ??= {};
      segment.ass_event_ids[source.lang] = event.id;
    }
  }
  return next;
}

/** 音频工作区只保存瞬态选区；提交才改动共享 ASS 文档。 */
export function createAegAudioWorkspace(
  document: SharedSubtitleDocument,
  activeEventID: string | null,
  options: AegAudioWorkspaceOptions = {},
): AegAudioWorkspace {
  const active = activeEventID ? document.events.find(event => event.id === activeEventID) : undefined;
  const draftBaselineByEventID = new Map<string, AegAudioDraftBaseline>();
  if (active) draftBaselineByEventID.set(active.id, { event: active, start: active.fields.start, end: active.fields.end });
  return {
    activeEventID: active?.id ?? null,
    editingRange: null,
    visibleEventIDs: null,
    draft: rangeOf(active),
    pairedTimeSyncEventIDs: new Set(),
    draftByEventID: new Map(),
    draftBaselineByEventID,
    viewportStart: null,
    viewportDuration: null,
    viewportWidth: null,
    viewportZoomFactor: null,
    keyframes: [...(options.keyframes ?? [])].filter(Number.isFinite).sort((a, b) => a - b),
    snapDistance: options.snapDistance ?? .05,
    snapEnabled: options.snapEnabled ?? true,
    subtitleBoundaries: [],
  };
}

/** Rebind the audio selection and return its view to the active Event's ideal range. */
export function setAegAudioActiveLine(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  activeEventID: string | null,
  visibleBeforeFollow?: AegAudioRange,
): boolean {
  const requested = activeEventID ? document.events.find(event => event.id === activeEventID) : undefined;
  const active = requested && aegAudioEventIsVisible(requested, workspace.editingRange, workspace.visibleEventIDs)
    ? requested : undefined;
  const nextEventID = active?.id ?? null;
  if (workspace.activeEventID === nextEventID) return false;
  workspace.activeEventID = nextEventID;
  resetAegAudioDraftFromDocument(document, workspace);
  if (visibleBeforeFollow) {
    workspace.viewportStart = visibleBeforeFollow.start;
    workspace.viewportDuration = Math.max(minimumDuration, visibleBeforeFollow.end - visibleBeforeFollow.start);
  } else {
    workspace.viewportStart = null;
    workspace.viewportDuration = null;
  }
  return true;
}

/** Mirror ScrollTimeRangeInView: keep scale, leave visible ranges alone, and move only as needed. */
export function scrollAegAudioToActiveLine(
  workspace: AegAudioWorkspace,
  visible: AegAudioRange,
  mediaDuration: number,
  bounds?: AegAudioRange,
): boolean {
  return scrollAegAudioRangeInView(workspace, visible, mediaDuration,
    { start: workspace.draft.start, end: workspace.draft.end }, bounds);
}

/** Clamp a primary audio range for viewport following while retaining a zero-length Karaoke syllable. */
export function clipAegAudioViewRange(
  range: AegAudioRange | null,
  editingRange: AegAudioRange,
  mediaDuration: number,
): AegAudioRange | null {
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end < range.start
    || !Number.isFinite(editingRange.start) || !Number.isFinite(editingRange.end) || editingRange.end < editingRange.start
    || !Number.isFinite(mediaDuration) || mediaDuration <= 0) return null;
  const start = Math.max(0, editingRange.start, range.start);
  const end = Math.min(mediaDuration, editingRange.end, range.end);
  return end >= start ? { start, end } : null;
}

/** Mirror AudioDisplay::ScrollTimeRangeInView for the current primary playback range. */
export function scrollAegAudioRangeInView(
  workspace: AegAudioWorkspace,
  visible: AegAudioRange,
  mediaDuration: number,
  primaryRange: AegAudioRange | null,
  bounds?: AegAudioRange,
): boolean {
  if (!primaryRange) return false;
  const scope = audioViewportBounds(mediaDuration, bounds);
  const clamped = clampAudioViewport(visible, scope);
  const span = Math.max(minimumDuration, clamped.end - clamped.start);
  const margin = span * .05;
  const contentStart = clamped.start + margin;
  const contentEnd = clamped.end - margin;
  const rawTargetStart = Math.min(primaryRange.start, primaryRange.end);
  const rawTargetEnd = Math.max(primaryRange.start, primaryRange.end);
  const targetStart = Math.max(scope.start, rawTargetStart);
  const targetEnd = Math.min(scope.end, rawTargetEnd);
  if (targetEnd < targetStart) return false;
  if (targetStart >= contentStart && targetEnd <= contentEnd) return false;

  const contentSpan = span * .9;
  const targetSpan = targetEnd - targetStart;
  let nextStart: number;
  if (targetSpan < contentSpan) {
    nextStart = (targetStart + targetEnd) / 2 - span / 2;
  } else if (targetStart < contentStart && targetEnd > contentEnd) {
    return false;
  } else if (targetEnd >= contentStart && targetEnd < contentEnd) {
    nextStart = targetEnd - span * .95;
  } else {
    nextStart = targetStart - margin;
  }

  const maximumStart = scope.end - span;
  nextStart = Math.min(maximumStart, Math.max(scope.start, nextStart));
  if (Math.abs(nextStart - clamped.start) < 1e-6) return false;
  workspace.viewportStart = nextStart;
  workspace.viewportDuration = span;
  return true;
}

/**
 * 音频视图和时间选区是两套状态：50 px/s 是固定版基准；窗口缩放和倍率共同决定
 * 绝对时间范围，活动行及切片只定位或裁内容，不改变时间/像素比例。
 */
export function resolveAegAudioViewport(
  workspace: AegAudioWorkspace,
  mediaDuration: number,
  horizontalZoomFactor: number,
  options: { viewportWidth?: number; bounds?: AegAudioRange } = {},
): AegAudioViewport {
  const scope = audioViewportBounds(mediaDuration, options.bounds);
  const viewportWidth = Math.max(1, Number.isFinite(options.viewportWidth) ? options.viewportWidth! : 250);
  const pixelsPerSecond = aegAudioPixelsPerSecond(horizontalZoomFactor);
  const widthChanged = workspace.viewportWidth !== null && workspace.viewportWidth !== viewportWidth;
  const scaleChanged = workspace.viewportZoomFactor !== null && workspace.viewportZoomFactor !== horizontalZoomFactor;
  const requestedSpan = workspace.viewportDuration !== null && !widthChanged && !scaleChanged
    ? Math.max(minimumDuration, workspace.viewportDuration)
    : Math.max(Number.EPSILON, viewportWidth / pixelsPerSecond);
  const span = requestedSpan;
  const centre = (workspace.draft.start + workspace.draft.end) / 2;
  const requestedStart = workspace.viewportStart ?? centre - span / 2;
  const maximumStart = Math.max(scope.start, scope.end - span);
  const start = Math.max(scope.start, Math.min(maximumStart, requestedStart));
  const end = start + span;
  workspace.viewportDuration = span;
  workspace.viewportWidth = viewportWidth;
  workspace.viewportZoomFactor = horizontalZoomFactor;
  return { start, end, duration: end - start };
}

const horizontalZoomSliderMin = -50;
const horizontalZoomSliderMax = 30;

/** Fixed Aeg audio scale: 100% maps to 50 screen pixels per second. */
function aegAudioPixelsPerSecond(horizontalZoomFactor: number): number {
  return 50 * Math.max(1, horizontalZoomFactor) / 100;
}

/** Reflect between the logical Aeg position and the visually reversed range input. */
export function aegHorizontalZoomSliderValue(position: number): number {
  const numeric = Math.round(Number.isFinite(position) ? position : 0);
  const bounded = Math.max(horizontalZoomSliderMin, Math.min(horizontalZoomSliderMax, numeric));
  return horizontalZoomSliderMin + horizontalZoomSliderMax - bounded;
}

/** Exact fixed-version slider mapping: the logical position stores -zoomLevel in -50..30. */
export function aegHorizontalZoomFactor(sliderPosition: number): number {
  const position = Math.round(Number.isFinite(sliderPosition) ? sliderPosition : 0);
  const level = -Math.max(horizontalZoomSliderMin, Math.min(horizontalZoomSliderMax, position));
  if (level > 0) return 100 + 25 * level;
  if (level >= -5) return 100 + 10 * level;
  if (level >= -11) return 50 + 5 * (level + 5);
  return Math.max(1, 20 + level + 11);
}

/** Zoom by the ratio between Aeg levels and preserve the absolute time under the anchor. */
export function zoomAegAudioViewport(
  workspace: AegAudioWorkspace,
  visible: AegAudioRange,
  mediaDuration: number,
  currentFactor: number,
  nextFactor: number,
  anchorFraction = .5,
  bounds?: AegAudioRange,
): AegAudioViewport {
  const scope = audioViewportBounds(mediaDuration, bounds);
  const current = clampAudioViewport(visible, scope);
  const currentSpan = Math.max(minimumDuration, current.end - current.start);
  const ratio = Math.min(1, Math.max(0, Number.isFinite(anchorFraction) ? anchorFraction : .5));
  const anchorTime = current.start + currentSpan * ratio;
  const requestedSpan = currentSpan * Math.max(1, currentFactor) / Math.max(1, nextFactor);
  const span = Math.max(minimumDuration, requestedSpan);
  const maximumStart = Math.max(scope.start, scope.end - span);
  const start = Math.max(scope.start, Math.min(maximumStart, anchorTime - span * ratio));
  workspace.viewportStart = start;
  workspace.viewportDuration = span;
  workspace.viewportZoomFactor = nextFactor;
  return { start, end: start + span, duration: span };
}

/** 在改变选区前冻结当前取景；缩放控制或切换活动行会显式解除冻结。 */
export function pinAegAudioViewport(workspace: AegAudioWorkspace, visible: AegAudioRange): void {
  workspace.viewportStart = visible.start;
  workspace.viewportDuration = Math.max(.1, visible.end - visible.start);
}

/** Convert the fixed-version snap threshold from screen pixels into current seconds. */
export function aegAudioSnapDistanceSeconds(viewportDuration: number, viewportWidth: number, distancePixels = 8): number {
  return Math.max(0, viewportDuration) * Math.max(0, distancePixels) / Math.max(1, viewportWidth);
}

/** Normalize browser wheel units to the pixel/count convention used by Aeg's 120-unit wheel. */
export function aegAudioWheelPixels(delta: number, deltaMode: number, viewportWidth: number): number {
  const pixelsPerUnit = deltaMode === 1 ? 40 : deltaMode === 2 ? Math.max(1, viewportWidth) : 1.2;
  return delta * pixelsPerUnit;
}

/** Keep partial wheel notches until they reach wx's default 120-unit zoom step. */
export function aegAudioWheelZoomSteps(rotation: number, remainder: number): { steps: number; remainder: number } {
  const total = rotation + remainder;
  const steps = Math.trunc(total / 120);
  return { steps, remainder: total - steps * 120 };
}

/** Mirror Aeg's wheel accumulator: panning clears it, while Ctrl+horizontal scroll leaves it untouched. */
export function aegAudioWheelZoomTransition(
  rotation: number,
  remainder: number,
  zooming: boolean,
  horizontal: boolean,
): { steps: number; remainder: number } {
  if (!zooming) return { steps: 0, remainder: 0 };
  if (horizontal) return { steps: 0, remainder };
  return aegAudioWheelZoomSteps(rotation, remainder);
}

/** Aeg wheel rotation changes its zoom level; the slider stores the negated level. */
export function aegHorizontalZoomSliderAfterSteps(sliderPosition: number, zoomSteps: number): number {
  return Math.max(horizontalZoomSliderMin, Math.min(horizontalZoomSliderMax, Math.round(sliderPosition - zoomSteps)));
}

/** Position the proportional horizontal scrollbar without changing the audio draft. */
export function scrollAegAudioViewportTo(
  workspace: AegAudioWorkspace,
  visible: AegAudioRange,
  mediaDuration: number,
  requestedStart: number,
  bounds?: AegAudioRange,
): AegAudioRange {
  const scope = audioViewportBounds(mediaDuration, bounds);
  const current = clampAudioViewport(visible, scope);
  const span = current.duration;
  const maximumStart = scope.end - span;
  const start = Math.max(scope.start, Math.min(maximumStart,
    Number.isFinite(requestedStart) ? requestedStart : current.start));
  workspace.viewportStart = start;
  workspace.viewportDuration = span;
  return { start, end: start + span };
}

/** 拖动一侧边界时保证起止顺序，且在开启时吸附到最近的关键帧。 */
export function setAegAudioDraftEdge(
  workspace: AegAudioWorkspace,
  edge: "start" | "end",
  value: number,
  options: { snapTargets?: readonly number[]; snapDistance?: number; snapEnabled?: boolean; shiftKey?: boolean } = {},
): void {
  const next = Math.max(0, snapped(value, workspace, {
    targets: options.snapTargets,
    distance: options.snapDistance,
    enabled: options.snapEnabled,
    shiftKey: options.shiftKey,
  }));
  if (edge === "start") workspace.draft = { start: Math.min(next, workspace.draft.end - minimumDuration), end: workspace.draft.end };
  else workspace.draft = { start: workspace.draft.start, end: Math.max(next, workspace.draft.start + minimumDuration) };
  if (workspace.activeEventID)
    reconcileAegAudioPairedTimeSyncOptIn(workspace, workspace.activeEventID, workspace.draft);
}

/** Aeg 对话打轴的直接点击语义：左键设入点，右键设出点。 */
export function setAegAudioClick(
  workspace: AegAudioWorkspace,
  button: "left" | "right",
  value: number,
  options: { snapTargets?: readonly number[]; snapDistance?: number; snapEnabled?: boolean; shiftKey?: boolean } = {},
): void {
  const point = Math.max(0, snapped(value, workspace, {
    targets: options.snapTargets,
    distance: options.snapDistance,
    enabled: options.snapEnabled,
    shiftKey: options.shiftKey,
  }));
  if (button === "left") {
    workspace.draft = { start: point, end: Math.max(workspace.draft.end, point + minimumDuration) };
  } else {
    workspace.draft = { start: Math.min(workspace.draft.start, point - minimumDuration), end: point };
  }
  if (workspace.activeEventID)
    reconcileAegAudioPairedTimeSyncOptIn(workspace, workspace.activeEventID, workspace.draft);
}

/** 音频画布只需描述用户手势；定轴、拖边与关键帧吸附都由工作区统一执行。 */
export function applyAegAudioGesture(workspace: AegAudioWorkspace, gesture: AegAudioGesture): void {
  const options = {
    snapTargets: gesture.snapTargets,
    snapDistance: gesture.snapDistance,
    snapEnabled: gesture.snapEnabled,
    shiftKey: gesture.shiftKey,
  };
  if (gesture.kind === "set-start") setAegAudioClick(workspace, "left", gesture.time, options);
  else if (gesture.kind === "set-end") setAegAudioClick(workspace, "right", gesture.time, options);
  else setAegAudioDraftEdge(workspace, gesture.kind === "drag-start" ? "start" : "end", gesture.time, options);
}

function draftRangeForEvent(document: SharedSubtitleDocument, workspace: AegAudioWorkspace, eventID: string): AegAudioRange {
  if (eventID === workspace.activeEventID) return workspace.draft;
  return workspace.draftByEventID.get(eventID) ?? rangeOf(document.events.find(event => event.id === eventID));
}

function setDraftRangeForEvent(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  eventID: string,
  range: AegAudioRange,
): void {
  if (!workspace.draftBaselineByEventID.has(eventID)) {
    const event = document.events.find(candidate => candidate.id === eventID);
    if (event) workspace.draftBaselineByEventID.set(eventID, { event, start: event.fields.start, end: event.fields.end });
  }
  if (eventID === workspace.activeEventID) {
    workspace.draft = range;
  } else workspace.draftByEventID.set(eventID, range);
  reconcileAegAudioPairedTimeSyncOptIn(workspace, eventID, range);
}

function setPointerDraftRangeForEvent(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  eventID: string,
  range: AegAudioRange,
): void {
  const previous = draftRangeForEvent(document, workspace, eventID);
  const changed = previous.start !== range.start || previous.end !== range.end;
  setDraftRangeForEvent(document, workspace, eventID, range);
  if (changed && !draftMatchesAegAudioBaseline(workspace, eventID, range))
    workspace.pairedTimeSyncEventIDs.add(eventID);
}

function selectedTimingEventIDs(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  selectedEventIDs: ReadonlySet<string>,
): string[] {
  const activeID = workspace.activeEventID;
  if (!activeID) return [];
  const selection = new Set(selectedEventIDs);
  selection.add(activeID);
  const ids = document.eventOrder.filter(id => selection.has(id) && document.events.some(event =>
    event.id === id && aegAudioEventIsVisible(event, workspace.editingRange, workspace.visibleEventIDs)));
  return [activeID, ...ids.filter(id => id !== activeID)];
}

function pointerMarkers(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  eventIDs: readonly string[],
  edges: readonly ("start" | "end")[],
): Array<AegAudioPointerMarker & { initial: number }> {
  return eventIDs.flatMap(eventID => {
    const range = draftRangeForEvent(document, workspace, eventID);
    return edges.map(edge => ({ eventID, edge, initial: range[edge] }));
  });
}

function applyPointerMarkerValues(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  markers: readonly AegAudioPointerMarker[],
  value: number,
  trackedMarkers: readonly AegAudioPointerMarker[] = markers,
): void {
  const movingByEvent = new Map<string, AegAudioPointerMarker[]>();
  for (const marker of markers) {
    const moving = movingByEvent.get(marker.eventID) ?? [];
    moving.push(marker);
    movingByEvent.set(marker.eventID, moving);
  }

  for (const [eventID, moving] of movingByEvent) {
    const range = draftRangeForEvent(document, workspace, eventID);
    const movingStart = moving.some(marker => marker.edge === "start");
    const movingEnd = moving.some(marker => marker.edge === "end");
    if (movingStart && movingEnd) {
      setPointerDraftRangeForEvent(document, workspace, eventID, { start: value, end: value });
      continue;
    }

    const edge = movingStart ? "start" : "end";
    const crossed = edge === "start" ? value > range.end : value < range.start;
    if (crossed) {
      setPointerDraftRangeForEvent(document, workspace, eventID, edge === "start"
        ? { start: range.end, end: value }
        : { start: value, end: range.start });
      for (const marker of trackedMarkers) {
        if (marker.eventID === eventID) marker.edge = marker.edge === "start" ? "end" : "start";
      }
    } else if (edge === "start") {
      setPointerDraftRangeForEvent(document, workspace, eventID, { start: value, end: range.end });
    } else {
      setPointerDraftRangeForEvent(document, workspace, eventID, { start: range.start, end: value });
    }
  }
}

function closestGroupSnapOffset(
  values: readonly number[],
  workspace: AegAudioWorkspace,
  options: AegSnapSettings,
): number {
  const { enabled, distance, targets } = resolveSnapSettings(workspace, options);
  if (!enabled || distance <= 0) return 0;
  let bestOffset = 0;
  let bestDistance = Infinity;
  const groupEnd = Math.max(...values) + distance;
  const tolerance = typeof targets[0] === "object" ? snapTieTolerance : 0;
  for (const value of values) {
    const target = closestSnapTarget(value, targets, distance, groupEnd);
    if (target === null) continue;
    const offset = target - value;
    const absolute = Math.abs(offset);
    if (absolute >= bestDistance - tolerance) continue;
    bestOffset = offset;
    bestDistance = absolute;
  }
  return bestOffset;
}

/**
 * Mirror the fixed Aeg dialogue marker hit rules. The active row chooses a
 * near edge; far left clicks set selected starts and prepare the end drag;
 * right clicks set selected ends; Ctrl groups coincident visible markers and
 * Alt prepares a delta drag of both edges for the selected rows.
 */
export function beginAegAudioPointerGesture(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  options: AegAudioPointerDownOptions,
): AegAudioPointerDrag | null {
  const activeID = workspace.activeEventID;
  if (!activeID || !document.events.some(event => event.id === activeID)) return null;
  const selectedIDs = selectedTimingEventIDs(document, workspace, options.selectedEventIDs);
  const active = draftRangeForEvent(document, workspace, activeID);
  const makeDrag = (
    mode: AegAudioPointerDrag["mode"],
    markers: Array<AegAudioPointerMarker & { initial: number }>,
    trackedMarkers: Array<AegAudioPointerMarker & { initial: number }> = markers,
  ): AegAudioPointerDrag => ({ mode, clickTime: options.time, markers, trackedMarkers });
  const snapTargetsFor = (markers: readonly AegAudioPointerMarker[], mode: AegAudioPointerDrag["mode"]) =>
    options.getSnapTargets?.(markers, mode) ?? options.snapTargets;

  if (options.button === "right") {
    const lineMarkers = pointerMarkers(document, workspace, selectedIDs, ["start", "end"]);
    const markers = lineMarkers.filter(marker => marker.edge === "end");
    const drag = makeDrag("absolute", markers, lineMarkers);
    applyPointerMarkerValues(document, workspace, markers, Math.max(0, snapped(options.time, workspace, {
      targets: snapTargetsFor(markers, "absolute"), distance: options.snapDistance,
      enabled: options.snapEnabled, shiftKey: options.shiftKey,
    })), drag.trackedMarkers);
    return drag;
  }

  if (options.altKey) {
    const markers = pointerMarkers(document, workspace, selectedIDs, ["start", "end"]);
    return makeDrag("translate", markers, markers);
  }

  const edge = hitAegAudioBoundary(options.time, active, options.hitDistance);
  if (edge !== null) {
    let lineMarkers: Array<AegAudioPointerMarker & { initial: number }>;
    if (options.ctrlKey) {
      const coincidentTime = active[edge];
      const selected = new Set(selectedIDs);
      const eligible = document.events.filter(event => selected.has(event.id) || event.kind === "Dialogue");
      const eventIDs = eligible.map(event => event.id);
      lineMarkers = pointerMarkers(document, workspace, eventIDs, ["start", "end"]);
      let markers = lineMarkers.filter(marker => marker.initial === coincidentTime);
      if (!markers.some(marker => marker.eventID === activeID && marker.edge === edge)) {
        const fallback: AegAudioPointerMarker & { initial: number } = { eventID: activeID, edge, initial: active[edge] };
        markers = [...markers, fallback];
        lineMarkers.push(fallback);
      }
      const drag = makeDrag("absolute", markers, lineMarkers);
      if (edge === "start") {
        const value = Math.max(0, snapped(options.time, workspace, {
          targets: snapTargetsFor(markers, "absolute"), distance: options.snapDistance,
          enabled: options.snapEnabled, shiftKey: options.shiftKey,
        }));
        applyPointerMarkerValues(document, workspace, markers, value, drag.trackedMarkers);
      }
      return drag;
    }

    lineMarkers = pointerMarkers(document, workspace, [activeID], ["start", "end"]);
    const markers = lineMarkers.filter(marker => marker.edge === edge);
    const drag = makeDrag("absolute", markers, lineMarkers);
    if (edge === "start") {
      const value = Math.max(0, snapped(options.time, workspace, {
        targets: snapTargetsFor(markers, "absolute"), distance: options.snapDistance,
        enabled: options.snapEnabled, shiftKey: options.shiftKey,
      }));
      applyPointerMarkerValues(document, workspace, markers, value, drag.trackedMarkers);
    }
    return drag;
  }

  const lineMarkers = pointerMarkers(document, workspace, selectedIDs, ["start", "end"]);
  const starts = lineMarkers.filter(marker => marker.edge === "start");
  const dragMarkers = lineMarkers.filter(marker => marker.edge === (options.dragTiming === false ? "start" : "end"));
  const drag = makeDrag("absolute", dragMarkers, lineMarkers);
  const value = Math.max(0, snapped(options.time, workspace, {
    targets: snapTargetsFor(starts, "absolute"), distance: options.snapDistance,
    enabled: options.snapEnabled, shiftKey: options.shiftKey,
  }));
  applyPointerMarkerValues(document, workspace, starts, value, drag.trackedMarkers);
  return drag;
}

/** Apply one absolute edge drag or preserve the selected lines' offsets during Alt-drag. */
export function moveAegAudioPointerGesture(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  drag: AegAudioPointerDrag,
  options: AegAudioPointerMoveOptions,
): void {
  if (!drag.markers.length) return;
  const snap = { targets: options.snapTargets, distance: options.snapDistance, enabled: options.snapEnabled, shiftKey: options.shiftKey };
  if (drag.mode === "absolute") {
    const value = Math.max(0, snapped(options.time, workspace, {
      targets: options.getSnapTargets?.(drag.markers, drag.mode) ?? options.snapTargets,
      distance: options.snapDistance, enabled: options.snapEnabled, shiftKey: options.shiftKey,
    }));
    applyPointerMarkerValues(document, workspace, drag.markers, value, drag.trackedMarkers);
    return;
  }

  const startingEdges = drag.markers.filter(marker => marker.edge === "start").map(marker => marker.initial);
  const minimumStart = Math.min(...startingEdges);
  const delta = Math.max(options.time - drag.clickTime, -minimumStart);
  const snapTargets = options.getSnapTargets?.(drag.markers, drag.mode) ?? options.snapTargets;
  const offset = closestGroupSnapOffset(drag.markers.map(marker => marker.initial + delta), workspace,
    { ...snap, targets: snapTargets });
  // An off-media video midpoint may snap the leading edge; clip the translation as a group.
  const boundedOffset = typeof snapTargets?.[0] === "object" ? Math.max(offset, -minimumStart - delta) : offset;
  const nextByEvent = new Map<string, AegAudioRange>();
  for (const marker of drag.markers) {
    const range = nextByEvent.get(marker.eventID) ?? { ...draftRangeForEvent(document, workspace, marker.eventID) };
    range[marker.edge] = Math.max(0, marker.initial + delta + boundedOffset);
    nextByEvent.set(marker.eventID, range);
  }
  for (const [eventID, range] of nextByEvent) {
    setDraftRangeForEvent(document, workspace, eventID, range);
  }
}

/** 拖动到左右边缘时平移音频视窗；选区仍由调用方用新视窗继续更新。 */
export function scrollAegAudioViewport(
  workspace: AegAudioWorkspace,
  visible: AegAudioRange,
  mediaDuration: number,
  direction: -1 | 1,
  bounds?: AegAudioRange,
): AegAudioRange {
  const scope = audioViewportBounds(mediaDuration, bounds);
  const current = clampAudioViewport(visible, scope);
  const span = current.duration;
  const maximumStart = scope.end - span;
  const start = Math.round(Math.min(maximumStart,
    Math.max(scope.start, current.start + direction * span * .05)) * 1e6) / 1e6;
  workspace.viewportStart = start;
  workspace.viewportDuration = span;
  return { start, end: start + span };
}

/** Pan only when the absolute dragged marker leaves the view, matching Aeg's 5% reveal margin. */
export function revealAegAudioMarker(
  workspace: AegAudioWorkspace,
  visible: AegAudioRange,
  mediaDuration: number,
  markerTime: number,
  bounds?: AegAudioRange,
): AegAudioRange {
  const scope = audioViewportBounds(mediaDuration, bounds);
  const current = clampAudioViewport(visible, scope);
  if (!Number.isFinite(markerTime) || markerTime < scope.start || markerTime >= scope.end)
    return { start: current.start, end: current.end };
  const span = current.duration;
  if (markerTime < current.start) {
    return scrollAegAudioViewportTo(workspace, current, mediaDuration, markerTime - span * .05, scope);
  }
  if (markerTime >= current.end) {
    return scrollAegAudioViewportTo(workspace, current, mediaDuration, markerTime - span * .95, scope);
  }
  return { start: current.start, end: current.end };
}

/** Aeg scrolls toward the first marker in the active pointer group. */
export function revealAegAudioDragMarker(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  drag: AegAudioPointerDrag,
  visible: AegAudioRange,
  mediaDuration: number,
  bounds?: AegAudioRange,
): AegAudioRange {
  const primaryMarker = drag.markers[0];
  if (!primaryMarker) return visible;
  const range = draftRangeForEvent(document, workspace, primaryMarker.eventID);
  return revealAegAudioMarker(workspace, visible, mediaDuration, range[primaryMarker.edge], bounds);
}

/** Edge auto-pan follows the first active drag marker, even when the pointer itself remains in the canvas. */
export function isAegAudioDragMarkerOutsideViewport(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  drag: AegAudioPointerDrag,
  visible: AegAudioRange,
  bounds?: AegAudioRange,
): boolean {
  const primaryMarker = drag.markers[0];
  if (!primaryMarker) return false;
  const range = draftRangeForEvent(document, workspace, primaryMarker.eventID);
  const time = range[primaryMarker.edge];
  return Number.isFinite(time) && (!bounds || (time >= bounds.start && time < bounds.end))
    && (time < visible.start || time >= visible.end);
}

function formatAudioRulerLabel(time: number, scaleIndex: number, state: { hour: number; minute: number }): string {
  const hour = Math.floor(time / 3600);
  const minute = Math.floor(time / 60) % 60;
  const second = time - hour * 3600 - minute * 60;
  let label = "";
  if (hour !== state.hour) {
    label = `${hour}:${String(minute).padStart(2, "0")}:`;
    state.hour = hour;
    state.minute = minute;
  } else if (minute !== state.minute) {
    label = `${minute}:`;
    state.minute = minute;
  }
  if (scaleIndex >= 2) label += String(Math.floor(second)).padStart(2, "0");
  else if (scaleIndex === 1) label += second.toFixed(1).padStart(4, "0");
  else label += second.toFixed(2).padStart(5, "0");
  return label;
}

/** Match AudioDisplayTimeline's scale units, major marks, labels, and overlap suppression. */
export function timeRulerTicks(
  range: AegAudioRange,
  width: number,
  horizontalZoomFactor: number,
  totalDurationSeconds = range.end,
): AegTimeRulerTick[] {
  const duration = Math.max(minimumDuration, range.end - range.start);
  const pixelsPerSecond = aegAudioPixelsPerSecond(horizontalZoomFactor);
  let scaleIndex: number;
  if (pixelsPerSecond > 3000) scaleIndex = 0;
  else if (pixelsPerSecond > 300) scaleIndex = 1;
  else if (pixelsPerSecond > 30) scaleIndex = 2;
  else if (pixelsPerSecond > 3) scaleIndex = 3;
  else if (pixelsPerSecond > 1 / 3) scaleIndex = 4;
  else if (pixelsPerSecond > 1 / 9) scaleIndex = 5;
  else if (pixelsPerSecond > 1 / 90) scaleIndex = 6;
  else scaleIndex = 7;
  const stepSeconds = [0.001, 0.01, 0.1, 1, 10, 60, 600, 3600][scaleIndex];
  const majorModulo = [10, 10, 10, 10, 6, 10, 6, 10][scaleIndex];
  const first = Math.ceil((range.start - 1e-9) / stepSeconds);
  const last = Math.floor((range.end + 1e-9) / stepSeconds);
  const ticks: AegTimeRulerTick[] = [];
  let lastTextRight = -1;
  const labelState = { hour: totalDurationSeconds * 1000 < 3600 ? 0 : -1, minute: -1 };
  for (let mark = first; mark <= last && ticks.length < 100_000; mark++) {
    const time = Math.max(0, Math.round(mark * stepSeconds * 1000) / 1000);
    const major = mark % majorModulo === 0;
    let label = "";
    if (major) {
      const left = (time - range.start) / duration * Math.max(1, width);
      if (left > lastTextRight) {
        label = formatAudioRulerLabel(time, scaleIndex, labelState);
        lastTextRight = left + label.length * 6;
      }
    }
    ticks.push({ time, label, major });
  }
  return ticks;
}

/** Rebuild the clean draft and baseline from the current active Event after a reset boundary. */
function resetAegAudioDraftFromDocument(document: SharedSubtitleDocument, workspace: AegAudioWorkspace): void {
  workspace.draft = rangeOf(document.events.find(event => event.id === workspace.activeEventID));
  workspace.pairedTimeSyncEventIDs.clear();
  workspace.draftByEventID.clear();
  workspace.draftBaselineByEventID.clear();
  const active = workspace.activeEventID
    ? document.events.find(event => event.id === workspace.activeEventID)
    : undefined;
  if (active) workspace.draftBaselineByEventID.set(active.id, { event: active, start: active.fields.start, end: active.fields.end });
}

/** 取消永远从当前 Event 重读，因此已提交过的时间不会被旧草稿覆盖。 */
export function cancelAegAudioDraft(document: SharedSubtitleDocument, workspace: AegAudioWorkspace): void {
  resetAegAudioDraftFromDocument(document, workspace);
}

function audioDraftTargets(workspace: AegAudioWorkspace): string[] {
  return [...new Set([
    ...workspace.draftByEventID.keys(),
    ...(workspace.activeEventID ? [workspace.activeEventID] : []),
  ])];
}

function indexAudioDraftDocument(document: SharedSubtitleDocument): {
  eventsByID: Map<string, SharedAssEvent[]>;
  eventOrderCounts: Map<string, number>;
} {
  const eventsByID = new Map<string, SharedAssEvent[]>();
  for (const event of document.events) {
    const matches = eventsByID.get(event.id) ?? [];
    matches.push(event);
    eventsByID.set(event.id, matches);
  }
  const eventOrderCounts = new Map<string, number>();
  for (const eventID of document.eventOrder) {
    eventOrderCounts.set(eventID, (eventOrderCounts.get(eventID) ?? 0) + 1);
  }
  return { eventsByID, eventOrderCounts };
}

/** Rebase a clean active draft after another editor commits its time, preserving genuinely edited stale drafts. */
export function rebaseAegAudioActiveDraftIfUnchanged(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
): boolean {
  const eventID = workspace.activeEventID;
  if (!eventID) return false;
  const { eventsByID, eventOrderCounts } = indexAudioDraftDocument(document);
  const matches = eventsByID.get(eventID) ?? [];
  const event = matches[0];
  const baseline = workspace.draftBaselineByEventID.get(eventID);
  if (matches.length !== 1 || eventOrderCounts.get(eventID) !== 1 || !event || !baseline
    || event !== baseline.event
    || formatAegAssTime(workspace.draft.start) !== baseline.start
    || formatAegAssTime(workspace.draft.end) !== baseline.end
    || (event.fields.start === baseline.start && event.fields.end === baseline.end)) return false;
  workspace.draft = rangeOf(event);
  workspace.draftBaselineByEventID.set(eventID, { event, start: event.fields.start, end: event.fields.end });
  return true;
}

/** 音频命令与按钮共用这项判断；失效草稿也保留为待处理，不能静默变成无改动。 */
export function hasAegAudioDraftChanges(document: SharedSubtitleDocument, workspace: AegAudioWorkspace): boolean {
  const { eventsByID, eventOrderCounts } = indexAudioDraftDocument(document);
  for (const eventID of audioDraftTargets(workspace)) {
    const matches = eventsByID.get(eventID) ?? [];
    const event = matches[0];
    const baseline = workspace.draftBaselineByEventID.get(eventID);
    const draft = eventID === workspace.activeEventID ? workspace.draft : workspace.draftByEventID.get(eventID);
    if (matches.length !== 1 || eventOrderCounts.get(eventID) !== 1 || !event || !baseline || event !== baseline.event || event.fields.start !== baseline.start
      || event.fields.end !== baseline.end || !draft) return true;
    const baselineRange = rangeOf(event);
    if (draft.start === baselineRange.start && draft.end === baselineRange.end) continue;
    if (baseline.start !== formatAegAssTime(draft.start) || baseline.end !== formatAegAssTime(draft.end)) return true;
  }
  return false;
}

/** 提交前一次性验证目标身份、可见范围和原始时间基准。失败时不写文档或历史。 */
export function prepareAegAudioDraftCommit(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
): AegAudioDraftCommitPreparation {
  const targetIDs = audioDraftTargets(workspace);
  const { eventsByID, eventOrderCounts } = indexAudioDraftDocument(document);
  const updates: AegAudioDraftCommitUpdate[] = [];
  for (const eventID of targetIDs) {
    const matches = eventsByID.get(eventID) ?? [];
    const event = matches[0];
    const baseline = workspace.draftBaselineByEventID.get(eventID);
    const draft = eventID === workspace.activeEventID ? workspace.draft : workspace.draftByEventID.get(eventID);
    const orderCount = eventOrderCounts.get(eventID) ?? 0;
    if (matches.length !== 1 || orderCount !== 1 || !event || !baseline || event !== baseline.event) {
      return { ok: false, message: "音频时间草稿中的目标 Event 已删除或替换，请取消后重新选择。" };
    }
    if (!aegAudioEventIsVisible(event, workspace.editingRange, workspace.visibleEventIDs)) {
      return { ok: false, message: "音频时间草稿中的目标 Event 已离开当前编辑范围，请取消后重新选择。" };
    }
    if (event.fields.start !== baseline.start || event.fields.end !== baseline.end) {
      return { ok: false, message: "目标 Event 的时间已被其他编辑修改，音频草稿未提交；请取消后重新选择。" };
    }
    if (!draft || !Number.isFinite(draft.start) || !Number.isFinite(draft.end) || draft.start > draft.end) {
      return { ok: false, message: "音频时间草稿无效，未提交任何更改。" };
    }
    const start = formatAegAssTime(draft.start);
    const end = formatAegAssTime(draft.end);
    const baselineRange = rangeOf(event);
    if (draft.start === baselineRange.start && draft.end === baselineRange.end) continue;
    if (start === baseline.start && end === baseline.end) continue;
    updates.push({ eventID, start, end });
  }
  return { ok: true, document, updates };
}

/** 只应用完整预检生成的更新计划；每个 Event 只改时间字段，保留其余 ASS 数据。 */
export function applyAegAudioDraft(
  document: SharedSubtitleDocument,
  workspace: AegAudioWorkspace,
  preparation: AegAudioDraftCommitPreparation = prepareAegAudioDraftCommit(document, workspace),
): SharedAssEvent[] {
  if (!preparation.ok || preparation.document !== document) return [];
  const changed = preparation.updates.map(update => updateAssEvent(document, update.eventID, {
    fields: { start: update.start, end: update.end },
  }));
  resetAegAudioDraftFromDocument(document, workspace);
  return changed;
}

/** 前后行切换按 ASS 字幕表顺序进行，不按时间重排。 */
export function moveAegAudioWorkspace(document: SharedSubtitleDocument, workspace: AegAudioWorkspace, delta: number): SharedAssEvent | null {
  const events = aegAudioEventsInRange(document, workspace.editingRange, workspace.visibleEventIDs);
  if (!events.length) return null;
  const previous = events.findIndex(event => event.id === workspace.activeEventID);
  const index = previous < 0
    ? (delta < 0 ? events.length - 1 : 0)
    : Math.max(0, Math.min(events.length - 1, previous + delta));
  const event = events[index];
  if (previous === index) return event;
  workspace.activeEventID = event.id;
  resetAegAudioDraftFromDocument(document, workspace);
  workspace.viewportStart = null;
  workspace.viewportDuration = null;
  return event;
}
