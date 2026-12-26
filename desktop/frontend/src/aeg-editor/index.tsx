import { useEffect, useState } from "react";
import { Events } from "@wailsio/runtime";
import { applyTheme } from "../app/theme.ts";
import type { Theme } from "../app/types.ts";
import type { MediaEntry } from "../bridge/library.ts";
import { AegEditor } from "./components/AegEditor.tsx";
import { BackupDialog } from "./components/BackupDialog.tsx";
import { AegTopBar } from "./components/AegTopBar.tsx";
import { ContextMenu } from "./components/ContextMenu.tsx";
import { Toast } from "./components/Toast.tsx";
import { AskModal } from "./components/modals/AskModal.tsx";
import { CloseModal } from "./components/modals/CloseModal.tsx";
import { AegPreferencesModal } from "./components/modals/AegPreferencesModal.tsx";
import { AegStyleManagerModal } from "./components/modals/AegStyleManagerModal.tsx";
import { configureAegSession, getDocumentID, getVid } from "./session.ts";
import { requestAegClose } from "./lib/closeFlow.ts";
import { destroySubtitles } from "./lib/subtitles.ts";
import { runAegBootSequence } from "./lib/boot.ts";
import { cancelAegProxySwitch, handleAegProxyProgress, handleAegProxyResult } from "./lib/videoSource.ts";
import { useAegShortcuts } from "./hooks/useAegShortcuts.ts";
import { modalStore } from "./store/uiStore.ts";
import "../ui/editor-window.css";
import "./Editor.css";

export interface AegEditorWindowProps {
  media: MediaEntry;
  initialDocumentID: string;
  theme: Theme;
  onToggleTheme(): void;
  onClose(): void;
  onSaved(): void;
}

export function AegEditorWindow(props: AegEditorWindowProps) {
  const documentID = props.initialDocumentID || props.media.id;
  const [bootError, setBootError] = useState("");
  const bootDone = modalStore.use(state => state.bootDone);

  configureAegSession({
    media: props.media, documentID, theme: props.theme,
    onClose: props.onClose, onSaved: props.onSaved, toggleTheme: props.onToggleTheme,
  });
  useAegShortcuts();

  useEffect(() => {
    const stopProgress = Events.On("media:progress", event => {
      handleAegProxyProgress(event.data);
    });
    const stopProxy = Events.On("media:proxy", event => {
      handleAegProxyResult(event.data);
    });
    return () => {
      stopProgress();
      stopProxy();
      cancelAegProxySwitch();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setBootError("");
    void runAegBootSequence(error => setBootError(error instanceof Error ? error.message : String(error)), controller.signal);
    return () => controller.abort();
  }, [documentID]);

  useEffect(() => () => {
    destroySubtitles();
    document.body.classList.remove("ctx-open");
  }, []);

  useEffect(() => Events.On("editor:request-close", requestAegClose), []);

  useEffect(() => {
    if (bootError) {
      void Events.Emit("editor:ready", getVid());
      return;
    }
    if (!bootDone) return;
    const mediaID = getVid();
    void Events.Emit("editor:ready", mediaID);
    void Events.Emit("editor:document-ready", { media_id: mediaID, document_id: getDocumentID(), editor_mode: "aeg" });
  }, [bootDone, bootError, documentID]);

  useEffect(() => { applyTheme(props.theme); }, [props.theme]);

  if (bootError) return <main className="editor-window-error" role="alert">
    <strong>Aeg 编辑器无法打开</strong>
    <span>{bootError}</span>
    <button type="button" onClick={() => {
      void Events.Emit("editor:closed", getVid());
      props.onClose();
    }}>关闭编辑器</button>
  </main>;

  return <section className="professional-editor" aria-label="Aeg 字幕编辑器">
    <div className="app editor-app editor-mode-aeg" data-editor-mode="aeg">
      <AegTopBar />
      <AegEditor />
    </div>
    <AegPreferencesModal />
    <AegStyleManagerModal />
    <BackupDialog />
    <CloseModal />
    <AskModal />
    <ContextMenu />
    <Toast />
  </section>;
}
