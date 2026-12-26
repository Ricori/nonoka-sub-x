import {
  findUniqueAssEvent, isGeneratedAssEvent,
  type SharedSubtitleDocument,
} from "./sharedDocument.ts";

export interface AegOriginalVisibilitySegment {
  ja: string;
  zh: string;
  ass_event_ids?: Partial<Record<"ja" | "zh", string>>;
}

export interface AegOriginalVisibilityProjection {
  showOriginal: boolean;
  hiddenOriginalEventIDs: ReadonlySet<string>;
  translationEventByOriginalID: ReadonlyMap<string, string>;
}

/** Aeg's saved switch is independent of NNK's per-lane hidden flags. */
export function aegOriginalsAreVisible(document: SharedSubtitleDocument): boolean {
  return document.aeg_show_original !== false;
}

function countSegmentEventReferences(segments: readonly AegOriginalVisibilitySegment[]): Map<string, number> {
  const referenceCount = new Map<string, number>();
  for (const segment of segments) for (const eventID of Object.values(segment.ass_event_ids ?? {})) {
    if (eventID) referenceCount.set(eventID, (referenceCount.get(eventID) ?? 0) + 1);
  }
  return referenceCount;
}

/**
 * Resolve only a unique, committed ja/zh Event pair. Any duplicate or stale identity
 * remains visible so this display rule never guesses from timing, text, order, or Style.
 */
export function aegOriginalVisibilityProjection(
  document: SharedSubtitleDocument,
  segments: readonly AegOriginalVisibilitySegment[],
  showOriginal = aegOriginalsAreVisible(document),
): AegOriginalVisibilityProjection {
  const hiddenOriginalEventIDs = new Set<string>();
  const translationEventByOriginalID = new Map<string, string>();
  if (showOriginal) return { showOriginal, hiddenOriginalEventIDs, translationEventByOriginalID };

  const referenceCount = countSegmentEventReferences(segments);

  for (const segment of segments) {
    const originalID = segment.ass_event_ids?.ja;
    const translationID = segment.ass_event_ids?.zh;
    if (!originalID || !translationID || originalID === translationID
      || referenceCount.get(originalID) !== 1 || referenceCount.get(translationID) !== 1) continue;
    const original = findUniqueAssEvent(document, originalID);
    const translation = findUniqueAssEvent(document, translationID);
    if (!original || !translation || original.kind !== "Dialogue" || translation.kind !== "Dialogue"
      || isGeneratedAssEvent(original) || isGeneratedAssEvent(translation)) continue;
    hiddenOriginalEventIDs.add(originalID);
    translationEventByOriginalID.set(originalID, translationID);
  }

  return { showOriginal, hiddenOriginalEventIDs, translationEventByOriginalID };
}

/** Resolve source-only identities as well as pairs for video preview/output visibility. */
export function aegPreviewOriginalVisibilityProjection(
  document: SharedSubtitleDocument,
  segments: readonly AegOriginalVisibilitySegment[],
  showOriginal = aegOriginalsAreVisible(document),
): AegOriginalVisibilityProjection {
  const hiddenOriginalEventIDs = new Set<string>();
  const translationEventByOriginalID = new Map<string, string>();
  if (showOriginal) return { showOriginal, hiddenOriginalEventIDs, translationEventByOriginalID };

  const referenceCount = countSegmentEventReferences(segments);

  for (const segment of segments) {
    const originalID = segment.ass_event_ids?.ja;
    if (!originalID || referenceCount.get(originalID) !== 1) continue;
    const original = findUniqueAssEvent(document, originalID);
    if (original?.kind === "Dialogue" && !isGeneratedAssEvent(original)) hiddenOriginalEventIDs.add(originalID);
  }

  return { showOriginal, hiddenOriginalEventIDs, translationEventByOriginalID };
}

/** Build an output-only Aeg visible subset while retaining the complete saved source document. */
export function aegVisibleSubtitleDocument(
  document: SharedSubtitleDocument,
  segments: readonly AegOriginalVisibilitySegment[],
  showOriginal = aegOriginalsAreVisible(document),
): SharedSubtitleDocument {
  const { hiddenOriginalEventIDs } = aegPreviewOriginalVisibilityProjection(document, segments, showOriginal);
  if (!hiddenOriginalEventIDs.size) return document;
  const events = document.events.filter(event => !hiddenOriginalEventIDs.has(event.id));
  return {
    ...document,
    events,
    eventOrder: document.eventOrder.filter(eventID => !hiddenOriginalEventIDs.has(eventID)),
    nodes: document.nodes.filter(node => node.kind !== "event" || !hiddenOriginalEventIDs.has(node.eventId)),
  };
}
