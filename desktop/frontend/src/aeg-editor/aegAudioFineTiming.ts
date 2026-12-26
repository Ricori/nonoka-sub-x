import { moveAegKaraokeBoundary, type AegKaraokeDraft } from "./aegKaraoke.ts";
import type { AegAudioRange } from "./aegWorkspace.ts";

export type AegAudioTimingEdge = "start" | "end";
export type AegAudioKaraokeAdjustment = "start" | "length";

/** Apply the native Dialogue timing controller's 10 ms nudge to only its active row edge. */
export function adjustAegDialogueTiming(
  range: AegAudioRange,
  edge: AegAudioTimingEdge,
  delta10ms: number,
): AegAudioRange {
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || !Number.isFinite(delta10ms)) return range;
  const delta = Math.trunc(delta10ms) / 100;
  if (edge === "start") return { start: Math.max(0, Math.min(range.end, range.start + delta)), end: range.end };
  return { start: range.start, end: Math.max(range.start, range.end + delta) };
}

/** Apply the native Karaoke timing controller's selected-syllable 10 ms nudge. */
export function adjustAegKaraokeTiming(
  draft: AegKaraokeDraft,
  selectedSyllable: number,
  adjustment: AegAudioKaraokeAdjustment,
  delta10ms: number,
  shiftFollowing = false,
): AegKaraokeDraft {
  const boundaries = draft.syllables.length - 1;
  const delta = Math.trunc(delta10ms) / 100;
  if (!Number.isInteger(selectedSyllable) || selectedSyllable < 0 || selectedSyllable >= draft.syllables.length
    || boundaries < 1 || !Number.isFinite(delta) || delta === 0) return draft;

  if (adjustment === "start") {
    const boundaryIndex = selectedSyllable - 1;
    if (boundaryIndex < 0) return draft;
    const current = draft.syllables[boundaryIndex].endTime;
    const next = moveAegKaraokeBoundary(draft, boundaryIndex, current + delta);
    return next.syllables[boundaryIndex].endTime === current ? draft : next;
  }

  if (selectedSyllable >= boundaries) return draft;
  const indices = delta < 0
    ? Array.from({ length: shiftFollowing ? boundaries - selectedSyllable : 1 }, (_, offset) => selectedSyllable + offset)
    : shiftFollowing
      ? Array.from({ length: boundaries - selectedSyllable }, (_, offset) => boundaries - offset - 1)
      : [selectedSyllable];
  let next = draft;
  for (const boundaryIndex of indices) {
    const current = next.syllables[boundaryIndex].endTime;
    next = moveAegKaraokeBoundary(next, boundaryIndex, current + delta);
  }
  return next.syllables.every((syllable, index) => syllable.endTime === draft.syllables[index].endTime)
    ? draft : next;
}
