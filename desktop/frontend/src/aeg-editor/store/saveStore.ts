import { createStore } from "../../common/createStore.ts";
import { documents, type DocumentSaveOutcome } from "../../bridge/documents.ts";
import type { EditDocument } from "../../documents/types.ts";
import { captureEditorSession, getLoadedDocument, isCurrentEditorSession, notifySaved, setLoadedDocument } from "../session.ts";
import { docStore, type AegDocumentState } from "./docStore.ts";
import { toast } from "./uiStore.ts";
import {
  commonStylesForAegDocument, saveAegDocumentExtension, serializeAegSharedSegment, serializeAegSharedTrack,
} from "../aegDocumentFormat.ts";

export interface AegSaveState {
  dirty: boolean;
  saving: boolean;
  conflicted: boolean;
  stateText: string;
  stateCls: "" | "dirty" | "bad";
}

export type SaveResult =
  | { kind: "saved" }
  | { kind: "unchanged" }
  | { kind: "conflict"; error?: unknown }
  | { kind: "failed"; error?: unknown }
  | { kind: "cancelled" };

export const saveStore = createStore<AegSaveState>({ dirty: false, saving: false, conflicted: false, stateText: "已加载", stateCls: "" });
let backupCurrent: string | null = null;

type DocumentState = Omit<AegDocumentState, "peaks" | "version">;

function content(base: EditDocument, state?: DocumentState) {
  const rows = state
    ? [state.segs, state.tracks, state.trackMeta, state.effects, state.title, state.assDocument]
    : [base.subtitles, base.tracks, base.track_meta, base.effects, base.title,
      base.styles, base.aeg_document, base.ass_document];
  return JSON.stringify([rows, base.version_source, base.projection, base.edit_baseline,
    base.nnk_k_source_segment_ids, base.project_metadata, base.import_role, base.original_output_enabled,
    base.ass_import],
    (_, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

export function markBackupDraft(current: EditDocument, draft: EditDocument, hydrate: () => DocumentState) {
  // Reuse generated Aeg row identities for identical NNK rows without stored IDs.
  backupCurrent = content(current, content(current) === content(draft) ? docStore.get() : hydrate());
  markDirty();
}

let editGeneration = 0;
let activeSave: { identity: ReturnType<typeof captureEditorSession>; promise: Promise<SaveResult> } | null = null;
let saveTimer: ReturnType<typeof setInterval> | undefined;

const setStateText = (stateText: string, stateCls: AegSaveState["stateCls"] = "") => saveStore.set({ stateText, stateCls });
export const setLoadedState = () => { saveStore.set({ dirty: false, saving: false, conflicted: false }); setStateText("已加载"); };
export function resetSaveSession() {
  backupCurrent = null;
  editGeneration = 0;
  activeSave = null;
  saveStore.set({ dirty: false, saving: false, conflicted: false, stateText: "正在加载", stateCls: "" });
}

export function markDirty() {
  editGeneration++;
  saveStore.set({ dirty: true });
  if (!saveStore.get().conflicted) setStateText("有未保存更改 · Ctrl+S 保存", "dirty");
}

function savePayload(): EditDocument {
  const base = getLoadedDocument();
  if (!base) throw new Error("Aeg 文档尚未加载");
  const state = docStore.get();
  if (!state.assDocument) throw new Error("Aeg ASS 工作视图尚未加载");
  const { ass_document: _legacyAssDocument, ...sharedBase } = base;
  const aegDocument = saveAegDocumentExtension(state.assDocument, {
    ...sharedBase,
    subtitles: state.segs,
    tracks: state.tracks,
    track_meta: state.trackMeta ?? base.track_meta,
  });
  return {
    ...sharedBase,
    rev: state.rev,
    title: state.title,
    subtitles: state.segs.map(serializeAegSharedSegment),
    tracks: state.tracks.map(serializeAegSharedTrack),
    track_meta: state.trackMeta ?? base.track_meta,
    effects: state.effects,
    styles: commonStylesForAegDocument(state.assDocument),
    aeg_document: aegDocument,
    // Request only. A missing override can be an intentional return to the lane style.
    aeg_styles_authoritative: true,
  };
}

function toSaveResult(outcome: DocumentSaveOutcome): SaveResult {
  return outcome.kind === "saved" ? { kind: "saved" }
    : outcome.kind === "conflict" ? { kind: "conflict", error: outcome.error }
      : outcome.kind === "failed" ? { kind: "failed", error: outcome.error } : { kind: "cancelled" };
}

export function doSave(): Promise<SaveResult> {
  const identity = captureEditorSession();
  const current = activeSave;
  if (current && isCurrentEditorSession(current.identity)) {
    return current.promise.then(result => isCurrentEditorSession(identity) && saveStore.get().dirty && !saveStore.get().conflicted
      ? doSave() : result);
  }
  if (saveStore.get().conflicted) return Promise.resolve({ kind: "conflict" });
  if (!saveStore.get().dirty) return Promise.resolve({ kind: "unchanged" });
  const generation = editGeneration;
  let payload: EditDocument;
  try { payload = savePayload(); }
  catch (error) { return Promise.resolve({ kind: "failed", error }); }
  if (backupCurrent && content(getLoadedDocument()!, docStore.get()) === backupCurrent) {
    backupCurrent = null;
    setLoadedState();
    return Promise.resolve({ kind: "unchanged" });
  }
  saveStore.set({ saving: true });
  setStateText("保存中…", "dirty");
  let task!: Promise<SaveResult>;
  task = (async () => {
    let result: SaveResult = { kind: "failed", error: new Error("文档保存未完成") };
    try {
      const outcome = await documents.saveWorkingCopy(identity.documentID, payload);
      result = toSaveResult(outcome);
      if (!isCurrentEditorSession(identity)) return result;
      if (outcome.kind === "saved") {
        if (!setLoadedDocument(outcome.document, false, identity)) return result;
        backupCurrent = null;
        docStore.set({ rev: outcome.document.rev });
        notifySaved();
        const changed = editGeneration !== generation;
        saveStore.set({ dirty: changed, conflicted: false });
        const now = new Date();
        setStateText(changed ? "有未保存更改 · Ctrl+S 保存" : `已保存 ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`,
          changed ? "dirty" : "");
      } else if (outcome.kind === "conflict") {
        saveStore.set({ dirty: true, conflicted: true });
        setStateText("版本冲突，已停止保存", "bad");
        toast("其他窗口已保存过这个文档，请关闭后重新打开", true);
      } else if (outcome.kind === "failed") {
        saveStore.set({ dirty: true });
        setStateText("保存失败 · Ctrl+S 重试", "bad");
      } else saveStore.set({ dirty: true });
    } catch (error) {
      result = { kind: "failed", error };
      if (isCurrentEditorSession(identity)) { saveStore.set({ dirty: true }); setStateText("保存失败 · Ctrl+S 重试", "bad"); }
    } finally {
      if (isCurrentEditorSession(identity)) saveStore.set({ saving: false });
      if (activeSave?.promise === task) activeSave = null;
    }
    if (isCurrentEditorSession(identity) && saveStore.get().dirty && !saveStore.get().conflicted
      && editGeneration !== generation) return doSave();
    return result;
  })();
  activeSave = { identity, promise: task };
  return task;
}

export async function flushSave(): Promise<SaveResult> {
  let attempts = 0;
  let latest: SaveResult = { kind: "unchanged" };
  while ((saveStore.get().dirty || saveStore.get().saving) && attempts++ < 40) {
    if (saveStore.get().conflicted) return { kind: "conflict" };
    if (!saveStore.get().saving) latest = await doSave();
    else if (activeSave && isCurrentEditorSession(activeSave.identity)) latest = await activeSave.promise;
    else await new Promise(resolve => setTimeout(resolve, 200));
    if (["failed", "conflict", "cancelled"].includes(latest.kind)) return latest;
  }
  if (saveStore.get().dirty || saveStore.get().saving) return { kind: "failed", error: new Error("保存仍未完成") };
  return latest;
}

export async function manualSave(): Promise<SaveResult> {
  const state = saveStore.get();
  if (state.conflicted) { toast("版本冲突，无法保存，请关闭并重新打开文档", true); return { kind: "conflict" }; }
  if (!state.dirty && !state.saving) { toast("没有需要保存的更改"); return { kind: "unchanged" }; }
  return flushSave();
}

export function startAutosave(ms: number) {
  clearInterval(saveTimer);
  saveTimer = setInterval(() => { const state = saveStore.get(); if (!backupCurrent && state.dirty && !state.saving && !state.conflicted) void doSave(); }, ms);
  return () => clearInterval(saveTimer);
}
