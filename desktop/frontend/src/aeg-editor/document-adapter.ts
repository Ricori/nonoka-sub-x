import { type SharedAssEvent, type SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import {
  commonStylesForAegDocument, insertAegDialogueAsSharedRow, syncAegEventToSharedRow, syncAegEventsToSharedRows,
} from "./aegDocumentFormat.ts";
import { formatAegAssTime } from "./aegWorkspace.ts";
import { docStore } from "./store/docStore.ts";
import type { Seg } from "./types.ts";

export function allAegSegments(): Seg[] {
  const state = docStore.get();
  return [...state.segs, ...state.tracks.flatMap(track => track.segs)];
}

function sharedRows(document = docStore.get().assDocument) {
  const state = docStore.get();
  return {
    subtitles: state.segs,
    tracks: state.tracks,
    styles: document ? commonStylesForAegDocument(document) : state.styles,
    track_meta: state.trackMeta ?? {
      name: "默认轨",
      ja: { hidden: false, style: null },
      zh: { hidden: false, style: null },
    },
  };
}

/** Keep the bound common row in step with an Aeg Event's raw ASS Text and shared values. */
export function syncAegBoundSegment(
  event: SharedAssEvent,
  textChanged = true,
  clearLowConfidence = textChanged,
  timeChanged = true,
) {
  const state = sharedRows();
  const currentDocument = docStore.get().assDocument;
  const bound = syncAegEventToSharedRow(event, state, {
    text: textChanged,
    time: timeChanged,
    style: true,
    preserveAssText: Boolean(currentDocument?.sourceFormat),
  });
  if (bound && timeChanged) {
    const segment = allAegSegments().find(candidate =>
      Object.values(candidate.ass_event_ids ?? {}).includes(event.id));
    const document = docStore.get().assDocument;
    if (segment && document) {
      const start = formatAegAssTime(segment.t0);
      const end = formatAegAssTime(segment.t1);
      for (const eventID of Object.values(segment.ass_event_ids ?? {})) {
        const linked = eventID ? document.events.find(candidate => candidate.id === eventID) : undefined;
        if (!linked) continue;
        linked.fields.start = start;
        linked.fields.end = end;
      }
    }
  }
  if (bound && textChanged && clearLowConfidence) {
    const segment = allAegSegments().find(candidate =>
      Object.values(candidate.ass_event_ids ?? {}).includes(event.id));
    if (segment) delete segment.low_conf;
  }
  return bound;
}

/** Audio timing edits update the shared row directly; they never rebuild a NNK projection. */
export function syncAegAudioTimingToSharedRows(events: readonly SharedAssEvent[]) {
  for (const event of events) syncAegBoundSegment(event, false, false, true);
}

/** Persist changed raw Text to the already linked common side without creating a shadow projection. */
export function syncAegTextChangesToSharedRows(
  events: readonly SharedAssEvent[],
  options: { clearLowConfidence?: boolean; timeChanged?: boolean } = {},
): void {
  for (const event of events)
    syncAegBoundSegment(event, true, options.clearLowConfidence ?? true, options.timeChanged ?? false);
}

/** Refresh all current Event links after a style, time, track, or event-table transaction. */
export function syncAegDocumentToSharedRows(
  document?: SharedSubtitleDocument | null,
  insertedEventIDs: readonly string[] = [],
  sourceEventID?: string,
) {
  const current = document ?? docStore.get().assDocument;
  if (!current) return;
  const rows = sharedRows(current);
  for (const eventID of insertedEventIDs)
    insertAegDialogueAsSharedRow(current, eventID, rows, sourceEventID);
  syncAegEventsToSharedRows(current, rows);
}
