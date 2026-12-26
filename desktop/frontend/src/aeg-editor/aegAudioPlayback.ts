import type { AegCommandHandlerRegistration, AegCommandID } from "./aegCommands.ts";
import type { PlaybackSource } from "./store/playStore.ts";

export interface AegAudioPlaybackRange {
  start: number;
  end: number;
}

export type AegAudioPlaybackSource = PlaybackSource;

export interface AegAudioPlaybackState {
  playing: boolean;
  source: AegAudioPlaybackSource;
}

export type AegAudioPlaybackCommandID = Extract<AegCommandID,
  "audio/play/selection" | "audio/play/line" | "audio/play/toggle" | "audio/stop">;

/** Audio ranges are absolute seconds and must stay inside both the media and active edit bounds. */
export function clipAegAudioPlaybackRange(
  range: AegAudioPlaybackRange | null,
  editingRange: AegAudioPlaybackRange,
  mediaDuration: number,
): AegAudioPlaybackRange | null {
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start
    || !Number.isFinite(editingRange.start) || !Number.isFinite(editingRange.end) || editingRange.end <= editingRange.start
    || !Number.isFinite(mediaDuration) || mediaDuration <= 0) return null;

  const start = Math.max(0, editingRange.start, range.start);
  const end = Math.min(mediaDuration, editingRange.end, range.end);
  return end > start ? { start, end } : null;
}

/** Clip an audition range to the physical media, without applying a project editing slice. */
export function clipAegAudioMediaRange(
  range: AegAudioPlaybackRange | null,
  mediaDuration: number,
): AegAudioPlaybackRange | null {
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end)
    || !Number.isFinite(mediaDuration) || mediaDuration <= 0) return null;
  const start = Math.max(0, range.start);
  const end = Math.min(mediaDuration, range.end);
  return end > start ? { start, end } : null;
}

/** The four native 500 ms previews and to-end command use the current primary range. */
export function aegAudioSelectionPreviewRanges(
  selection: AegAudioPlaybackRange | null,
  mediaDuration: number,
): { before: AegAudioPlaybackRange | null; after: AegAudioPlaybackRange | null;
  begin: AegAudioPlaybackRange | null; end: AegAudioPlaybackRange | null; toEnd: AegAudioPlaybackRange | null } {
  if (!selection || !Number.isFinite(selection.start) || !Number.isFinite(selection.end)
    || selection.end < selection.start || !Number.isFinite(mediaDuration) || mediaDuration <= 0)
    return { before: null, after: null, begin: null, end: null, toEnd: null };
  const primary = clipAegAudioMediaRange(selection, mediaDuration);
  const mediaStart = Math.min(mediaDuration, Math.max(0, selection.start));
  return {
    // CMD030/031 ask the fixed provider for exactly 500 ms. The native
    // provider zero-fills the samples outside the physical media boundaries.
    before: { start: selection.start - .5, end: selection.start },
    after: { start: selection.end, end: selection.end + .5 },
    begin: primary ? clipAegAudioMediaRange({ start: primary.start, end: Math.min(primary.end, primary.start + .5) }, mediaDuration) : null,
    end: primary ? clipAegAudioMediaRange({ start: Math.max(primary.start, primary.end - .5), end: primary.end }, mediaDuration) : null,
    toEnd: mediaStart < mediaDuration ? { start: mediaStart, end: mediaDuration } : null,
  };
}

interface AegAudioPlaybackActions {
  /** Stop the shared media transport and clear any video line-play boundary. */
  stopSharedPlayback(): void;
  /** Seek an absolute audio time without applying video edit-slice or frame limits. */
  seek(time: number): void;
  /** Seek the logical audio end while choosing an in-range browser video frame when available. */
  seekAudioCompletion?(time: number): void;
  playAudio(source: "aeg-audio" | "aeg-audio-fixed", range: AegAudioPlaybackRange): void;
  updatePrimaryRangeEnd?(end: number): void;
}

export function createAegAudioPlaybackController(actions: AegAudioPlaybackActions) {
  let activeRange: (AegAudioPlaybackRange & { mode: "primary" | "primary-preview" | "line" | "fixed" }) | null = null;
  let playbackStarted = false;

  const start = (
    range: AegAudioPlaybackRange | null,
    mode: "primary" | "primary-preview" | "line" | "fixed",
    source: "aeg-audio" | "aeg-audio-fixed",
  ) => {
    if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start) return false;

    activeRange = null;
    playbackStarted = false;
    actions.stopSharedPlayback();
    activeRange = { ...range, mode };
    actions.seek(range.start);
    actions.playAudio(source, range);
    return true;
  };

  function isAudioPlaying(state: AegAudioPlaybackState): boolean {
    return !!activeRange && state.playing
      && (state.source === "aeg-audio" || state.source === "aeg-audio-fixed");
  }

  function playPrimaryRange(range: AegAudioPlaybackRange | null): boolean {
    return start(range, "primary", "aeg-audio");
  }

  function playPrimaryPreviewRange(range: AegAudioPlaybackRange | null): boolean {
    // The native end-of-selection preview follows the active end while its start stays fixed.
    return start(range, "primary-preview", "aeg-audio-fixed");
  }

  function playActiveLineRange(range: AegAudioPlaybackRange | null): boolean {
    return start(range, "line", "aeg-audio");
  }

  function playFixedRange(range: AegAudioPlaybackRange | null): boolean {
    return start(range, "fixed", "aeg-audio-fixed");
  }

  function updatePrimaryRange(range: AegAudioPlaybackRange | null): void {
    if (activeRange?.mode !== "primary") return;
    // Native PM_PrimaryRange follows changes to the active range's end while it is playing.
    activeRange.end = range && Number.isFinite(range.end) ? range.end : activeRange.start;
    actions.updatePrimaryRangeEnd?.(activeRange.end);
  }

  function updatePrimaryPreviewRange(range: AegAudioPlaybackRange | null): void {
    if (activeRange?.mode !== "primary-preview") return;
    // CMD032 follows the timing controller's primary range, independent of video edit-slice limits.
    activeRange.end = range && Number.isFinite(range.end) ? range.end : activeRange.start;
    actions.updatePrimaryRangeEnd?.(activeRange.end);
  }

  function onPlaybackClock(time: number, playing: boolean, source: AegAudioPlaybackSource): boolean {
    if (source !== "aeg-audio" && source !== "aeg-audio-fixed") {
      activeRange = null;
      playbackStarted = false;
      return false;
    }
    if (!activeRange) return false;
    if (!playing) {
      // A failed start remains retryable; a range that actually started is cleared on pause.
      if (playbackStarted) {
        activeRange = null;
        playbackStarted = false;
      }
      return false;
    }

    playbackStarted = true;
    if (!Number.isFinite(time) || time < activeRange.end) return false;
    const end = activeRange.end;
    activeRange = null;
    playbackStarted = false;
    actions.stopSharedPlayback();
    if (actions.seekAudioCompletion) actions.seekAudioCompletion(end);
    else actions.seek(end);
    return true;
  }

  function stopAudio(state: AegAudioPlaybackState): boolean {
    if (!isAudioPlaying(state)) return false;
    activeRange = null;
    playbackStarted = false;
    actions.stopSharedPlayback();
    return true;
  }

  return { isAudioPlaying, onPlaybackClock, playActiveLineRange, playFixedRange, playPrimaryPreviewRange,
    playPrimaryRange, stopAudio, updatePrimaryRange, updatePrimaryPreviewRange };
}

interface AegAudioPlaybackCommandInputs {
  audioAvailable(): boolean;
  getPrimaryRange(): AegAudioPlaybackRange | null;
  getActiveLineRange(): AegAudioPlaybackRange | null;
  getPlayback(): AegAudioPlaybackState;
  controller: ReturnType<typeof createAegAudioPlaybackController>;
}

/** Register the fixed P0 audio playback command semantics against the shared Aeg player. */
export function aegAudioPlaybackCommandHandlers({
  audioAvailable, getPrimaryRange, getActiveLineRange, getPlayback, controller,
}: AegAudioPlaybackCommandInputs): Record<AegAudioPlaybackCommandID, AegCommandHandlerRegistration> {
  const audioPlaying = () => controller.isAudioPlaying(getPlayback());
  const primaryRange = () => getPrimaryRange();
  const activeLineRange = () => getActiveLineRange();
  const canPlayPrimary = () => audioAvailable() && !!primaryRange();
  const canPlayActiveLine = () => audioAvailable() && !!activeLineRange();
  const playPrimary = () => { controller.playPrimaryRange(primaryRange()); };

  return {
    "audio/play/selection": { execute: playPrimary, enabled: canPlayPrimary },
    "audio/play/line": {
      execute: () => { controller.playActiveLineRange(activeLineRange()); },
      enabled: canPlayActiveLine,
    },
    "audio/play/toggle": {
      execute: () => {
        if (audioPlaying()) controller.stopAudio(getPlayback());
        else playPrimary();
      },
      enabled: () => canPlayPrimary() || audioPlaying(),
    },
    "audio/stop": { execute: () => { controller.stopAudio(getPlayback()); }, enabled: audioPlaying },
  };
}
