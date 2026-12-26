import { formatAegAssTime } from "./aegWorkspace.ts";
import { aegTimePasteValue, normalizeAegTimeValue } from "./aegEventFields.ts";
import { exportAssDocument, updateAssEvent, type SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import type { AegCommandHandlerRegistration, AegCommandID } from "./aegCommands.ts";

export type AegShiftUnit = "time" | "frames";
export type AegShiftDirection = "forward" | "backward";
export type AegShiftScope = "all" | "selected" | "onward";
export type AegShiftFields = "both" | "start" | "end";

export interface AegShiftTimesPreferences {
  unit: AegShiftUnit;
  amount: string;
  frameAmount: string;
  direction: AegShiftDirection;
  scope: AegShiftScope;
  fields: AegShiftFields;
}

export interface AegShiftTimesOptions extends AegShiftTimesPreferences { }

export interface AegShiftSelectionBlock { start: number; end: number; }

export interface AegShiftHistoryEntry {
  filename: string;
  unit: AegShiftUnit;
  amount: string;
  direction: AegShiftDirection;
  fields: AegShiftFields;
  scope: AegShiftScope;
  selectionBlocks: AegShiftSelectionBlock[];
}

export interface AegShiftLinkedSegment {
  t0: number;
  t1: number;
  ass_event_ids?: Partial<Record<"ja" | "zh", string>>;
}

export interface AegShiftEventUpdate {
  eventID: string;
  start?: string;
  end?: string;
}

export interface AegShiftSegmentUpdate {
  segment: AegShiftLinkedSegment;
  t0: number;
  t1: number;
}

export interface AegShiftTimesPlan {
  noOp: boolean;
  targetEventIDs: string[];
  selectionBlocks: AegShiftSelectionBlock[];
  updates: AegShiftEventUpdate[];
  segmentUpdates: AegShiftSegmentUpdate[];
}

export interface AegShiftTimesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export const aegShiftTimesPreferences: Readonly<AegShiftTimesPreferences> = Object.freeze({
  unit: "time",
  amount: "0:00:00.00",
  frameAmount: "0",
  direction: "backward",
  scope: "all",
  fields: "both",
});

const PREFERENCES_KEY = "nonoka.aeg.shift-times.preferences.v1";
const HISTORY_KEY = "nonoka.aeg.shift-times.history.v1";
const HISTORY_LIMIT = 50;
const ASS_TIME_MAX_MS = 10 * 60 * 60 * 1000 - 6;
const ASS_TIME_MAX_CENTISECONDS_MS = 9 * 60 * 60 * 1000 + 59 * 60 * 1000 + 59 * 1000 + 990;
const FRAME_RATE_DENOMINATOR = 1_000_000_000n;
const FRAME_INT_MIN = -2_147_483_647;
const FRAME_INT_MAX = 2_147_483_647;

const isUnit = (value: unknown): value is AegShiftUnit => value === "time" || value === "frames";
const isDirection = (value: unknown): value is AegShiftDirection => value === "forward" || value === "backward";
const isScope = (value: unknown): value is AegShiftScope => value === "all" || value === "selected" || value === "onward";
const isFields = (value: unknown): value is AegShiftFields => value === "both" || value === "start" || value === "end";

function browserStorage(): AegShiftTimesStorage | undefined {
  try { return typeof globalThis.localStorage === "undefined" ? undefined : globalThis.localStorage; }
  catch { return undefined; }
}

function normalizePreferences(value: unknown): AegShiftTimesPreferences {
  if (!value || typeof value !== "object") return { ...aegShiftTimesPreferences };
  const candidate = value as Partial<AegShiftTimesPreferences>;
  const amount = typeof candidate.amount === "string" ? normalizeAegTimeValue(candidate.amount) : null;
  return {
    unit: isUnit(candidate.unit) ? candidate.unit : aegShiftTimesPreferences.unit,
    amount: amount ?? aegShiftTimesPreferences.amount,
    // The source text control accepts ordinary text; invalid prior values remain visible and are
    // rejected at Apply, instead of silently converting the user's frame count.
    frameAmount: typeof candidate.frameAmount === "string" ? candidate.frameAmount : aegShiftTimesPreferences.frameAmount,
    direction: isDirection(candidate.direction) ? candidate.direction : aegShiftTimesPreferences.direction,
    scope: isScope(candidate.scope) ? candidate.scope : aegShiftTimesPreferences.scope,
    fields: isFields(candidate.fields) ? candidate.fields : aegShiftTimesPreferences.fields,
  };
}

function parseStoredHistory(value: unknown): AegShiftHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const entry = item as Partial<AegShiftHistoryEntry>;
    if (typeof entry.filename !== "string" || !isUnit(entry.unit) || typeof entry.amount !== "string"
      || !isDirection(entry.direction) || !isFields(entry.fields) || !isScope(entry.scope)) return [];
    const selectionBlocks = Array.isArray(entry.selectionBlocks)
      ? entry.selectionBlocks.filter((block): block is AegShiftSelectionBlock => !!block
        && Number.isSafeInteger((block as AegShiftSelectionBlock).start)
        && Number.isSafeInteger((block as AegShiftSelectionBlock).end)
        && (block as AegShiftSelectionBlock).start > 0
        && (block as AegShiftSelectionBlock).end >= (block as AegShiftSelectionBlock).start)
        .map(block => ({ start: block.start, end: block.end }))
      : [];
    return [{
      filename: entry.filename, unit: entry.unit, amount: entry.amount,
      direction: entry.direction, fields: entry.fields, scope: entry.scope, selectionBlocks,
    }];
  }).slice(0, HISTORY_LIMIT);
}

export function createAegShiftTimesWorkflow(storage = browserStorage()) {
  let preferences = { ...aegShiftTimesPreferences };
  let history: AegShiftHistoryEntry[] = [];
  if (storage) {
    try {
      const raw = storage.getItem(PREFERENCES_KEY);
      if (raw) preferences = normalizePreferences(JSON.parse(raw));
    } catch { /* A malformed preference file falls back to the source defaults. */ }
    try {
      const raw = storage.getItem(HISTORY_KEY);
      if (raw) history = parseStoredHistory(JSON.parse(raw));
    } catch { /* A malformed history file starts empty and can be replaced by the next run. */ }
  }

  return {
    getPreferences: () => ({ ...preferences }),
    getHistory: () => history.map(entry => ({ ...entry, selectionBlocks: entry.selectionBlocks.map(block => ({ ...block })) })),
    savePreferences(value: AegShiftTimesPreferences): boolean {
      preferences = normalizePreferences(value);
      if (!storage) return true;
      try {
        storage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
        return true;
      } catch { return false; }
    },
    saveHistory(value: AegShiftHistoryEntry): boolean {
      history = [{ ...value, selectionBlocks: value.selectionBlocks.map(block => ({ ...block })) }, ...history].slice(0, HISTORY_LIMIT);
      if (!storage) return true;
      try {
        storage.setItem(HISTORY_KEY, JSON.stringify(history));
        return true;
      } catch { return false; }
    },
    clearHistory(): boolean {
      history = [];
      if (!storage) return true;
      try {
        if (storage.removeItem) storage.removeItem(HISTORY_KEY);
        else storage.setItem(HISTORY_KEY, "[]");
        return true;
      } catch { return false; }
    },
  };
}

export function loadAegShiftHistoryPreferences(
  current: AegShiftTimesPreferences,
  entry: AegShiftHistoryEntry,
  availability: { hasSelection: boolean; hasFrameTable: boolean },
): AegShiftTimesPreferences {
  const requestedScope = entry.scope;
  const scope = !availability.hasSelection && requestedScope !== "all" ? "all" : requestedScope;
  return {
    ...current,
    unit: entry.unit === "frames" && !availability.hasFrameTable ? current.unit : entry.unit,
    amount: entry.unit === "time" ? entry.amount : current.amount,
    frameAmount: entry.unit === "frames" ? entry.amount : current.frameAmount,
    direction: entry.direction,
    scope,
    fields: entry.fields,
  };
}

export function aegShiftHistoryLabel(entry: AegShiftHistoryEntry): string {
  const amount = entry.unit === "frames" ? `${entry.amount} 帧` : entry.amount;
  const direction = entry.direction === "backward" ? "提前" : "延后";
  const fields = entry.fields === "both" ? "起始+结束" : entry.fields === "start" ? "起始" : "结束";
  const selected = entry.selectionBlocks.map(block => block.start === block.end
    ? String(block.start) : `${block.start}-${block.end}`).join(";");
  const scope = entry.scope === "all" ? "全部行"
    : entry.scope === "onward" ? `从第 ${entry.selectionBlocks[0]?.start ?? "?"} 行向后`
      : `所选 ${selected || "行"}`;
  return `${entry.filename || "未保存"} · ${amount} ${direction} · ${fields} · ${scope}`;
}

function roundAssTimeMs(value: number): number {
  const clamped = Math.max(0, Math.min(ASS_TIME_MAX_MS, Math.trunc(value)));
  return Math.min(ASS_TIME_MAX_CENTISECONDS_MS, Math.floor((clamped + 5) / 10) * 10);
}

function parseAssEventTime(value: string | undefined, eventID: string, field: "Start" | "End"): number {
  const match = /^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/.exec(value?.trim() ?? "");
  if (!match) throw new Error(`第 ${eventID} 行的 ${field} 时间无效，无法平移`);
  const [, hours, minutes, seconds, fraction = ""] = match;
  const milliseconds = Number(hours) * 3_600_000 + Number(minutes) * 60_000 + Number(seconds) * 1000
    + Number((fraction.slice(0, 3).padEnd(3, "0")) || "0");
  if (!Number.isSafeInteger(milliseconds)) throw new Error(`第 ${eventID} 行的 ${field} 时间超出可用范围`);
  return roundAssTimeMs(milliseconds);
}

function parseInputTime(value: string): number {
  const normalized = normalizeAegTimeValue(value);
  if (normalized === null || !aegTimePasteValue(normalized)) throw new Error("时间格式应为 h:mm:ss.cs");
  const match = /^(\d+):(\d{2}):(\d{2})\.(\d{2})$/.exec(normalized)!;
  return Number(match[1]) * 3_600_000 + Number(match[2]) * 60_000 + Number(match[3]) * 1000 + Number(match[4]) * 10;
}

interface AegShiftFrameClock {
  timecodes: number[];
  numerator: bigint;
  denominator: bigint;
  last: bigint;
}

function createFrameClock(frameTimes: readonly number[] | null): AegShiftFrameClock | null {
  if (!frameTimes || frameTimes.length < 2
    || frameTimes.some((time, index) => !Number.isFinite(time) || (index > 0 && time < frameTimes[index - 1]))) return null;
  const firstMs = Math.round(frameTimes[0] * 1000);
  const timecodes = frameTimes.map(time => Math.round(time * 1000) - firstMs);
  const finalTime = timecodes.at(-1)!;
  if (finalTime <= 0) return null;
  const numerator = BigInt(timecodes.length - 1) * FRAME_RATE_DENOMINATOR * 1000n / BigInt(finalTime);
  if (numerator <= 0n) return null;
  return {
    timecodes,
    numerator,
    denominator: FRAME_RATE_DENOMINATOR,
    last: BigInt(timecodes.length - 1) * FRAME_RATE_DENOMINATOR * 1000n,
  };
}

export function aegShiftFrameTableAvailable(frameTimes: readonly number[] | null): boolean {
  return createFrameClock(frameTimes) !== null;
}

function frameAtTimeExact(clock: AegShiftFrameClock, milliseconds: number): number {
  const ms = BigInt(milliseconds);
  if (milliseconds < 0) {
    // f437ba4 Framerate::FrameAtTime rounds the negative frame coordinate down by
    // subtracting 999 after converting through the stored rational rate.
    return Number((ms * clock.numerator / clock.denominator - 999n) / 1000n);
  }
  const lastTime = clock.timecodes.at(-1)!;
  if (milliseconds > lastTime) {
    const numerator = (ms + 1n) * clock.numerator - clock.last - clock.numerator / 2n
      + (1000n * clock.denominator - 1n);
    return Number(numerator / (1000n * clock.denominator) + BigInt(clock.timecodes.length - 2));
  }
  let low = 0;
  let high = clock.timecodes.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (clock.timecodes[middle] <= milliseconds) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

function frameAtTime(clock: AegShiftFrameClock, milliseconds: number, edge: "start" | "end"): number {
  const frame = frameAtTimeExact(clock, milliseconds - 1);
  return edge === "start" ? frame + 1 : frame;
}

function timeAtFrameExact(clock: AegShiftFrameClock, frame: number): number {
  const frameNumber = BigInt(frame);
  if (frame < 0) return Number(frameNumber * clock.denominator * 1000n / clock.numerator);
  if (frame >= clock.timecodes.length) {
    const framesPastEnd = frameNumber - BigInt(clock.timecodes.length) + 1n;
    return Number((framesPastEnd * 1000n * clock.denominator + clock.last + clock.numerator / 2n) / clock.numerator);
  }
  return clock.timecodes[frame];
}

function timeAtFrame(clock: AegShiftFrameClock, frame: number, edge: "start" | "end"): number {
  if (edge === "start") {
    const previous = timeAtFrameExact(clock, frame - 1);
    const current = timeAtFrameExact(clock, frame);
    return previous + Math.floor((current - previous + 1) / 2);
  }
  const current = timeAtFrameExact(clock, frame);
  const next = timeAtFrameExact(clock, frame + 1);
  return current + Math.floor((next - current + 1) / 2);
}

function parseFrameAmount(value: string): number {
  if (!/^-?\d+$/.test(value.trim())) throw new Error("帧数必须是整数");
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < FRAME_INT_MIN || amount > FRAME_INT_MAX)
    throw new Error("帧数超出可用范围");
  return amount;
}

function clampFrameIndex(frame: number): number {
  if (!Number.isSafeInteger(frame) || frame < FRAME_INT_MIN || frame > FRAME_INT_MAX)
    throw new Error("平移后的帧位置超出可用范围");
  return frame;
}

function makeSelectionBlocks(eventOrder: readonly string[], selectedEventIDs: ReadonlySet<string>): AegShiftSelectionBlock[] {
  const blocks: AegShiftSelectionBlock[] = [];
  let start = 0;
  let last = 0;
  eventOrder.forEach((eventID, index) => {
    if (!selectedEventIDs.has(eventID)) return;
    const row = index + 1;
    if (!start) start = row;
    else if (row !== last + 1) {
      blocks.push({ start, end: last });
      start = row;
    }
    last = row;
  });
  if (start) blocks.push({ start, end: last });
  return blocks;
}

function effectiveTargets(
  eventOrder: readonly string[],
  selectedEventIDs: ReadonlySet<string>,
  scope: AegShiftScope,
): string[] {
  const selectedPositions = eventOrder.flatMap((eventID, index) => selectedEventIDs.has(eventID) ? [index] : []);
  if (scope !== "all" && selectedEventIDs.size === 0) scope = "all";
  if (scope === "all") return [...eventOrder];
  if (!selectedPositions.length) return [];
  if (scope === "selected") return selectedPositions.map(index => eventOrder[index]);
  return eventOrder.slice(selectedPositions[0]);
}

function validSegmentEventIDs(
  segment: AegShiftLinkedSegment,
  isKnownEvent: (eventID: string) => boolean,
): string[] {
  return [...new Set(Object.values(segment.ass_event_ids ?? {}).filter(
    (id): id is string => !!id && isKnownEvent(id),
  ))];
}

function linkedEventIDs(
  targetEventIDs: readonly string[],
  segments: readonly AegShiftLinkedSegment[],
  eventIDs: ReadonlySet<string>,
): Set<string> {
  const result = new Set(targetEventIDs);
  let grew = true;
  while (grew) {
    grew = false;
    for (const segment of segments) {
      const links = validSegmentEventIDs(segment, id => eventIDs.has(id));
      if (!links.some(id => result.has(id))) continue;
      for (const id of links) {
        if (result.has(id)) continue;
        result.add(id);
        grew = true;
      }
    }
  }
  return result;
}

export function createAegShiftTimesPlan(
  document: SharedSubtitleDocument,
  linkedSegments: readonly AegShiftLinkedSegment[],
  selectedEventIDs: ReadonlySet<string>,
  options: AegShiftTimesOptions,
  frameTimes: readonly number[] | null,
): AegShiftTimesPlan {
  if (!isUnit(options.unit) || !isDirection(options.direction) || !isScope(options.scope) || !isFields(options.fields))
    throw new Error("平移选项无效");

  let timeAmount = 0;
  let frameAmount = 0;
  let frameClock: AegShiftFrameClock | null = null;
  if (options.unit === "time") {
    timeAmount = parseInputTime(options.amount);
    if (timeAmount === 0) return { noOp: true, targetEventIDs: [], selectionBlocks: [], updates: [], segmentUpdates: [] };
  } else {
    frameAmount = parseFrameAmount(options.frameAmount);
    frameClock = createFrameClock(frameTimes);
    if (!frameClock) throw new Error("当前没有可用的视频帧时间表，无法按帧平移");
  }
  const signedAmount = options.direction === "backward" ? -1 : 1;
  const orderedIDs = [...document.eventOrder];
  const eventByID = new Map(document.events.map(event => [event.id, event]));
  if (new Set(orderedIDs).size !== orderedIDs.length || orderedIDs.some(id => !eventByID.has(id)))
    throw new Error("ASS 事件顺序无效，无法安全平移");

  const selectionBlocks = makeSelectionBlocks(orderedIDs, selectedEventIDs);
  const originalTargets = effectiveTargets(orderedIDs, selectedEventIDs, options.scope);
  const expandedIDs = linkedEventIDs(originalTargets, linkedSegments, new Set(orderedIDs));
  const targetIDs = orderedIDs.filter(id => expandedIDs.has(id));
  const targetSet = new Set(targetIDs);
  const touchedSegments = [...new Set(linkedSegments)].filter(segment =>
    Object.values(segment.ass_event_ids ?? {}).some(id => !!id && targetSet.has(id)));
  const originalTimes = new Map<string, { start: number; end: number }>();
  const getTimes = (id: string) => {
    const existing = originalTimes.get(id);
    if (existing) return existing;
    const event = eventByID.get(id);
    if (!event) throw new Error("双语关联事件不存在，无法安全平移");
    const times = {
      start: parseAssEventTime(event.fields.start, id, "Start"),
      end: parseAssEventTime(event.fields.end, id, "End"),
    };
    originalTimes.set(id, times);
    return times;
  };

  for (const segment of touchedSegments) {
    const links = validSegmentEventIDs(segment, id => eventByID.has(id));
    if (links.length < 2) continue;
    const first = getTimes(links[0]);
    if (links.slice(1).some(id => {
      const other = getTimes(id);
      return other.start !== first.start || other.end !== first.end;
    })) throw new Error("双语关联事件时间不一致，无法安全平移");
  }

  const nextTimes = new Map<string, { start: number; end: number }>();
  const updates = targetIDs.map(eventID => {
    const times = getTimes(eventID);
    const shift = (initial: number, edge: "start" | "end") => {
      if (options.unit === "time") return roundAssTimeMs(initial + signedAmount * timeAmount);
      const initialFrame = frameAtTime(frameClock!, initial, edge);
      const targetFrame = clampFrameIndex(initialFrame + signedAmount * frameAmount);
      return roundAssTimeMs(timeAtFrame(frameClock!, targetFrame, edge));
    };
    const start = options.fields === "end" ? times.start : shift(times.start, "start");
    const end = options.fields === "start" ? times.end : shift(times.end, "end");
    nextTimes.set(eventID, { start, end });
    return {
      eventID,
      ...(options.fields !== "end" ? { start: formatAegAssTime(start / 1000) } : {}),
      ...(options.fields !== "start" ? { end: formatAegAssTime(end / 1000) } : {}),
    };
  });

  const segmentUpdates = touchedSegments.map(segment => {
    const links = validSegmentEventIDs(segment, id => targetSet.has(id));
    const next = links.map(id => nextTimes.get(id)).find((times): times is { start: number; end: number } => !!times);
    if (!next) throw new Error("双语关联事件没有可用的时间计划");
    if (links.some(id => {
      const times = nextTimes.get(id);
      return !times || times.start !== next.start || times.end !== next.end;
    })) throw new Error("双语关联事件平移结果不一致，无法安全提交");
    return { segment, t0: next.start / 1000, t1: next.end / 1000 };
  });

  return { noOp: false, targetEventIDs: targetIDs, selectionBlocks, updates, segmentUpdates };
}

export function applyAegShiftPlan(document: SharedSubtitleDocument, plan: AegShiftTimesPlan): void {
  if (plan.noOp) return;
  for (const update of plan.updates) {
    const fields: Record<string, string> = {};
    if (update.start !== undefined) fields.start = update.start;
    if (update.end !== undefined) fields.end = update.end;
    updateAssEvent(document, update.eventID, { fields });
  }
  for (const update of plan.segmentUpdates) {
    update.segment.t0 = update.t0;
    update.segment.t1 = update.t1;
  }
}

/** Validate the ASS write, create one undo boundary, apply the plan, then notify timing-workspace consumers. */
export function commitAegShiftTimesPlan(
  document: SharedSubtitleDocument,
  plan: AegShiftTimesPlan,
  recordHistory: () => void,
  afterCommit: () => void = () => {},
): boolean {
  if (plan.noOp) return false;
  const probe = structuredClone(document);
  applyAegShiftPlan(probe, { ...plan, segmentUpdates: [] });
  exportAssDocument(probe);
  recordHistory();
  applyAegShiftPlan(document, plan);
  afterCommit();
  return true;
}

export function makeAegShiftHistoryEntry(
  filename: string,
  options: AegShiftTimesOptions,
  plan: AegShiftTimesPlan,
): AegShiftHistoryEntry {
  const amount = options.unit === "time" ? normalizeAegTimeValue(options.amount) : options.frameAmount.trim();
  if (amount === null) throw new Error("无法保存无效的平移输入");
  return {
    filename,
    unit: options.unit,
    amount,
    direction: options.direction,
    fields: options.fields,
    scope: options.scope,
    selectionBlocks: plan.selectionBlocks.map(block => ({ ...block })),
  };
}

export function aegShiftTimesCommandRegistration(
  openDialog: () => void,
  enabled: () => boolean,
): AegCommandHandlerRegistration {
  return { execute: openDialog, enabled };
}

export function registerAegShiftTimesCommand(
  register: (id: AegCommandID, handler: AegCommandHandlerRegistration) => () => void,
  openDialog: () => void,
  enabled: () => boolean,
): () => void {
  return register("time/shift", aegShiftTimesCommandRegistration(openDialog, enabled));
}
