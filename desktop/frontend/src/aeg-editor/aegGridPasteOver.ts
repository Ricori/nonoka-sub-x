import {
  applyAegGridPasteOver, type AegGridPasteOverResult, type AegGridState,
} from "./aegGrid.ts";
import { syncAegBilingualTimePairs } from "./aegEventFields.ts";
import { syncAegDocumentToSharedRows, syncAegBoundSegment } from "./document-adapter.ts";
import { docStore } from "./store/docStore.ts";
import type { SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";

/** Commit the fields confirmed in the Aeg Paste Over dialog into the live shared document session. */
export function applyAegGridPasteOverToSession(
  document: SharedSubtitleDocument,
  grid: AegGridState,
  text: string,
  selectedFields: readonly boolean[],
  richText?: string,
  beforeCommit: () => void = () => {},
): AegGridPasteOverResult {
  const result = applyAegGridPasteOver(document, grid, text, selectedFields, richText, beforeCommit);
  if (!result.changed) return result;

  const textChanged = new Set(result.textChangedEventIDs);
  const timeChanged = new Set(result.timeChangedEventIDs);
  for (const event of result.changedEvents) {
    const changedText = textChanged.has(event.id);
    const changedTime = timeChanged.has(event.id);
    if (changedText || changedTime) syncAegBoundSegment(event, changedText, changedText, changedTime);
  }
  if (timeChanged.size) {
    const state = docStore.get();
    const segments = [...state.segs, ...state.tracks.flatMap(track => track.segs)];
    syncAegBilingualTimePairs(document, segments, [...timeChanged], [...timeChanged][0] ?? null);
    syncAegDocumentToSharedRows(document);
  }
  return result;
}
