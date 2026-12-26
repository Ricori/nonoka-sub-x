import type { SubtitleSource } from "./types.ts";
import { assEffectText, type SharedAssEvent, type SharedSubtitleDocument } from "./sharedDocument.ts";

type OriginalLane = NonNullable<SubtitleSource["trackMeta"]>["ja"];
type OutputLane = {
  owner: object; lang: "ja" | "zh"; hidden: boolean; style?: string | null; explicitStyle: boolean;
};

/** Build an output-only ASS view; the authoritative shared document is never filtered in place. */
export function sharedAssForOutput(
  document: SharedSubtitleDocument,
  source: SubtitleSource,
): SharedSubtitleDocument {
  const lanesByEventID = new Map<string, OutputLane[]>();

  const bindLane = (eventID: string | undefined, lane: OutputLane) => {
    if (!eventID) return;
    const lanes = lanesByEventID.get(eventID) ?? [];
    lanes.push(lane);
    lanesByEventID.set(eventID, lanes);
  };

  const collect = (
    segments: readonly SubtitleSource["segs"][number][],
    jaLane: OriginalLane,
    zhLane: NonNullable<SubtitleSource["trackMeta"]>["zh"],
  ) => {
    const owner = {};
    for (const segment of segments) {
      for (const lang of ["ja", "zh"] as const) {
        const lane = lang === "ja" ? jaLane : zhLane;
        const own = segment.style?.[lang];
        const hasOwn = !!own && document.styles.some(style => style.fields.name === own);
        bindLane(segment.ass_event_ids?.[lang], {
          owner, lang, hidden: lane.hidden, style: hasOwn ? own : lane.style, explicitStyle: hasOwn,
        });
      }
    }
  };

  if (source.trackMeta) collect(source.segs, source.trackMeta.ja, source.trackMeta.zh);
  for (const track of source.tracks) collect(track.segs, track.ja, track.zh);

  const laneForEvent = (eventID: string): OutputLane | null => {
    const lanes = lanesByEventID.get(eventID) ?? [];
    if (!lanes.length) return null;
    const first = lanes[0];
    // Conflicting side/lane ownership is ambiguous; preserve the ASS row as stored.
    return lanes.every(lane => lane.owner === first.owner && lane.lang === first.lang && lane.hidden === first.hidden
      && lane.style === first.style && lane.explicitStyle === first.explicitStyle) ? first : null;
  };
  const retained = document.events.filter(event => {
    if (event.kind !== "Dialogue" || isSourceAuxiliaryEvent(event)) return true;
    const lane = laneForEvent(event.id);
    if (!lane) return true;
    if (lane.hidden) return false;
    return !!event.fields.style?.trim() || !!lane.style?.trim();
  });
  const retainedIDs = new Set(retained.map(event => event.id));
  const events = retained.map(event => {
    const lane = laneForEvent(event.id);
    if (event.kind !== "Dialogue" || isSourceAuxiliaryEvent(event)) return event;
    if (lane?.explicitStyle && lane.style?.trim()) return withEventStyle(event, lane.style);
    if (lane?.lang !== "ja" || event.fields.style?.trim()) return event;
    const style = lane.style?.trim();
    if (!style) return event;
    return withEventStyle(event, style);
  });

  if (events.length === document.events.length && events.every((event, index) => event === document.events[index]))
    return document;
  return {
    ...document,
    events,
    eventOrder: document.eventOrder.filter(eventID => retainedIDs.has(eventID)),
    nodes: document.nodes.filter(node => node.kind !== "event" || retainedIDs.has(node.eventId)),
  };
}

/** Comment and generated fx rows are not ordinary language-lane subtitles. */
function isSourceAuxiliaryEvent(event: SharedAssEvent): boolean {
  return event.kind === "Comment" || assEffectText(event.fields.effect).toLowerCase() === "fx";
}

function withEventStyle(event: SharedAssEvent, style: string): SharedAssEvent {
  const fields = { ...event.fields, style };
  const rawValues = [...event.rawValues];
  const styleIndex = event.format.findIndex(name => name.trim().toLowerCase() === "style");
  if (styleIndex >= 0) rawValues[styleIndex] = style;
  return { ...event, fields, rawValues, originalLine: "" };
}
