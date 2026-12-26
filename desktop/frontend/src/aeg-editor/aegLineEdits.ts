import {
  insertAssEventClonesAtOrder, removeAssEvents, updateAssEvent,
  type SharedAssEvent, type SharedSubtitleDocument,
} from "../subtitles/sharedDocument.ts";
import { projectAssTextForNnk } from "../subtitles/assTextProjection.ts";
import type { Seg } from "./types.ts";
import { aegSourceReferenceForSegment, type AegSourceReference } from "./aegSourceReference.ts";
import { formatAegAssTime, parseAegAssTime } from "./aegWorkspace.ts";
import {
  aegVideoFrameBoundsAtIndex, aegVideoLineBoundaryFrameIndex,
  type AegVideoFrameBounds,
} from "./aegVideoTransport.ts";
import type { AegCommandHandlerRegistration, AegCommandID } from "./aegCommands.ts";
import type { AegGridState } from "./aegGrid.ts";

export type AegLineEditCommandID = Extract<AegCommandID,
  | "edit/line/duplicate"
  | "edit/line/split/before" | "edit/line/split/after"
  | "edit/line/split/preserve" | "edit/line/split/estimate" | "edit/line/split/video"
  | "edit/line/join/concatenate" | "edit/line/join/keep_first" | "edit/line/join/as_karaoke"
  | "time/continuous/start" | "time/continuous/end">;

export interface AegLineEditVideoContext {
  current: AegVideoFrameBounds | null;
  frameTimes: readonly number[] | null;
  mediaDuration: number;
  editingRange: { start: number; end: number };
}

export interface AegLineEditOptions {
  caret?: number | null;
  video?: AegLineEditVideoContext | null;
}

export interface AegLineEditResult {
  changed: boolean;
  changedEventIDs: string[];
  removedEventIDs: string[];
  insertedEventIDs: string[];
  clonedSegments: Array<{ sourceID: string; cloneID: string }>;
  removedSegmentIDs: string[];
  textSelection?: { start: number; end: number };
}

export type AegLineEditSegmentArrays = Seg[][];

const commandIDs: readonly AegLineEditCommandID[] = [
  "edit/line/duplicate", "edit/line/split/before", "edit/line/split/after",
  "edit/line/split/preserve", "edit/line/split/estimate", "edit/line/split/video",
  "edit/line/join/concatenate", "edit/line/join/keep_first", "edit/line/join/as_karaoke",
  "time/continuous/start", "time/continuous/end",
];

const emptyResult = (): AegLineEditResult => ({
  changed: false, changedEventIDs: [], removedEventIDs: [], insertedEventIDs: [],
  clonedSegments: [], removedSegmentIDs: [],
});

function orderedEvents(document: SharedSubtitleDocument): SharedAssEvent[] {
  const byID = new Map(document.events.map(event => [event.id, event]));
  return document.eventOrder.flatMap(id => {
    const event = byID.get(id);
    return event ? [event] : [];
  });
}

function allSegments(arrays: AegLineEditSegmentArrays): Seg[] {
  return arrays.flat();
}

function timeMs(value: string | undefined): number {
  const seconds = parseAegAssTime(value ?? "");
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0;
}

function setEventTimes(document: SharedSubtitleDocument, event: SharedAssEvent, startMs: number, endMs: number): void {
  updateAssEvent(document, event.id, {
    fields: { start: formatAegAssTime(startMs / 1000), end: formatAegAssTime(endMs / 1000) },
  });
}

function segmentLangForEvent(segment: Seg, eventID: string): "ja" | "zh" | null {
  if (segment.ass_event_ids?.ja === eventID) return "ja";
  if (segment.ass_event_ids?.zh === eventID) return "zh";
  return null;
}

function sourceReferenceForEvent(
  event: SharedAssEvent,
  segment: Seg | undefined,
  document: SharedSubtitleDocument,
  lang: "ja" | "zh" | null,
): AegSourceReference | null {
  if (segment) return aegSourceReferenceForSegment(segment, document);
  return lang === "ja" ? { text: event.text, lowConfidence: false } : null;
}

function mappedSegment(eventID: string, arrays: AegLineEditSegmentArrays): Seg | undefined {
  return allSegments(arrays).find(segment => Object.values(segment.ass_event_ids ?? {}).includes(eventID));
}

function segmentArrayFor(segment: Seg, arrays: AegLineEditSegmentArrays): Seg[] | undefined {
  return arrays.find(array => array.includes(segment));
}

function invalidateJoinedSegment(
  segment: Seg,
  arrays: AegLineEditSegmentArrays,
  removedSegmentIDs: string[],
): void {
  delete segment.k;
  delete segment.words;
  if (Object.values(segment.ass_event_ids ?? {}).some(Boolean)) return;
  const array = segmentArrayFor(segment, arrays);
  if (!array) return;
  const index = array.indexOf(segment);
  if (index < 0) return;
  array.splice(index, 1);
  if (segment.id) removedSegmentIDs.push(segment.id);
}

function cloneWords(value: unknown[] | undefined): unknown[] | undefined {
  if (!value) return undefined;
  try { return structuredClone(value); } catch { return [...value]; }
}

function setSourceReference(segment: Seg, reference: AegSourceReference): void {
  segment.aeg_source_reference = { ...reference };
}

function cloneSegmentForEvent(
  source: Seg,
  lang: "ja" | "zh",
  event: SharedAssEvent,
  reference: AegSourceReference,
): Seg {
  const clone: Seg = {
    id: `aeg-${event.id}`,
    t0: parseAegAssTime(event.fields.start),
    t1: parseAegAssTime(event.fields.end),
    ja: lang === "ja" ? projectAssTextForNnk(event.text).text : projectAssTextForNnk(reference.text).text,
    zh: lang === "zh" ? projectAssTextForNnk(event.text).text : "",
    ass_event_ids: { [lang]: event.id },
  };
  if (source.k) clone.k = source.k.map(unit => ({ ...unit }));
  const words = cloneWords(source.words);
  if (words) clone.words = words;
  if (source.low_conf) clone.low_conf = true;
  clone.aeg_source_reference = { ...reference };
  return clone;
}

function attachCloneSegment(
  source: Seg | undefined,
  event: SharedAssEvent,
  lang: "ja" | "zh" | null,
  reference: AegSourceReference | null,
  arrays: AegLineEditSegmentArrays,
  result: AegLineEditResult,
): void {
  if (!source || !lang || !reference) return;
  const destination = segmentArrayFor(source, arrays) ?? arrays[0];
  if (!destination) return;
  const clone = cloneSegmentForEvent(source, lang, event, reference);
  destination.push(clone);
  result.clonedSegments.push({ sourceID: source.id ?? "", cloneID: clone.id ?? "" });
}

function selectedBlocks(events: readonly SharedAssEvent[], selected: ReadonlySet<string>): SharedAssEvent[][] {
  const blocks: SharedAssEvent[][] = [];
  let block: SharedAssEvent[] = [];
  for (const event of events) {
    if (selected.has(event.id)) block.push(event);
    else if (block.length) { blocks.push(block); block = []; }
  }
  if (block.length) blocks.push(block);
  return blocks;
}

function duplicateRows(
  document: SharedSubtitleDocument,
  state: AegGridState,
  arrays: AegLineEditSegmentArrays,
  result: AegLineEditResult,
  shift: "none" | "before" | "after",
  video: AegLineEditVideoContext | null | undefined,
): void {
  const events = orderedEvents(document);
  const selectedEvents = events.filter(event => state.selectedEventIDs.has(event.id));
  if (!selectedEvents.length || (shift !== "none" && !video?.current)) return;
  const blocks = selectedBlocks(events, state.selectedEventIDs);
  const inserted: SharedAssEvent[] = [];
  for (const block of blocks) {
    const lastIndex = document.eventOrder.indexOf(block.at(-1)!.id);
    const clones = insertAssEventClonesAtOrder(document, lastIndex + 1, block);
    for (let index = 0; index < block.length; index++) {
      const source = block[index];
      const clone = clones[index];
      const segment = mappedSegment(source.id, arrays);
      const lang = segment ? segmentLangForEvent(segment, source.id) : null;
      const reference = sourceReferenceForEvent(source, segment, document, lang);
      const previousStart = source.fields.start;
      const previousEnd = source.fields.end;
      if (shift !== "none") splitEventAtCurrentFrame(document, source, clone, shift, video!);
      const sourceTimeChanged = source.fields.start !== previousStart || source.fields.end !== previousEnd;
      if (sourceTimeChanged && segment && lang && reference) {
        setSourceReference(segment, reference);
        segment.t0 = timeMs(source.fields.start) / 1000;
        segment.t1 = timeMs(source.fields.end) / 1000;
        result.changedEventIDs.push(source.id);
      }
      attachCloneSegment(segment, clone, lang, reference, arrays, result);
      inserted.push(clone);
    }
  }
  if (!inserted.length) return;
  state.selectedEventIDs = new Set(inserted.map(event => event.id));
  state.activeEventID = inserted[0].id;
  state.selectionAnchorEventID = inserted[0].id;
  result.insertedEventIDs.push(...inserted.map(event => event.id));
  result.changedEventIDs.push(...inserted.map(event => event.id));
  result.changed = true;
}

function splitEventAtCurrentFrame(
  document: SharedSubtitleDocument,
  source: SharedAssEvent,
  clone: SharedAssEvent,
  direction: "before" | "after",
  video: AegLineEditVideoContext,
): boolean {
  const current = video.current;
  const frameTimes = video.frameTimes;
  if (!current || !frameTimes?.length) return false;
  const currentFrameTimeMs = Number.isInteger(current.frameIndex) && current.frameIndex >= 0
    && current.frameIndex < frameTimes.length ? Math.round(frameTimes[current.frameIndex] * 1000) : Number.NaN;
  const inLine = Number.isFinite(currentFrameTimeMs)
    && timeMs(source.fields.start) <= currentFrameTimeMs
    && timeMs(source.fields.end) > currentFrameTimeMs;
  if (!inLine) {
    setEventTimes(document, clone, current.startMs, current.endMs);
    return false;
  }
  const boundary = direction === "before" ? current.startMs : current.endMs;
  setEventTimes(document, source, timeMs(source.fields.start), boundary);
  setEventTimes(document, clone, boundary, timeMs(clone.fields.end));
  return true;
}

function safeCaretBoundary(text: string, requested: number): number {
  let offset = Math.max(0, Math.min(text.length, Math.trunc(requested)));
  if (offset > 0 && offset < text.length) {
    const before = text.charCodeAt(offset - 1);
    const after = text.charCodeAt(offset);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) offset--;
  }
  return offset;
}

function splitText(text: string, caret: number): { left: string; right: string } {
  const offset = safeCaretBoundary(text, caret);
  return { left: text.slice(0, offset).trimEnd(), right: text.slice(offset).trimStart() };
}

function splitTextEvent(
  document: SharedSubtitleDocument,
  state: AegGridState,
  arrays: AegLineEditSegmentArrays,
  result: AegLineEditResult,
  mode: "preserve" | "estimate" | "video",
  caret: number | null | undefined,
  video: AegLineEditVideoContext | null | undefined,
): void {
  const active = document.events.find(event => event.id === state.activeEventID);
  if (!active || caret === null || caret === undefined) return;
  if (mode !== "preserve" && (!video?.current || !video.frameTimes?.length)) return;
  const originalText = active.text;
  const { left, right } = splitText(originalText, caret);
  const activeIndex = document.eventOrder.indexOf(active.id);
  if (activeIndex < 0) return;
  const originalStart = timeMs(active.fields.start);
  const originalEnd = timeMs(active.fields.end);
  const segment = mappedSegment(active.id, arrays);
  const lang = segment ? segmentLangForEvent(segment, active.id) : null;
  const reference = sourceReferenceForEvent(active, segment, document, lang);
  const clone = insertAssEventClonesAtOrder(document, activeIndex + 1, [active])[0];
  updateAssEvent(document, active.id, { text: left });
  updateAssEvent(document, clone.id, { text: right });

  let splitMs: number | null = null;
  if (mode === "estimate") {
    const encoder = new TextEncoder();
    const leftBytes = encoder.encode(left).length;
    const rightBytes = encoder.encode(right).length;
    const totalBytes = leftBytes + rightBytes;
    if (totalBytes > 0) splitMs = originalStart
      + Math.trunc((originalEnd - originalStart) * (leftBytes / totalBytes));
  } else if (mode === "video") {
    splitMs = videoSplitBoundary(originalStart, originalEnd, video!);
  }
  if (splitMs !== null) {
    setEventTimes(document, active, originalStart, splitMs);
    setEventTimes(document, clone, splitMs, originalEnd);
  }

  if (segment && lang && reference) {
    setSourceReference(segment, reference);
    segment[lang] = projectAssTextForNnk(left).text;
    if (splitMs !== null) {
      segment.t0 = originalStart / 1000;
      segment.t1 = splitMs / 1000;
    }
    attachCloneSegment(segment, clone, lang, reference, arrays, result);
  }
  result.insertedEventIDs.push(clone.id);
  result.changedEventIDs.push(active.id, clone.id);
  result.textSelection = { start: left.length, end: left.length };
  result.changed = true;
}

function videoSplitBoundary(startMs: number, endMs: number, video: AegLineEditVideoContext): number | null {
  const current = video.current;
  const frameTimes = video.frameTimes;
  if (!current || !frameTimes?.length) return null;
  const startFrame = aegVideoLineBoundaryFrameIndex(frameTimes, startMs / 1000, "start", video.editingRange);
  const endFrame = aegVideoLineBoundaryFrameIndex(frameTimes, endMs / 1000, "end", video.editingRange);
  if (startFrame === null || endFrame === null) return null;
  const frameIndex = Math.max(startFrame, Math.min(endFrame, current.frameIndex));
  const bounds = aegVideoFrameBoundsAtIndex(frameTimes, frameIndex, video.mediaDuration, video.editingRange);
  if (!bounds) return null;
  return Math.max(startMs, Math.min(endMs, bounds.endMs));
}

function joinRows(
  document: SharedSubtitleDocument,
  state: AegGridState,
  arrays: AegLineEditSegmentArrays,
  result: AegLineEditResult,
  mode: "concatenate" | "keep_first" | "as_karaoke",
): void {
  const events = orderedEvents(document);
  const selected = events.filter(event => state.selectedEventIDs.has(event.id));
  if (selected.length < 2 || selected.length !== state.selectedEventIDs.size) return;
  const first = selected[0];
  const firstSegment = mappedSegment(first.id, arrays);
  const firstLang = firstSegment ? segmentLangForEvent(firstSegment, first.id)
    : selected.slice(1).map(event => {
      const segment = mappedSegment(event.id, arrays);
      return segment ? segmentLangForEvent(segment, event.id) : null;
    }).find((lang): lang is "ja" | "zh" => lang !== null) ?? null;
  const references = selected.flatMap(event => {
    const segment = mappedSegment(event.id, arrays);
    const lang = segment ? segmentLangForEvent(segment, event.id) : null;
    const reference = sourceReferenceForEvent(event, segment, document, lang);
    return reference ? [reference] : [];
  });
  const mergedReference = references.length ? {
    text: references.map(reference => reference.text).join(" "),
    lowConfidence: references.some(reference => reference.lowConfidence),
  } : null;
  const mergedSourceText = mergedReference ? projectAssTextForNnk(mergedReference.text).text : "";
  const nextText = mode === "concatenate"
    ? selected.map(event => event.text).join(" ")
    : mode === "keep_first" ? first.text
      : selected.map(event => `{\\k${Math.trunc((timeMs(event.fields.end) - timeMs(event.fields.start)) / 10)}}${event.text}`).join("");
  const maxEnd = Math.max(...selected.map(event => timeMs(event.fields.end)));
  updateAssEvent(document, first.id, {
    text: nextText,
    fields: { end: formatAegAssTime(maxEnd / 1000) },
  });
  const removed = selected.slice(1);
  const removedIDs = new Set(removed.map(event => event.id));
  removeAssEvents(document, removedIDs);

  const affectedSegments = new Set(selected.flatMap(event => {
    const segment = mappedSegment(event.id, arrays);
    return segment ? [segment] : [];
  }));
  const removedSegmentIDs: string[] = [];
  if (firstSegment && firstLang) {
    if (mergedReference) setSourceReference(firstSegment, mergedReference);
    firstSegment[firstLang] = projectAssTextForNnk(nextText).text;
    if (firstLang === "zh") firstSegment.ja = mergedSourceText;
    firstSegment.t0 = timeMs(first.fields.start) / 1000;
    firstSegment.t1 = maxEnd / 1000;
    if (references.some(reference => reference.lowConfidence)) firstSegment.low_conf = true;
    else delete firstSegment.low_conf;
    for (const selectedEvent of selected) {
      const segment = mappedSegment(selectedEvent.id, arrays);
      if (!segment) continue;
      const lang = segmentLangForEvent(segment, selectedEvent.id);
      if (!lang) continue;
      if (selectedEvent.id !== first.id) {
        delete segment.ass_event_ids?.[lang];
        segment[lang] = "";
      }
      if (segment !== firstSegment) invalidateJoinedSegment(segment, arrays, removedSegmentIDs);
    }
    if (mode !== "keep_first" || selected.length > 1) {
      delete firstSegment.k;
      delete firstSegment.words;
    }
  } else if (affectedSegments.size) {
    const destination = segmentArrayFor([...affectedSegments][0], arrays) ?? arrays[0];
    if (destination) {
      const merged: Seg = {
        id: `aeg-${first.id}`,
        t0: timeMs(first.fields.start) / 1000,
        t1: maxEnd / 1000,
        ja: firstLang === "ja" ? projectAssTextForNnk(nextText).text
          : firstLang === "zh" ? mergedSourceText : "",
        zh: firstLang === "zh" ? projectAssTextForNnk(nextText).text : "",
        ...(firstLang ? { ass_event_ids: { [firstLang]: first.id } } : {}),
      };
      if (mergedReference) merged.aeg_source_reference = { ...mergedReference };
      if (references.some(reference => reference.lowConfidence)) merged.low_conf = true;
      destination.push(merged);
    }
    for (const segment of affectedSegments) {
      for (const key of Object.keys(segment.ass_event_ids ?? {}) as ("ja" | "zh")[]) {
        if (removedIDs.has(segment.ass_event_ids?.[key] ?? "")) {
          delete segment.ass_event_ids?.[key];
          segment[key] = "";
        }
      }
      if (segment !== firstSegment) invalidateJoinedSegment(segment, arrays, removedSegmentIDs);
    }
  }

  state.selectedEventIDs = new Set([first.id]);
  state.activeEventID = first.id;
  state.selectionAnchorEventID = first.id;
  result.removedEventIDs.push(...removed.map(event => event.id));
  result.removedSegmentIDs.push(...removedSegmentIDs);
  result.changedEventIDs.push(first.id, ...removed.map(event => event.id));
  result.changed = true;
}

function adjoinableSelectionIndexes(eventIDs: readonly string[], selectedEventIDs: ReadonlySet<string>): number[] | null {
  if (!selectedEventIDs.size) return null;
  const indexesByID = new Map(eventIDs.map((id, index) => [id, index]));
  const indexes = [...selectedEventIDs].map(id => indexesByID.get(id) ?? -1).sort((left, right) => left - right);
  if (indexes.some(index => index < 0)) return null;
  if (indexes.length === 1 || indexes.length === eventIDs.length
    || indexes.every((index, offset) => offset === 0 || index === indexes[offset - 1] + 1)) return indexes;
  return null;
}

function continuousTimes(
  document: SharedSubtitleDocument,
  state: AegGridState,
  mode: "start" | "end",
  result: AegLineEditResult,
): void {
  const events = orderedEvents(document);
  const indexes = adjoinableSelectionIndexes(events.map(event => event.id), state.selectedEventIDs);
  if (!indexes) return;
  const selectedIDs = new Set(indexes.map(index => events[index].id));
  const changed: string[] = [];
  for (const index of indexes) {
    const event = events[index];
    if (mode === "start") {
      const previous = events[index - 1];
      if (previous && (indexes.length === 1 || selectedIDs.has(previous.id))
        && previous.fields.end !== event.fields.start) {
        updateAssEvent(document, event.id, { fields: { start: previous.fields.end ?? "" } });
        changed.push(event.id);
      }
    } else {
      const next = events[index + 1];
      if (next && (indexes.length === 1 || selectedIDs.has(next.id))
        && next.fields.start !== event.fields.end) {
        updateAssEvent(document, event.id, { fields: { end: next.fields.start ?? "" } });
        changed.push(event.id);
      }
    }
  }
  if (!changed.length) return;
  result.changed = true;
  result.changedEventIDs.push(...changed);
}

/** Apply one ticket-37 edit to the live document and the caller-owned NNK metadata arrays. */
export function applyAegLineEdit(
  commandID: AegLineEditCommandID,
  document: SharedSubtitleDocument,
  state: AegGridState,
  arrays: AegLineEditSegmentArrays,
  options: AegLineEditOptions = {},
): AegLineEditResult {
  const result = emptyResult();
  switch (commandID) {
    case "edit/line/duplicate": duplicateRows(document, state, arrays, result, "none", options.video); break;
    case "edit/line/split/before": duplicateRows(document, state, arrays, result, "before", options.video); break;
    case "edit/line/split/after": duplicateRows(document, state, arrays, result, "after", options.video); break;
    case "edit/line/split/preserve": splitTextEvent(document, state, arrays, result, "preserve", options.caret, options.video); break;
    case "edit/line/split/estimate": splitTextEvent(document, state, arrays, result, "estimate", options.caret, options.video); break;
    case "edit/line/split/video": splitTextEvent(document, state, arrays, result, "video", options.caret, options.video); break;
    case "edit/line/join/concatenate": joinRows(document, state, arrays, result, "concatenate"); break;
    case "edit/line/join/keep_first": joinRows(document, state, arrays, result, "keep_first"); break;
    case "edit/line/join/as_karaoke": joinRows(document, state, arrays, result, "as_karaoke"); break;
    case "time/continuous/start": continuousTimes(document, state, "start", result); break;
    case "time/continuous/end": continuousTimes(document, state, "end", result); break;
  }
  return result;
}

export function canRunAegLineEdit(
  commandID: AegLineEditCommandID,
  document: SharedSubtitleDocument,
  state: AegGridState,
  video?: AegLineEditVideoContext | null,
): boolean {
  const selectionCount = [...state.selectedEventIDs].filter(id => document.eventOrder.includes(id)).length;
  if (commandID === "edit/line/duplicate") return selectionCount > 0;
  if (commandID === "edit/line/split/before" || commandID === "edit/line/split/after")
    return selectionCount > 0 && !!video?.current;
  if (commandID === "edit/line/split/preserve") return selectionCount > 0 && !!state.activeEventID;
  if (commandID === "edit/line/split/estimate" || commandID === "edit/line/split/video")
    return selectionCount > 0 && !!state.activeEventID && !!video?.current && !!video.frameTimes?.length;
  if (commandID.startsWith("edit/line/join/")) return selectionCount > 1;
  return adjoinableSelectionIndexes(orderedEvents(document).map(event => event.id), state.selectedEventIDs) !== null;
}

function cloneSegmentArrays(arrays: AegLineEditSegmentArrays): AegLineEditSegmentArrays {
  return arrays.map(array => array.map(segment => ({
    ...segment,
    ...(segment.ass_event_ids ? { ass_event_ids: { ...segment.ass_event_ids } } : {}),
    ...(segment.k ? { k: segment.k.map(unit => ({ ...unit })) } : {}),
    ...(segment.words ? { words: cloneWords(segment.words) } : {}),
    ...(segment.aeg_source_reference ? { aeg_source_reference: { ...segment.aeg_source_reference } } : {}),
  })));
}

export interface AegLineEditCommandHost {
  register(id: AegLineEditCommandID, handler: AegCommandHandlerRegistration): () => void;
  getSegmentArrays(): AegLineEditSegmentArrays;
  getCaret(): number | null;
  getVideo(): AegLineEditVideoContext | null;
  prepare(): void;
  beforeCommit(candidate: SharedSubtitleDocument): boolean;
  afterCommit(result: AegLineEditResult): void;
}

/** Register menu, grid hotkey and Text-context line edits behind one transaction seam. */
export function registerAegLineEditCommands(
  document: SharedSubtitleDocument,
  state: AegGridState,
  host: AegLineEditCommandHost,
): (() => void)[] {
  return commandIDs.map(commandID => host.register(commandID, {
    execute: () => {
      host.prepare();
      const video = host.getVideo();
      const options: AegLineEditOptions = {
        ...(commandID.startsWith("edit/line/split/") && commandID !== "edit/line/split/before"
          && commandID !== "edit/line/split/after" ? { caret: host.getCaret() } : {}),
        video,
      };
      const candidate = structuredClone(document);
      const candidateState = { ...state, selectedEventIDs: new Set(state.selectedEventIDs) };
      const preview = applyAegLineEdit(commandID, candidate, candidateState,
        cloneSegmentArrays(host.getSegmentArrays()), options);
      if (!preview.changed || !host.beforeCommit(candidate)) return;
      const result = applyAegLineEdit(commandID, document, state, host.getSegmentArrays(), options);
      if (result.changed) host.afterCommit(result);
    },
    enabled: () => canRunAegLineEdit(commandID, document, state, host.getVideo()),
  }));
}
