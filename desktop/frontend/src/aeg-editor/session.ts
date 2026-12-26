import { Events } from "@wailsio/runtime";
import type { MediaEntry } from "../bridge/library.ts";
import type { EditDocument } from "../documents/types.ts";
import type { Theme } from "../app/types.ts";
import { createStore } from "../common/createStore.ts";

export interface AegSessionIdentity {
  mediaID: string;
  documentID: string;
  sessionGeneration: number;
  documentLoadRequestGeneration: number;
}

interface AegEditorSession {
  media: MediaEntry | null;
  document: EditDocument | null;
  documentID: string;
  configuredDocumentID: string;
  documentLoadGeneration: number;
  sessionGeneration: number;
  documentLoadRequestGeneration: number;
  theme: Theme;
  onClose: () => void;
  onSaved: () => void;
  toggleTheme: () => void;
}

const noop = () => undefined;
let leaving = false;
export const editorSession = createStore<AegEditorSession>({
  media: null, document: null, documentID: "", configuredDocumentID: "", documentLoadGeneration: 0,
  sessionGeneration: 0, documentLoadRequestGeneration: 0, theme: "light",
  onClose: noop, onSaved: noop, toggleTheme: noop,
});

export function configureAegSession(options: {
  media: MediaEntry;
  documentID?: string;
  theme: Theme;
  onClose(): void;
  onSaved(): void;
  toggleTheme(): void;
}) {
  const current = editorSession.get();
  const configuredDocumentID = options.documentID || options.media.id;
  const startsNewSession = leaving || current.media?.id !== options.media.id
    || current.configuredDocumentID !== configuredDocumentID;
  leaving = false;
  editorSession.set({
    ...options,
    documentID: startsNewSession ? configuredDocumentID : current.documentID,
    configuredDocumentID,
    ...(startsNewSession ? {
      document: null,
      sessionGeneration: current.sessionGeneration + 1,
      documentLoadRequestGeneration: current.documentLoadRequestGeneration + 1,
    } : {}),
  });
}

export const getVid = () => editorSession.get().media?.id ?? "";
export const getDocumentID = () => editorSession.get().documentID || getVid();
export const getMedia = () => editorSession.get().media;
export const getLoadedDocument = () => editorSession.get().document;

export function captureEditorSession(): AegSessionIdentity {
  const state = editorSession.get();
  return {
    mediaID: state.media?.id ?? "",
    documentID: state.documentID || state.media?.id || "",
    sessionGeneration: state.sessionGeneration,
    documentLoadRequestGeneration: state.documentLoadRequestGeneration,
  };
}

export function beginDocumentLoad(): AegSessionIdentity {
  editorSession.set(state => ({ documentLoadRequestGeneration: state.documentLoadRequestGeneration + 1 }));
  return captureEditorSession();
}

export function isCurrentEditorSession(identity: AegSessionIdentity): boolean {
  const current = captureEditorSession();
  return current.mediaID === identity.mediaID && current.documentID === identity.documentID
    && current.sessionGeneration === identity.sessionGeneration
    && current.documentLoadRequestGeneration === identity.documentLoadRequestGeneration;
}

export function setLoadedDocument(document: EditDocument, newLoad = false, identity?: AegSessionIdentity): boolean {
  const state = editorSession.get();
  if (identity && !isCurrentEditorSession(identity)) return false;
  const documentID = document.document_id || state.documentID || getVid();
  if (identity && documentID !== identity.documentID) return false;
  editorSession.set(current => ({ document, documentID,
    documentLoadGeneration: current.documentLoadGeneration + (newLoad ? 1 : 0) }));
  return true;
}

export const notifySaved = () => editorSession.get().onSaved();
export const isLeaving = () => leaving;
export const initSession = async () => !!getVid();
export function reportBootError(error: unknown) { console.error("Aeg editor:", error); }

export function backHome() {
  leaving = true;
  void Events.Emit("editor:closed", getVid());
  editorSession.get().onClose();
}
