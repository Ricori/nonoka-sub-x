import { playStore, type PlaybackSource } from "../store/playStore.ts";
import { viewStore } from "../store/viewStore.ts";
import { getAegVideoFrameTimes, safeSeekVideo, video } from "./media.ts";
import { drawSubs, setAegSubtitlePreviewTime } from "./subtitles.ts";
import { aegFrameIndexAtTime, aegVideoFrameWindow, aegVideoRangeEndPresentation } from "../aegVideoTransport.ts";
import { resumeAegAudioOutput } from "./aegAudioOutput.ts";
import { toast } from "../store/uiStore.ts";

export function seek(requestedTime: number, options: {
  noVideo?: boolean; alignToAegFrame?: boolean; clampToView?: boolean; videoSeekTime?: number; subtitleTime?: number;
} = {}) {
  const view = viewStore.get();
  let time = options.clampToView === false ? Math.max(0, requestedTime)
    : Math.min(Math.max(requestedTime, view.t0), view.t1);
  if (options.alignToAegFrame !== false) {
    const frameTimes = getAegVideoFrameTimes();
    const range = frameTimes && aegVideoFrameWindow(frameTimes, { start: view.t0, end: view.t1 });
    if (frameTimes && range) {
      const requested = Math.min(range.finalTime, Math.max(range.startTime, time));
      const index = aegFrameIndexAtTime(frameTimes, requested);
      if (index !== null) time = frameTimes[Math.max(range.startIndex, Math.min(range.endIndexExclusive - 1, index))];
    }
  }
  setAegSubtitlePreviewTime(options.subtitleTime ?? null);
  playStore.set({ t: time });
  if (!options.noVideo) safeSeekVideo(options.videoSeekTime ?? time);
  drawSubs(options.subtitleTime ?? time, true);
}

/** Preserve the exact audio endpoint while presenting its last in-range video frame when a frame table is ready. */
export function seekAegAudioCompletion(time: number): void {
  const frameTimes = getAegVideoFrameTimes();
  const presentation = frameTimes ? aegVideoRangeEndPresentation(frameTimes, time) : null;
  seek(time, { alignToAegFrame: false, clampToView: false,
    ...(presentation ?? {}) });
}

let animationFrame: number | null = null;
const explicitPauseEvents = new WeakMap<HTMLVideoElement, number>();
interface FixedAegAudioRange { start: number; end: number }
interface FixedAegAudioPlayback {
  range: FixedAegAudioRange;
  mediaDuration: number;
  physicalStart: number;
  physicalEnd: number;
  leadingSeconds: number;
  trailingSeconds: number;
  phase: "silent" | "leading" | "media" | "trailing";
  phaseStartedAt: number;
}
let fixedAegAudioPlayback: FixedAegAudioPlayback | null = null;
let aegAudioPlaybackBoundaryHandler: ((time: number) => boolean) | null = null;

/** Let the audio controller finish its owned range before generic slice/EOF handling. */
export function registerAegAudioPlaybackBoundaryHandler(handler: (time: number) => boolean): () => void {
  aegAudioPlaybackBoundaryHandler = handler;
  return () => {
    if (aegAudioPlaybackBoundaryHandler === handler) aegAudioPlaybackBoundaryHandler = null;
  };
}

const playbackClock = () => typeof performance !== "undefined" ? performance.now() : Date.now();

function pauseForPlaybackTransition(element: HTMLVideoElement): void {
  if (!element.paused) explicitPauseEvents.set(element, (explicitPauseEvents.get(element) ?? 0) + 1);
  element.pause();
}

function cancelPlaybackFrame(): void {
  if (animationFrame !== null) cancelAnimationFrame(animationFrame);
  animationFrame = null;
}

function finishFixedAegAudioPlayback(playhead: number): void {
  fixedAegAudioPlayback = null;
  setPlaying(false);
  seekAegAudioCompletion(playhead);
}

function tick() {
  const state = playStore.get();
  if (!state.playing) return;
  const element = video();
  if (!element || element.readyState < 1) { animationFrame = requestAnimationFrame(tick); return; }
  const fixed = state.source === "aeg-audio-fixed" ? fixedAegAudioPlayback : null;
  if (fixed && (fixed.phase === "silent" || fixed.phase === "leading" || fixed.phase === "trailing")) {
    const elapsed = Math.max(0, (playbackClock() - fixed.phaseStartedAt) / 1000);
    const phaseDuration = fixed.phase === "leading" ? fixed.leadingSeconds
      : fixed.phase === "trailing" ? fixed.trailingSeconds : fixed.range.end - fixed.range.start;
    const start = fixed.phase === "trailing" ? fixed.physicalEnd : fixed.range.start;
    const time = Math.min(fixed.range.end, start + elapsed);
    if (fixed.phase === "leading" && elapsed >= fixed.leadingSeconds) {
      playStore.set({ t: fixed.physicalStart });
      drawSubs();
      fixed.phase = "media";
      seek(fixed.physicalStart, { alignToAegFrame: false, clampToView: false });
      setPlaying(true, "aeg-audio-fixed");
      return;
    }
    if (time >= fixed.range.end || (fixed.phase !== "leading" && elapsed >= phaseDuration)) {
      finishFixedAegAudioPlayback(fixed.range.end);
      return;
    }
    playStore.set({ t: time });
    drawSubs();
    animationFrame = requestAnimationFrame(tick);
    return;
  }
  const sliceEnd = viewStore.get().t1;
  if (state.source === "aeg-audio" && element.currentTime >= sliceEnd
    && aegAudioPlaybackBoundaryHandler?.(element.currentTime)) return;
  if (state.source !== "aeg-audio-fixed" && element.currentTime >= sliceEnd) {
    const end = sliceEnd;
    setPlaying(false);
    if (state.source === "aeg-audio") seekAegAudioCompletion(end);
    else seek(end);
    return;
  }
  playStore.set({ t: element.currentTime });
  drawSubs();
  animationFrame = requestAnimationFrame(tick);
}

export function onPlayUI() {
  setAegSubtitlePreviewTime(null);
  playStore.set({ playing: true });
  if (animationFrame !== null) cancelAnimationFrame(animationFrame);
  animationFrame = requestAnimationFrame(tick);
}

export function onPauseUI() {
  const element = video();
  const pendingPauseCount = element ? explicitPauseEvents.get(element) ?? 0 : 0;
  if (element && pendingPauseCount > 0) {
    if (pendingPauseCount === 1) explicitPauseEvents.delete(element);
    else explicitPauseEvents.set(element, pendingPauseCount - 1);
    return;
  }
  const state = playStore.get();
  const fixed = state.source === "aeg-audio-fixed" ? fixedAegAudioPlayback : null;
  if (fixed?.phase === "trailing") return;
  if (fixed?.phase === "media" && fixed.trailingSeconds > 0 && element
    && element.currentTime >= fixed.physicalEnd - 0.02) {
    fixed.phase = "trailing";
    fixed.phaseStartedAt = playbackClock();
    playStore.set({ t: fixed.physicalEnd, playing: true, source: "aeg-audio-fixed" });
    drawSubs();
    return;
  }
  if (element?.ended && state.source === "aeg-audio"
    && aegAudioPlaybackBoundaryHandler?.(element.currentTime)) return;
  if (element?.ended && (state.source === "aeg-audio" || state.source === "aeg-audio-fixed")
    && (!fixed || fixed.phase === "media")) {
    const end = fixed?.range.end ?? viewStore.get().t1;
    setPlaying(false);
    seekAegAudioCompletion(end);
    return;
  }
  fixedAegAudioPlayback = null;
  playStore.set({ playing: false });
  if (animationFrame !== null) cancelAnimationFrame(animationFrame);
  animationFrame = null;
  if (element) playStore.set({ t: element.currentTime });
  drawSubs();
}

export function disposeAegPlayback() {
  fixedAegAudioPlayback = null;
  cancelPlaybackFrame();
  const element = video();
  if (element) {
    playStore.set({ t: element.currentTime, playing: false, source: "media" });
    pauseForPlaybackTransition(element);
  } else {
    playStore.set({ playing: false, source: "media" });
  }
}

export function setPlaying(playing: boolean, source: PlaybackSource = "media") {
  const element = video();
  if (!playing) {
    const fixed = fixedAegAudioPlayback;
    fixedAegAudioPlayback = null;
    cancelPlaybackFrame();
    playStore.set({
      ...(!(fixed && fixed.phase !== "media") && element ? { t: element.currentTime } : {}),
      playing: false,
      source: "media",
    });
    if (element) pauseForPlaybackTransition(element);
    drawSubs();
    return;
  }
  if (!element) return;
  setAegSubtitlePreviewTime(null);
  if (source !== "aeg-audio-fixed") fixedAegAudioPlayback = null;
  playStore.set({ source });
  void resumeAegAudioOutput(element, message => toast(message));
  element.play().catch(() => toast("视频尚未就绪，无法播放"));
}

/** Play the requested fixed range while preserving native zero-filled padding outside the media. */
export function playAegAudioFixedRange(range: FixedAegAudioRange, durationFallback: number): void {
  const element = video();
  if (!element || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start) return;
  const mediaDuration = Number.isFinite(element.duration) && element.duration >= 0
    ? element.duration : durationFallback;
  if (!Number.isFinite(mediaDuration) || mediaDuration <= 0) return;

  const physicalStart = Math.max(0, range.start);
  const physicalEnd = Math.min(mediaDuration, range.end);
  const hasPhysicalSamples = physicalEnd > physicalStart;
  const leadingSeconds = hasPhysicalSamples ? Math.max(0, physicalStart - range.start) : 0;
  const trailingSeconds = hasPhysicalSamples ? Math.max(0, range.end - physicalEnd) : 0;
  const phase: FixedAegAudioPlayback["phase"] = !hasPhysicalSamples ? "silent"
    : leadingSeconds > 0 ? "leading" : "media";
  fixedAegAudioPlayback = {
    range: { ...range }, mediaDuration, physicalStart, physicalEnd, leadingSeconds, trailingSeconds,
    phase, phaseStartedAt: playbackClock(),
  };

  if (phase === "silent" || phase === "leading") {
    playStore.set({ t: range.start, playing: true, source: "aeg-audio-fixed" });
    onPlayUI();
    return;
  }
  setPlaying(true, "aeg-audio-fixed");
}

/** Keep a primary-range preview's live end aligned with its timing controller. */
export function updateAegAudioFixedPlaybackEnd(end: number): void {
  const fixed = fixedAegAudioPlayback;
  if (!fixed || !Number.isFinite(end)) return;
  fixed.range.end = end;
  fixed.physicalEnd = Math.min(fixed.mediaDuration, end);
  fixed.trailingSeconds = Math.max(0, end - fixed.physicalEnd);
}

export function setUserRate(rate: number) {
  playStore.set({ rate });
  const element = video();
  if (element) element.playbackRate = rate;
}

export const isScrubbing = () => false;
export const resetScrubWarned = () => undefined;
