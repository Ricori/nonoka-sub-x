import { bumpDoc, docStore } from "../store/docStore.ts";
import { playStore } from "../store/playStore.ts";
import { restoreSelection, selStore, setSelectionSegs } from "../store/selectionStore.ts";
import { markDirty } from "../store/saveStore.ts";
import { toast } from "../store/uiStore.ts";
import { seek } from "./playback.ts";
import { syncSubs } from "./subtitles.ts";
import type { Snapshot, Track } from "../types.ts";
import type { Seg } from "../types.ts";
import { aegStyleStorageName, setAegStyleStorageName } from "../../subtitles/aegStyleStorage.ts";

const history: Snapshot[] = [];
const redoStack: Snapshot[] = [];
let revision = 0;
let pendingSnapshot: Snapshot | null = null;
// Native Limits/Undo Levels=50 counts the current state; this array stores only undoable prior states.
export const AEG_UNDO_HISTORY_LIMIT = 49;

export function resetHistory() {
  history.length = 0;
  redoStack.length = 0;
  pendingSnapshot = null;
  revision++;
}
export const historyRevision = () => revision;

function cloneSegments(segments: Seg[]): Seg[] {
  return segments.map(segment => ({ ...segment,
    ...(segment.ass_event_ids ? { ass_event_ids: { ...segment.ass_event_ids } } : {}),
    ...(segment.aeg_source_reference ? { aeg_source_reference: { ...segment.aeg_source_reference } } : {}),
  }));
}

export function snapshot(): Snapshot {
  const state = docStore.get();
  const selection = selStore.get();
  return {
    segs: cloneSegments(state.segs),
    tracks: state.tracks.map(track => ({ ...track, ja: { ...track.ja }, zh: { ...track.zh }, segs: cloneSegments(track.segs) })) as Track[],
    trackMeta: state.trackMeta ? { ...state.trackMeta, ja: { ...state.trackMeta.ja }, zh: { ...state.trackMeta.zh } } : null,
    effects: structuredClone(state.effects), styles: state.styles,
    assDocument: state.assDocument ? structuredClone(state.assDocument) : null,
    legacyOriginalOutputEnabled: state.legacyOriginalOutputEnabled,
    curTrack: selection.curTrack, sel: selection.sel, t: playStore.get().t,
  };
}

function pushSnapshot(value = snapshot()) {
  history.push(value);
  if (history.length > AEG_UNDO_HISTORY_LIMIT) history.shift();
  redoStack.length = 0;
  revision++;
}

export const pushHistory = () => pushSnapshot();
export const armPending = () => { pendingSnapshot = snapshot(); };
export const disarmPending = () => { pendingSnapshot = null; };
export function commitPending() { if (pendingSnapshot) { pushSnapshot(pendingSnapshot); pendingSnapshot = null; } }

function applySnapshot(value: Snapshot) {
  let assDocument = value.assDocument ? structuredClone(value.assDocument) : null;
  const activeStorageName = aegStyleStorageName(docStore.get().assDocument);
  if (assDocument && activeStorageName && aegStyleStorageName(assDocument) !== activeStorageName)
    assDocument = setAegStyleStorageName(assDocument, activeStorageName);
  docStore.set({
    segs: value.segs, tracks: value.tracks, trackMeta: value.trackMeta, effects: value.effects,
    styles: value.styles, assDocument,
    legacyOriginalOutputEnabled: value.legacyOriginalOutputEnabled,
  });
  const currentTrack = Math.min(value.curTrack, docStore.get().tracks.length - 1);
  restoreSelection(currentTrack, -1);
  const currentSegments = currentTrack < 0 ? docStore.get().segs : docStore.get().tracks[currentTrack]?.segs ?? [];
  const selectedIndex = Math.min(value.sel, currentSegments.length - 1);
  if (selectedIndex >= 0) setSelectionSegs([currentSegments[selectedIndex]]);
  bumpDoc();
  syncSubs();
  seek(value.t);
  markDirty();
}

export function undo() {
  const value = history.pop();
  if (!value) { toast("没有可撤销的操作"); return; }
  revision++;
  redoStack.push(snapshot());
  applySnapshot(value);
  toast("已撤销");
}

export function redo() {
  const value = redoStack.pop();
  if (!value) { toast("没有可重做的操作"); return; }
  revision++;
  history.push(snapshot());
  applySnapshot(value);
  toast("已重做");
}
