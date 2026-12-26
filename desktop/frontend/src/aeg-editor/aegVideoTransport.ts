import type { AegCommandHandlerRegistration, AegCommandID } from "./aegCommands.ts";

/** Frame-index helpers for the Aeg video slider and transport commands. */

type AegVideoTransportCommandID = Extract<AegCommandID,
  | "video/play" | "video/play/line" | "video/stop"
  | "video/focus_seek"
  | "video/frame/prev" | "video/frame/next"
  | "video/frame/prev/keyframe" | "video/frame/next/keyframe">;
type AegVideoLineJumpCommandID = Extract<AegCommandID, "video/jump/start" | "video/jump/end">;

export interface AegVideoFrameWindow {
  startIndex: number;
  endIndexExclusive: number;
  startTime: number;
  endTime: number;
  finalTime: number;
}

export interface AegVideoFrameBounds {
  frameIndex: number;
  startMs: number;
  endMs: number;
  physicalStartMs: number;
  physicalEndMs: number;
}

export const AEG_VIDEO_SLIDER_GRID_NAVIGATION_KEYS = [
  "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End",
] as const;
const gridNavigationKeySet = new Set<string>(AEG_VIDEO_SLIDER_GRID_NAVIGATION_KEYS);

export type AegVideoSliderKeyDisposition = "handled" | "forward-to-grid" | "bubble";

/** A matching Video shortcut takes precedence over the slider's grid-key forwarding. */
export function aegVideoSliderKeyDisposition(key: string, shortcutHandled: boolean): AegVideoSliderKeyDisposition {
  if (shortcutHandled) return "handled";
  return gridNavigationKeySet.has(key) ? "forward-to-grid" : "bubble";
}

export type AegVideoSliderGridKeyEvent = Pick<KeyboardEvent,
  "key" | "code" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey" | "repeat">;

export interface AegVideoTransportActions {
  play(): void;
  playLine(): void;
  stop(): void;
  focusSeek(): void;
  previousFrame(): void;
  nextFrame(): void;
  previousKeyframe(): void;
  nextKeyframe(): void;
}

/** Transport availability follows media readiness and the asynchronous frame table. */
export function aegVideoTransportCommandHandlers(
  availability: { mediaReady: boolean; frameTimesReady: boolean },
  actions: AegVideoTransportActions,
): Record<AegVideoTransportCommandID, AegCommandHandlerRegistration> {
  const frameTransportReady = availability.mediaReady && availability.frameTimesReady;
  return {
    "video/play": { execute: actions.play, enabled: () => availability.mediaReady },
    "video/play/line": { execute: actions.playLine, enabled: () => frameTransportReady },
    "video/stop": { execute: actions.stop, enabled: () => availability.mediaReady },
    "video/focus_seek": { execute: actions.focusSeek, enabled: () => frameTransportReady },
    "video/frame/prev": { execute: actions.previousFrame, enabled: () => frameTransportReady },
    "video/frame/next": { execute: actions.nextFrame, enabled: () => frameTransportReady },
    "video/frame/prev/keyframe": { execute: actions.previousKeyframe, enabled: () => frameTransportReady },
    "video/frame/next/keyframe": { execute: actions.nextKeyframe, enabled: () => frameTransportReady },
  };
}

/** The fixed Aeg commands stay active with loaded video; a missing active Event is a no-op. */
export function aegVideoLineJumpCommandHandlers(
  availability: { mediaReady: boolean; frameTimesReady: boolean },
  activeLine: { start: number; end: number } | null,
  frameTimes: readonly number[],
  jumpToFrame: (index: number) => void,
  editingRange: { start: number; end: number } = { start: 0, end: Number.MAX_VALUE },
): Record<AegVideoLineJumpCommandID, AegCommandHandlerRegistration> {
  const ready = availability.mediaReady && availability.frameTimesReady && validFrameTable(frameTimes);
  const jump = (boundary: "start" | "end") => () => {
    if (!activeLine) return;
    const time = boundary === "start" ? activeLine.start : activeLine.end;
    const index = aegVideoLineBoundaryFrameIndex(frameTimes, time, boundary, editingRange);
    if (index !== null) jumpToFrame(index);
  };
  return {
    "video/jump/start": { execute: jump("start"), enabled: () => ready },
    "video/jump/end": { execute: jump("end"), enabled: () => ready },
  };
}

function validFrameTable(frameTimes: readonly number[]): boolean {
  return frameTimes.length > 0 && frameTimes.every((time, index) =>
    Number.isFinite(time) && (index === 0 || time >= frameTimes[index - 1]));
}

function lowerBound(values: readonly number[], value: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Aeg EXACT lookup selects the frame whose start is at or before the time. */
export function aegFrameIndexAtTime(frameTimes: readonly number[], time: number): number | null {
  if (!validFrameTable(frameTimes) || !Number.isFinite(time)) return null;
  const timeMs = Math.floor(Math.max(0, time) * 1000 + 1e-7);
  const firstAfter = lowerBound(frameTimes, (timeMs + 1) / 1000);
  if (firstAfter === 0) return 0;
  const previousTime = frameTimes[firstAfter - 1];
  // Aeg's VFR lookup returns the first index in a run of equal timecodes.
  return lowerBound(frameTimes, previousTime);
}

/** Maps an ASS line boundary with Aeg's integer-millisecond START/END rules. */
export function aegFrameIndexAtLineBoundary(
  frameTimes: readonly number[],
  time: number,
  boundary: "start" | "end",
): number | null {
  if (!validFrameTable(frameTimes) || !Number.isFinite(time)) return null;
  const timeMs = Math.floor(time * 1000 + 1e-7);
  if (timeMs <= 0) return 0;
  if (!Number.isFinite(timeMs)) return frameTimes.length - 1;

  // f437ba4 vfr.cpp computes START as EXACT(ms - 1) + 1 and END as
  // EXACT(ms - 1); VideoController::JumpToFrame then clamps to the clip.
  const frameAtPreviousMillisecond = aegFrameIndexAtTime(frameTimes, (timeMs - 1) / 1000);
  if (frameAtPreviousMillisecond === null) return null;
  const target = boundary === "start" ? frameAtPreviousMillisecond + 1 : frameAtPreviousMillisecond;
  return Math.max(0, Math.min(frameTimes.length - 1, target));
}

/** Resolve the fixed-source line boundary and clamp it to the visible media/slice frame window. */
export function aegVideoLineBoundaryFrameIndex(
  frameTimes: readonly number[],
  time: number,
  boundary: "start" | "end",
  editingRange: { start: number; end: number },
): number | null {
  const window = aegVideoFrameWindow(frameTimes, editingRange);
  const index = aegFrameIndexAtLineBoundary(frameTimes, time, boundary);
  if (!window || index === null) return null;
  return Math.max(window.startIndex, Math.min(window.endIndexExclusive - 1, index));
}

/** Aeg START lookup selects the first frame whose start is at or after the time. */
export function aegFrameIndexAtOrAfter(frameTimes: readonly number[], time: number): number | null {
  if (!validFrameTable(frameTimes) || !Number.isFinite(time)) return null;
  const index = lowerBound(frameTimes, Math.max(0, time));
  return index < frameTimes.length ? index : null;
}

/** Real frame PTS values intersecting an absolute, half-open editing range. */
export function aegVideoFrameWindow(
  frameTimes: readonly number[],
  range: { start: number; end: number },
): AegVideoFrameWindow | null {
  if (!validFrameTable(frameTimes) || !Number.isFinite(range.start) || !Number.isFinite(range.end)
    || range.start < 0 || range.end <= range.start) return null;
  const startIndex = lowerBound(frameTimes, range.start);
  const endIndexExclusive = lowerBound(frameTimes, range.end);
  if (endIndexExclusive <= startIndex) return null;
  return {
    startIndex,
    endIndexExclusive,
    startTime: frameTimes[startIndex],
    endTime: range.end,
    finalTime: frameTimes[endIndexExclusive - 1],
  };
}

export function aegFrameTimeAtIndex(frameTimes: readonly number[], index: number | null): number | null {
  if (!validFrameTable(frameTimes) || index === null || !Number.isInteger(index)
    || index < 0 || index >= frameTimes.length) return null;
  return frameTimes[index];
}

/** Seek just inside the selected frame when the browser accepts time rather than an exact frame index. */
export function aegVideoFrameSeekTime(frameTimes: readonly number[], frameIndex: number): number | null {
  if (!validFrameTable(frameTimes) || !Number.isInteger(frameIndex)
    || frameIndex < 0 || frameIndex >= frameTimes.length) return null;
  const seekTime = frameTimes[frameIndex] + 0.001;
  const nextFrameTime = frameTimes[frameIndex + 1];
  return nextFrameTime !== undefined && seekTime >= nextFrameTime ? null : seekTime;
}

/** Resolve the video and subtitle times for the final frame covered by [start, end). */
export function aegVideoRangeEndPresentation(
  frameTimes: readonly number[],
  endTime: number,
): { videoSeekTime: number; subtitleTime: number } | null {
  if (!validFrameTable(frameTimes) || !Number.isFinite(endTime)) return null;
  const frameIndex = Math.max(0, Math.min(frameTimes.length - 1, lowerBound(frameTimes, endTime) - 1));
  const videoSeekTime = aegVideoFrameSeekTime(frameTimes, frameIndex);
  return videoSeekTime === null ? null : { videoSeekTime, subtitleTime: frameTimes[frameIndex] };
}

/** Seek inside the last video frame covered by an audio range's half-open end. */
export function aegVideoSeekTimeAtRangeEnd(frameTimes: readonly number[], endTime: number): number | null {
  return aegVideoRangeEndPresentation(frameTimes, endTime)?.videoSeekTime ?? null;
}

function ceilMidpoint(left: number, right: number): number {
  return left + Math.ceil((right - left) / 2);
}

/** Match Framerate::TimeAtFrame outside a V2 timecode table. */
function extrapolatedFrameTimeMs(frameTimes: readonly number[], mediaDuration: number, edge: "before" | "after"): number {
  // f437ba4's FFmpegSource provider replaces timecode tables with fewer than
  // two entries by its 25 fps default Framerate, so frame 1 starts at 40ms.
  if (frameTimes.length < 2) return edge === "before" ? -40 : 40;
  const lastTimeMs = Math.round(frameTimes[frameTimes.length - 1] * 1000);
  const frameSpan = frameTimes.length - 1;
  const fallback = edge === "before" ? -40 : Math.round(mediaDuration * 1000);
  if (!Number.isSafeInteger(lastTimeMs) || lastTimeMs <= 0 || !Number.isSafeInteger(frameSpan))
    return fallback;

  // SetFromTimecodes uses denominator=1e9 and integer division for numerator;
  // TimeAtFrame(size) then applies the same rounded integer ratio. Keep these
  // intermediates exact because the products exceed Number's safe integer range.
  const span = BigInt(frameSpan);
  const last = BigInt(lastTimeMs);
  const denominator = 1_000_000_000n;
  const numerator = span * denominator * 1000n / last;
  if (numerator <= 0n) return fallback;
  const extrapolated = edge === "before"
    ? -(1000n * denominator) / numerator
    : (1000n * denominator + span * denominator * 1000n + numerator / 2n) / numerator;
  return Number.isSafeInteger(Number(extrapolated)) ? Number(extrapolated) : fallback;
}

/** The caller supplies an index from the validated presentation table. */
export function aegVideoFrameTimingAtIndex(frameTimes: readonly number[], frameIndex: number, mediaDuration: number) {
  const previous = frameTimes[frameIndex - 1] ?? extrapolatedFrameTimeMs(frameTimes, mediaDuration, "before") / 1000;
  const current = frameTimes[frameIndex];
  const next = frameTimes[frameIndex + 1] ?? extrapolatedFrameTimeMs(frameTimes, mediaDuration, "after") / 1000;
  const currentMs = Math.round(current * 1000);
  return {
    previous, current, next,
    startMs: ceilMidpoint(Math.round(previous * 1000), currentMs),
    endMs: ceilMidpoint(currentMs, Math.round(next * 1000)),
  };
}

/** Fixed Framerate::TimeAtFrame START/END boundaries, clipped to the physical media/slice range. */
export function aegVideoFrameBoundsAtIndex(
  frameTimes: readonly number[],
  frameIndex: number,
  mediaDuration: number,
  editingRange: { start: number; end: number },
): AegVideoFrameBounds | null {
  if (!validFrameTable(frameTimes) || !Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= frameTimes.length
    || !Number.isFinite(mediaDuration) || mediaDuration <= 0
    || !Number.isFinite(editingRange.start) || !Number.isFinite(editingRange.end)
    || editingRange.start < 0 || editingRange.end <= editingRange.start) return null;

  const frameTime = frameTimes[frameIndex];
  if (frameTime < editingRange.start || frameTime >= editingRange.end || frameTime >= mediaDuration) return null;
  const timing = aegVideoFrameTimingAtIndex(frameTimes, frameIndex, mediaDuration);
  if (Math.round(timing.next * 1000) < Math.round(timing.current * 1000)) return null;

  // The first START may precede zero in f437ba4; physical video time starts at zero.
  const startBoundary = frameIndex === 0 ? 0 : timing.startMs;
  const endBoundary = timing.endMs;
  const minimumMs = Math.max(0, Math.ceil(Math.max(0, editingRange.start) * 1000 - 1e-7));
  const maximumMs = Math.floor(Math.min(mediaDuration, editingRange.end) * 1000 + 1e-7);
  const startMs = Math.max(minimumMs, Math.min(maximumMs, startBoundary));
  const endMs = Math.max(minimumMs, Math.min(maximumMs, endBoundary));
  if (endMs < startMs) return null;
  return { frameIndex, startMs, endMs, physicalStartMs: minimumMs, physicalEndMs: maximumMs };
}

/** Resolve the presented frame first, then the shared logical playhead while a seek is settling. */
export function aegCurrentVideoFrameBounds(
  frameTimes: readonly number[],
  presentedFrameStart: number | null,
  playheadTime: number,
  mediaDuration: number,
  editingRange: { start: number; end: number },
): AegVideoFrameBounds | null {
  const presentedIndex = presentedFrameStart !== null && Number.isFinite(presentedFrameStart)
    ? aegFrameIndexAtLineBoundary(frameTimes, presentedFrameStart, "start") : null;
  const frameIndex = presentedIndex ?? aegFrameIndexAtTime(frameTimes, playheadTime);
  return frameIndex === null ? null : aegVideoFrameBoundsAtIndex(frameTimes, frameIndex, mediaDuration, editingRange);
}

export function aegStepFrameIndex(frameTimes: readonly number[], time: number, direction: -1 | 1): number | null {
  const current = aegFrameIndexAtTime(frameTimes, time);
  if (current === null) return null;
  const target = current + direction;
  return target >= 0 && target < frameTimes.length ? target : null;
}

export function aegKeyframeIndices(frameTimes: readonly number[], keyframeTimes: readonly number[]): number[] {
  if (!validFrameTable(frameTimes)) return [];
  return [...new Set(keyframeTimes.flatMap(time => {
    const index = aegFrameIndexAtOrAfter(frameTimes, time);
    return index !== null && Math.abs(frameTimes[index] - time) < 0.001 ? [index] : [];
  }))].sort((left, right) => left - right);
}

export function aegStepKeyframeIndex(
  currentFrameIndex: number,
  keyframeIndices: readonly number[],
  direction: -1 | 1,
  frameCount: number,
): number | null {
  if (frameCount <= 0) return null;
  if (direction > 0) {
    return keyframeIndices.find(index => index > currentFrameIndex) ?? frameCount - 1;
  }
  if (!keyframeIndices.length) return 0;
  return [...keyframeIndices].reverse().find(index => index < currentFrameIndex)
    ?? keyframeIndices[0];
}

/** Mirrors VideoSlider::GetValueAtX's five-pixel inset and integer mapping. */
export function aegFrameIndexFromSliderX(x: number, width: number, frameCount: number): number {
  const maximum = Math.max(0, frameCount - 1);
  if (width <= 10 || maximum === 0 || !Number.isFinite(x) || !Number.isFinite(width)) return 0;
  return Math.max(0, Math.min(maximum, Math.trunc((x - 5) * maximum / (width - 10))));
}

/** Mirrors VideoSlider::OnMouse: Shift-click selects the first keyframe at/after the clicked frame. */
export function aegShiftClickKeyframeIndex(frameIndex: number, keyframeIndices: readonly number[]): number | null {
  if (!keyframeIndices.length) return null;
  const index = lowerBound(keyframeIndices, frameIndex);
  return index < keyframeIndices.length ? keyframeIndices[index] : keyframeIndices[keyframeIndices.length - 1];
}

export interface AegLinePlaybackRange {
  startIndex: number;
  endFrameExclusive: number;
  startTime: number;
  stopTime: number;
  finalTime: number;
}

/**
 * Mirrors VideoController::PlayLine: START rounds up to the first frame at the
 * line start, END is exclusive, and Stop leaves the last included frame shown.
 */
export function aegLinePlaybackRange(
  frameTimes: readonly number[],
  start: number,
  end: number,
  mediaDuration: number,
  editingRange?: { start: number; end: number },
): AegLinePlaybackRange | null {
  if (!validFrameTable(frameTimes) || !Number.isFinite(start) || !Number.isFinite(end)
    || !Number.isFinite(mediaDuration) || mediaDuration <= 0 || end <= start) return null;
  const boundsStart = Math.max(0, editingRange?.start ?? 0);
  const boundsEnd = Math.min(mediaDuration, editingRange?.end ?? mediaDuration);
  const clippedStart = Math.max(start, boundsStart);
  const clippedEnd = Math.min(end, boundsEnd);
  if (clippedEnd <= clippedStart) return null;
  const window = aegVideoFrameWindow(frameTimes, { start: boundsStart, end: boundsEnd });
  if (!window) return null;
  const lineStartIndex = aegFrameIndexAtOrAfter(frameTimes, clippedStart)
    ?? (start < mediaDuration ? frameTimes.length - 1 : null);
  if (lineStartIndex === null) return null;
  const startIndex = Math.max(window.startIndex, lineStartIndex);
  if (startIndex >= window.endIndexExclusive) return null;
  const endFrameExclusive = Math.min(window.endIndexExclusive, lowerBound(frameTimes, clippedEnd));
  if (endFrameExclusive <= startIndex) return null;
  const finalIndex = Math.min(endFrameExclusive - 1, frameTimes.length - 1);
  const nextFrameTime = endFrameExclusive < frameTimes.length ? frameTimes[endFrameExclusive] : clippedEnd;
  const stopTime = Math.min(mediaDuration, nextFrameTime, editingRange ? boundsEnd : Infinity);
  if (stopTime <= frameTimes[startIndex]) return null;
  return {
    startIndex,
    endFrameExclusive,
    startTime: frameTimes[startIndex],
    stopTime,
    finalTime: frameTimes[finalIndex],
  };
}
