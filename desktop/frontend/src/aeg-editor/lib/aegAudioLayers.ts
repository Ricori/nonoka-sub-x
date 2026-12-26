import type { SharedAssEvent, SharedSubtitleDocument } from "../../subtitles/sharedDocument.ts";
import { parseAegAssTime } from "../aegWorkspace.ts";
import type { AudioVisualState } from "../../audio/types.ts";

export type AegAudioVisualState = AudioVisualState;

export interface AegAudioLayerRange {
  eventID: string;
  start: number;
  end: number;
  state: Exclude<AegAudioVisualState, "normal">;
  comment: boolean;
}

export interface AegAudioLineMarker {
  eventID: string;
  time: number;
  edge: "start" | "end";
  state: Exclude<AegAudioVisualState, "normal">;
  comment: boolean;
}

export interface AegAudioRenderPlan {
  ranges: AegAudioLayerRange[];
  lineMarkers: AegAudioLineMarker[];
  secondMarkers: number[];
  keyframes: number[];
}

function orderedEvents(document: SharedSubtitleDocument): SharedAssEvent[] {
  const byID = new Map(document.events.map(event => [event.id, event]));
  return document.eventOrder.map(id => byID.get(id)).filter((event): event is SharedAssEvent => !!event);
}

function rangeFor(event: SharedAssEvent, override?: { start: number; end: number }) {
  const start = override?.start ?? parseAegAssTime(event.fields.start);
  const end = override?.end ?? parseAegAssTime(event.fields.end);
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

/**
 * Build the visible timing styles from Aegisub 3.4.2's dialogue controller.
 * Its Windows defaults show every non-active Dialogue (mode 3), exclude
 * inactive Comments, but keep an active or explicitly selected Comment.
 */
export function buildAegAudioRenderPlan(
  document: SharedSubtitleDocument,
  activeEventID: string | null,
  selectedEventIDs: ReadonlySet<string>,
  visible: { start: number; end: number },
  keyframes: readonly number[],
  activeDraft?: { start: number; end: number },
  draftByEventID?: ReadonlyMap<string, { start: number; end: number }>,
): AegAudioRenderPlan {
  const events = orderedEvents(document);
  const active = events.find(event => event.id === activeEventID);
  const ranges: AegAudioLayerRange[] = [];
  const lineMarkers: AegAudioLineMarker[] = [];

  for (const event of events) {
    let state: AegAudioLayerRange["state"] | null = null;
    if (event.id === active?.id) state = "primary";
    else if (selectedEventIDs.has(event.id)) state = "selected";
    else if (event.kind === "Dialogue") state = "inactive";
    if (!state) continue;

    const draft = draftByEventID?.get(event.id) ?? (event.id === active?.id ? activeDraft : undefined);
    const range = rangeFor(event, draft);
    const start = Math.max(visible.start, range.start);
    const end = Math.min(visible.end, range.end);
    if (end > start) ranges.push({ eventID: event.id, start, end, state, comment: event.kind === "Comment" });
    if (range.start >= visible.start && range.start <= visible.end) {
      lineMarkers.push({ eventID: event.id, time: range.start, edge: "start", state, comment: event.kind === "Comment" });
    }
    if (range.end >= visible.start && range.end <= visible.end) {
      lineMarkers.push({ eventID: event.id, time: range.end, edge: "end", state, comment: event.kind === "Comment" });
    }
  }

  lineMarkers.sort((left, right) => left.time - right.time || left.eventID.localeCompare(right.eventID)
    || (left.edge === right.edge ? 0 : left.edge === "start" ? -1 : 1));

  const visibleKeyframes = [...new Set(keyframes.filter(Number.isFinite))]
    .filter(time => time >= visible.start && time <= visible.end)
    .sort((left, right) => left - right);

  return {
    ranges,
    lineMarkers,
    // SecondsMarkerProvider is enabled by default and paints dotted full-height lines.
    secondMarkers: Array.from({ length: Math.max(0, Math.ceil(visible.end) - Math.ceil(visible.start)) }, (_, index) => Math.ceil(visible.start) + index)
      .filter(time => time < visible.end),
    keyframes: visibleKeyframes,
  };
}

/** Keep playback ticks out of the memoized base-layer plan so animation does not repaint the spectrum. */
export function aegAudioVisiblePlayhead(time: number, visible: { start: number; end: number }): number | null {
  return Number.isFinite(time) && time >= visible.start && time <= visible.end ? time : null;
}

/** Match AudioStyleRangeMerger: Primary overrides Selected, which overrides Inactive. */
export function aegAudioVisualStateAt(ranges: readonly AegAudioLayerRange[], time: number): AegAudioVisualState {
  let state: AegAudioVisualState = "normal";
  const priority: Record<AegAudioVisualState, number> = { normal: 0, inactive: 1, selected: 2, primary: 3 };
  for (const range of ranges) {
    if (time >= range.start && time < range.end && priority[range.state] > priority[state]) state = range.state;
  }
  return state;
}
