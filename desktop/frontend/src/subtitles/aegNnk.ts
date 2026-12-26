/**
 * Aeg stores raw ASS Text on the shared rows. NNK edits plain text + LaneAss.
 * Bind by row identity and language, never by time, text or position in a track.
 */
import type { AegStoredDocument, AegStoredEvent, AegStoredNode, EditDocument, EditSegment } from "../documents/types.ts";
import { buildAegSharedDocument } from "../aeg-editor/aegDocumentFormat.ts";
import { ASS_EVENT_FIELDS } from "./constants.ts";
import { parseEventText, serializeEventText } from "./ass/eventText.ts";
import { eventLaneAss, ranges } from "./ass/import.ts";
import { openedAss, type OpenedAss } from "./ass/opened.ts";
import { exportAssDocument, importAssDocument } from "./sharedDocument.ts";
import type { Lang, LaneAss, SegmentAss } from "./types.ts";

const sides = ["ja", "zh"] as const;
const key = (id: string, side: Lang) => id + "\0" + side;
const cleanCol = (value: string) => value.replace(/[,\r\n]+/g, " ").trim();
const isScreenTextTrack = (track: { id?: string; source?: { kind?: string } | null }) =>
  track.source?.kind === "screen-text" || (typeof track.id === "string" && track.id.startsWith("ocr"));

function mappedEvents(aeg: AegStoredDocument) {
  const map = new Map<string, AegStoredEvent>();
  for (const event of aeg.events) {
    if (event.segment_id && event.side) map.set(key(event.segment_id, event.side), event);
  }
  return map;
}

/** Like a native ASS import, except Aeg has already decided the pairings and track ownership. */
export function editableAegRows(doc: EditDocument): EditDocument {
  if (!doc.aeg_document) return doc;
  const bindings = mappedEvents(doc.aeg_document);
  const project = (stored: EditSegment): EditSegment => {
    const row = { ...stored };
    const ass: SegmentAss = {};
    for (const side of sides) {
      const event = row.id ? bindings.get(key(row.id, side)) : undefined;
      if (!event && !row[side]) continue;
      const parsed = parseEventText(row[side] ?? "");
      row[side] = parsed.plain;
      const lane = eventLaneAss(event ?? { id: "", fields: {} }, parsed);
      if (!event) delete lane.src;
      if (event?.kind === "Comment") lane.comment = true;
      if (event?.fields.effect) lane.effect = event.fields.effect;
      if (stored.ass?.[side]?.noFx) lane.noFx = true;
      ass[side] = lane;
    }
    row.ass = ass;
    return row;
  };
  return {
    ...doc, subtitles: doc.subtitles.map(project),
    tracks: doc.tracks.map(track => ({ ...track, segs: track.segs.map(project) })),
  };
}

/** Give the native writer the current event slots, not the original ass_import snapshot. */
export function openAegForNnk(doc: EditDocument): OpenedAss {
  const aeg = doc.aeg_document;
  if (!aeg) throw new Error("缺少 Aeg 共享稿");
  // The Aeg reader annotates its working rows with transient ass_event_ids.
  const working = {
    ...doc, subtitles: doc.subtitles.map(row => ({ ...row })),
    tracks: doc.tracks.map(track => ({ ...track, segs: track.segs.map(row => ({ ...row })) })),
  };
  const shared = buildAegSharedDocument(working).document;
  const opened = openedAss(exportAssDocument(shared), {
    sha: doc.ass_import?.sha ?? "", file: doc.ass_import?.file ?? "",
    encoding: doc.ass_import?.encoding ?? "utf-8", bom: doc.ass_import?.bom ?? false, passthrough: [],
  });
  // Map exact emitted line indices for { kind: "event" } nodes so raw Dialogue/Comment
  // lines before Format: (or non-event lines) stay passthrough without shifting slots.
  const styleEndingById = new Map(shared.styles.map(style => [style.id, style.ending]));
  const eventLineToSaved = new Map<number, AegStoredEvent>();
  let lineIndex = 0;
  let slot = 0;
  for (const node of shared.nodes) {
    if (node.kind === "event") {
      const saved = aeg.events[slot++];
      if (saved) eventLineToSaved.set(lineIndex, saved);
    }
    const ending = node.kind === "style" ? (styleEndingById.get(node.styleId) ?? "\n") : (node.ending ?? "\n");
    if (ending) lineIndex++;
  }
  const passthrough: number[] = [];
  let matched = 0;
  for (const [i, event] of opened.file.events.entries()) {
    const saved = eventLineToSaved.get(event.line);
    if (saved) {
      matched++;
      if (saved.segment_id) event.id = saved.id;
      else passthrough.push(i);
    } else {
      passthrough.push(i);
    }
  }
  if (matched !== shared.events.length) throw new Error("Aeg 事件与 ASS 文件结构不一致，已停止输出");
  opened.ref.passthrough = ranges(passthrough);
  return opened;
}

function rawText(row: EditSegment, side: Lang, original?: string): string {
  const lane = row.ass?.[side];
  if (!lane && original === row[side]) return original;
  const text = serializeEventText({ plain: row[side], line: lane?.line ?? {}, inline: lane?.inline ?? [] });
  // Preserve untouched tag spelling, comments, block boundaries and unknown overrides exactly.
  if (original !== undefined && (text === original || serializeEventText(parseEventText(original)) === text))
    return original;
  return text;
}

function eventFields(lane: LaneAss, previous: Record<string, string>, format?: readonly string[]) {
  const fields = { ...previous };
  const setNumber = (name: string, value = 0) => {
    if ((Number(previous[name]) || 0) !== value) fields[name] = String(value);
  };
  setNumber("layer", lane.layer);
  setNumber("marginl", lane.margin?.[0]);
  setNumber("marginr", lane.margin?.[1]);
  setNumber("marginv", lane.margin?.[2]);
  const actorKey = format?.some(col => col.trim().toLowerCase() === "actor") && !format?.some(col => col.trim().toLowerCase() === "name")
    ? "actor"
    : "name";
  const nextActor = cleanCol(lane.actor ?? "");
  if ((previous[actorKey] ?? "").trim() !== nextActor) fields[actorKey] = nextActor;
  const nextEffect = cleanCol(lane.effect ?? "");
  if ((previous.effect ?? "") !== nextEffect) fields.effect = nextEffect;
  return fields;
}

function updatedEvent(event: AegStoredEvent, lane?: LaneAss): AegStoredEvent {
  if (!lane) return event;
  const kind = lane.comment ? "Comment" : "Dialogue";
  return {
    ...event, kind, prefix: kind === event.kind ? event.prefix : kind + ": ",
    fields: eventFields(lane, event.fields, event.format),
  };
}

function newEvent(row: EditSegment, side: Lang, parent: AegStoredEvent | undefined, used: Set<string>,
  slot?: AegStoredEvent): AegStoredEvent {
  const lane = row.ass?.[side];
  const stem = "nnk-" + row.id + "-" + side;
  let id = stem;
  for (let n = 1; used.has(id); n++) id = stem + "-" + n;
  used.add(id);
  const kind = lane?.comment ? "Comment" : "Dialogue";
  const format = slot?.format ?? [...ASS_EVENT_FIELDS];
  return {
    id, kind, segment_id: row.id, side, prefix: kind + ": ",
    format, ending: slot?.ending || "\n",
    fields: eventFields(lane ?? {}, {
      layer: "0", name: "", marginl: "0", marginr: "0", marginv: "0", effect: "",
      ...parent?.fields,
    }, format),
  };
}

/** Raw lines and endings belong to file slots. Aeg can reorder events without moving slots. */
function reconcileSlots(aeg: AegStoredDocument, groups: Map<string, AegStoredEvent[]>, tail: AegStoredEvent[]) {
  // Aeg may have moved events independently of their original slots. Keep every
  // node verbatim for text, metadata and timing changes.
  if (!tail.length && aeg.events.every(e => groups.get(e.id)?.length === 1 && groups.get(e.id)![0].id === e.id)) {
    return { nodes: aeg.nodes, events: aeg.events.map(e => groups.get(e.id)![0]) };
  }
  const nodes: AegStoredNode[] = [];
  const events: AegStoredEvent[] = [];
  let slot = 0;
  let insertAt = -1;
  let inEvents = false;
  for (const node of aeg.nodes) {
    if (node.kind !== "event") {
      nodes.push(node);
      if (node.kind === "raw") {
        if (/^\s*\[/.test(node.text)) inEvents = /^\s*\[events\]\s*$/i.test(node.text);
        if (inEvents && (/^\s*format\s*:/i.test(node.text) || insertAt < 0)) insertAt = nodes.length;
      }
      continue;
    }
    const previous = aeg.events[slot++];
    if (!previous) throw new Error("Aeg 字幕表和事件节点数量不一致");
    const group = groups.get(previous.id) ?? [];
    for (const [i, event] of group.entries()) {
      const ending = i === group.length - 1 ? node.ending : node.ending || "\n";
      nodes.push({ ...node, eventId: event.id, ending });
      events.push(event);
    }
    insertAt = nodes.length;
  }
  if (slot !== aeg.events.length) throw new Error("Aeg 字幕表和事件节点数量不一致");
  if (tail.length) {
    if (insertAt < 0) {
      nodes.push({ kind: "raw", text: "[Events]", ending: "\n" },
        { kind: "raw", text: "Format: " + ASS_EVENT_FIELDS.join(", "), ending: "\n" });
      insertAt = nodes.length;
    }
    const prev = nodes[insertAt - 1];
    if (prev && prev.kind !== "style" && !prev.ending) nodes[insertAt - 1] = { ...prev, ending: "\n" };
    const extra = tail.map(event => ({ kind: "event" as const, eventId: event.id, ending: event.ending }));
    return { events: events.concat(tail), nodes: [...nodes.slice(0, insertAt), ...extra, ...nodes.slice(insertAt)] };
  }
  return { events, nodes };
}

/** Rebind style slots after an NNK style addition, deletion or rename. */
function syncStyles(nodes: AegStoredNode[], styles: string): AegStoredNode[] {
  const sheet = importAssDocument(styles);
  const names = sheet.styles.map(s => s.fields.name ?? "");
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  const seen = new Map<string, number>();
  const slots = names.map(name => {
    const occurrence = seen.get(name) ?? 0;
    seen.set(name, occurrence + 1);
    return { kind: "style" as const, name, ...(counts.get(name)! > 1 ? { occurrence } : {}) };
  });
  const playRes = new Map<string, string>();
  let inSheetInfo = false;
  for (const node of sheet.nodes) {
    if (node.kind !== "raw") continue;
    if (/^\s*\[/.test(node.text)) { inSheetInfo = /^\s*\[script info\]\s*$/i.test(node.text); continue; }
    if (!inSheetInfo) continue;
    const m = /^\s*(playresx|playresy)\s*:\s*(.*?)\s*$/i.exec(node.text);
    if (m && m[2]) playRes.set(m[1].toLowerCase(), m[2]);
  }
  const desiredStyleFormat = sheet.styles[0]?.format;
  const out: AegStoredNode[] = [];
  let index = 0, at = -1;
  let inStyles = false;
  let inInfo = false;
  for (const node of nodes) {
    if (node.kind === "style") {
      if (index < slots.length) out.push(slots[index++]);
      at = out.length;
    } else {
      let nextNode = node;
      if (node.kind === "raw") {
        if (/^\s*\[/.test(node.text)) {
          inInfo = /^\s*\[script info\]\s*$/i.test(node.text);
          inStyles = /^\s*\[v4(?:\.00)?\+? styles\]\s*$/i.test(node.text);
          if (inStyles && desiredStyleFormat && desiredStyleFormat.length >= 23 && /^\s*\[v4 styles\]\s*$/i.test(node.text)) {
            nextNode = { ...node, text: "[V4+ Styles]" };
          }
        } else if (inInfo) {
          const m = /^(\s*)(playresx|playresy)(\s*:\s*).*$/i.exec(node.text);
          if (m && playRes.has(m[2].toLowerCase())) {
            nextNode = { ...node, text: `${m[1]}${m[2]}${m[3]}${playRes.get(m[2].toLowerCase())}` };
          }
        } else if (inStyles && desiredStyleFormat && /^\s*format\s*:/i.test(node.text)) {
          const existingCols = node.text.slice(node.text.indexOf(":") + 1).split(",").map(s => s.trim()).filter(Boolean);
          if (existingCols.length !== desiredStyleFormat.length) {
            nextNode = { ...node, text: "Format: " + desiredStyleFormat.join(", ") };
          }
        }
      }
      out.push(nextNode);
      if (node.kind === "raw" && inStyles && (at < 0 || /^\s*format\s*:/i.test(node.text))) at = out.length;
    }
  }
  if (index === slots.length) return out;
  if (at < 0) {
    at = out.findIndex(n => n.kind === "raw" && /^\s*\[events\]/i.test(n.text));
    if (at < 0) at = out.length;
    out.splice(at, 0, { kind: "raw", text: "[V4+ Styles]", ending: "\n" },
      { kind: "raw", text: "Format: " + (desiredStyleFormat ?? ["Name", "Fontname", "Fontsize"]).join(", "), ending: "\n" });
    at += 2;
  }
  return [...out.slice(0, at), ...slots.slice(index), ...out.slice(at)];
}

/** Mutate only the packed copy. The live editor keeps plain text and immutable LaneAss objects. */
export function packAegRows(base: EditDocument, packed: EditDocument): EditDocument {
  const aeg = base.aeg_document;
  if (!aeg) return packed;
  const bindings = mappedEvents(aeg);
  const previousRows = new Map([...base.subtitles, ...base.tracks.flatMap(t => t.segs)].map(row => [row.id, row]));
  const byId = new Map(aeg.events.map(event => [event.id, event]));
  const used = new Set(byId.keys());
  const groups = new Map<string, AegStoredEvent[]>();
  const tail: AegStoredEvent[] = [];
  for (const event of aeg.events) groups.set(event.id, event.segment_id ? [] : [event]);
  const aegRows = [
    ...packed.subtitles,
    ...packed.tracks.filter(t => !isScreenTextTrack(t)).flatMap(t => t.segs),
  ];
  for (const row of aegRows) {
    if (row.pos) continue;
    if (!row.id) throw new Error("共享字幕行缺少 ID");
    const prev = previousRows.get(row.id);
    const keep: SegmentAss = {};
    for (const side of sides) {
      const event = bindings.get(key(row.id, side));
      const lane = row.ass?.[side];
      const other = side === "ja" ? "zh" : "ja";
      const sibling = bindings.get(key(row.id, other));
      const text = rawText(row, side, prev?.[side]);
      row[side] = text;
      if (lane?.noFx) keep[side] = { noFx: true };
      if (event) {
        groups.get(event.id)!.unshift(updatedEvent(event, lane));
      } else if (text || lane?.after || (side === "zh" && !sibling && !row.ja && !row.ass?.ja?.after)) {
        // A split inherits the original event's fields and slot. A newly filled
        // translation goes next to its sibling. Independent rows go at the end.
        const parent = lane?.after ? byId.get(lane.after) : undefined;
        const anchor = parent ?? sibling;
        const next = newEvent(row, side, parent, used, anchor ?? aeg.events.at(-1));
        (anchor ? groups.get(anchor.id)! : tail).push(next);
      }
    }
    if (keep.ja || keep.zh) row.ass = keep;
    else delete row.ass;
    if (prev?.nnk_k_source_ass_karaoke_tag_signature && prev.ja === row.ja)
      row.nnk_k_source_ass_karaoke_tag_signature = prev.nnk_k_source_ass_karaoke_tag_signature;
  }
  const result = reconcileSlots(aeg, groups, tail);
  if (packed.styles !== base.styles) result.nodes = syncStyles(result.nodes, packed.styles ?? "");
  packed.aeg_document = { ...aeg, ...result };
  return packed;
}
