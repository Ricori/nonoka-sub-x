import type { Seg } from "./types.ts";
import {
  isGeneratedAssEvent, type SharedAssEvent, type SharedSubtitleDocument,
} from "../subtitles/sharedDocument.ts";

export interface AegSourceReference {
  text: string;
  lowConfidence: boolean;
}

type SourceSegment = Pick<Seg, "ja" | "zh" | "low_conf" | "ass_event_ids" | "aeg_source_reference">;
type SourceDocument = Pick<SharedSubtitleDocument, "events">;

const unboundReferenceText = "（此 Event 没有关联的原文参考）";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse the persisted Aeg-only reference at the document boundary. */
export function parseAegSourceReference(value: unknown): AegSourceReference | null {
  if (!isRecord(value) || typeof value.text !== "string" || typeof value.lowConfidence !== "boolean") return null;
  return { text: value.text, lowConfidence: value.lowConfidence };
}

/** Resolve the original raw reference shared by the display and line-edit paths. */
export function aegSourceReferenceForSegment(
  segment: SourceSegment, document?: SourceDocument,
): AegSourceReference {
  const detached = parseAegSourceReference(segment.aeg_source_reference);
  if (detached) return detached;
  const sourceEventID = segment.ass_event_ids?.ja;
  const sourceEvents = sourceEventID ? document?.events.filter(event => event.id === sourceEventID) : [];
  const rawSource = sourceEvents?.length === 1 ? sourceEvents[0].text : undefined;
  return { text: rawSource ?? segment.ja, lowConfidence: !!segment.low_conf };
}

/** 按活动 Aeg Event 读取关联双语段原文，并保留完整原始 ASS Text。 */
export function aegSourceReferenceForEvent(
  segments: readonly SourceSegment[], eventID: string | null, document?: SourceDocument,
): AegSourceReference | null {
  if (!eventID) return null;
  const matches = segments.filter(candidate => candidate.ass_event_ids?.zh === eventID
    || candidate.ass_event_ids?.ja === eventID);
  if (matches.length !== 1) return null;
  const segment = matches[0];
  const sourceEventID = segment.ass_event_ids?.ja;
  const referenceCount = (identity: string) => segments.reduce((count, candidate) => count
    + Object.values(candidate.ass_event_ids ?? {}).filter(candidateID => candidateID === identity).length, 0);
  if (referenceCount(eventID) !== 1 || (sourceEventID && referenceCount(sourceEventID) !== 1)) return null;
  const activeEvents = document?.events.filter(event => event.id === eventID);
  if (activeEvents && (activeEvents.length > 1 || (activeEvents.length === 1
    && activeEvents[0].kind !== undefined && activeEvents[0].kind !== "Dialogue"))) return null;
  const sourceEvents = sourceEventID ? document?.events.filter(event => event.id === sourceEventID) : undefined;
  if (sourceEvents && (sourceEvents.length > 1 || (sourceEvents.length === 1
    && sourceEvents[0].kind !== undefined && sourceEvents[0].kind !== "Dialogue"))) return null;
  return aegSourceReferenceForSegment(segment, document);
}

/** Resolve the unique editable original/translation pair for an active ASS Event. */
export function aegBilingualSegmentsByEvent<T extends SourceSegment>(
  segments: readonly T[], document: SharedSubtitleDocument,
): ReadonlyMap<string, T> {
  const segmentsByEventID = new Map<string, { segment: T; originalID?: string; translationID?: string }[]>();
  const referenceCounts = new Map<string, number>();
  for (const segment of segments) {
    const bindings = segment.ass_event_ids;
    const originalID = bindings?.ja;
    const translationID = bindings?.zh;
    for (const identity of Object.values(bindings ?? {})) {
      if (identity) referenceCounts.set(identity, (referenceCounts.get(identity) ?? 0) + 1);
    }
    const binding = { segment, originalID, translationID };
    for (const identity of new Set([originalID, translationID])) {
      if (!identity) continue;
      const matches = segmentsByEventID.get(identity) ?? [];
      matches.push(binding);
      segmentsByEventID.set(identity, matches);
    }
  }

  const eventCounts = new Map<string, SharedAssEvent[]>();
  for (const event of document.events) {
    const matches = eventCounts.get(event.id) ?? [];
    matches.push(event);
    eventCounts.set(event.id, matches);
  }
  const eventOrderCounts = new Map<string, number>();
  for (const identity of document.eventOrder)
    eventOrderCounts.set(identity, (eventOrderCounts.get(identity) ?? 0) + 1);
  const eventNodeCounts = new Map<string, number>();
  for (const node of document.nodes) {
    if (node.kind === "event") eventNodeCounts.set(node.eventId, (eventNodeCounts.get(node.eventId) ?? 0) + 1);
  }
  const uniqueEvents = new Map<string, SharedAssEvent>();
  for (const [identity, matches] of eventCounts) {
    if (matches.length === 1 && eventOrderCounts.get(identity) === 1 && eventNodeCounts.get(identity) === 1)
      uniqueEvents.set(identity, matches[0]);
  }

  const pairsByEventID = new Map<string, T>();
  for (const [eventID, matches] of segmentsByEventID) {
    if (matches.length !== 1) continue;
    const { segment, originalID, translationID } = matches[0];
    if (!originalID || originalID === translationID || (eventID !== originalID && eventID !== translationID)) continue;
    if (referenceCounts.get(originalID) !== 1) continue;
    const original = uniqueEvents.get(originalID);
    if (!original || original.kind !== "Dialogue" || isGeneratedAssEvent(original)) continue;

    if (translationID) {
      if (referenceCounts.get(translationID) !== 1) continue;
      const translation = uniqueEvents.get(translationID);
      if (!translation || translation.kind !== "Dialogue" || isGeneratedAssEvent(translation)) continue;
    } else if (segment.zh) {
      // A body without its real Event identity cannot safely be edited or recreated.
      continue;
    }
    pairsByEventID.set(eventID, segment);
  }

  return pairsByEventID;
}

export function aegBilingualSegmentForEvent<T extends SourceSegment>(
  segments: readonly T[], eventID: string | null, document: SharedSubtitleDocument,
): T | null {
  if (!eventID) return null;
  return aegBilingualSegmentsByEvent(segments, document).get(eventID) ?? null;
}

/** 区分已绑定的空原文与没有双语原文绑定的 Event。 */
export function aegSourceReferenceContent(source: AegSourceReference | null): string {
  return source === null ? unboundReferenceText : source.text;
}
