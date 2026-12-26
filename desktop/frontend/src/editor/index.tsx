import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Events } from "@wailsio/runtime";
import type { Theme } from "../app/types.ts";
import { applyTheme, initialTheme } from "../app/theme.ts";
import { mediaLibrary } from "../bridge/library.ts";
import type { MediaEntry } from "../bridge/library.ts";
import { desktopPreferences } from "../bridge/preferences.ts";
import { installWindowsTitlebar } from "../bridge/window.ts";
import { desktopWindows } from "../bridge/windows.ts";
import { installDragGuard } from "../app/dragGuard.ts";
import { installScrollbarHover } from "../app/scrollbars.ts";
import type { EditorMode } from "./mode.ts";
import "../ui/editor-window.css";

const AegEditorWindow = lazy(async () => {
  const module = await import("../aeg-editor/index.tsx");
  return { default: module.AegEditorWindow };
});

const NnkEditor = lazy(async () => {
  const module = await import("./Editor.tsx");
  return { default: module.Editor };
});


function EditorWindow() {
  const [media, setMedia] = useState<MediaEntry | null>(null);
  const [theme, setTheme] = useState<Theme>(() => initialTheme("dark"));
  const [error, setError] = useState("");
  const [editorMode, setEditorMode] = useState<EditorMode>("nnk");

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id") ?? "";
    Promise.all([mediaLibrary.get(id), desktopPreferences.get()])
      .then(async ([entry, preferences]) => {
        const editorMode: EditorMode = window.location.hash === "#backup" || preferences.editorMode === "aeg" ? "aeg" : "nnk";
        if (editorMode === "aeg") await desktopWindows.prepareAeg();
        if (editorMode === "nnk") {
          const { loadShortcuts } = await import("./lib/shortcuts.ts");
          loadShortcuts(preferences.editorShortcuts);
        }
        const nextTheme = preferences.editorTheme === "light" ? "light" : "dark";
        // 在挂载编辑器前同步落主题，隐藏窗口首次显示时就已经是最终配色。
        applyTheme(nextTheme);
        setMedia(entry);
        setTheme(nextTheme);
        setEditorMode(editorMode);
      })
      .catch((value) => setError(value instanceof Error ? value.message : String(value)));
  }, []);

  // 初始化失败时也要揭示已经提交的错误页，避免留下一个永久隐藏的原生窗口。
  useEffect(() => {
    if (!error) return;
    const id = new URLSearchParams(window.location.search).get("id") ?? "";
    void Events.Emit("editor:ready", id);
  }, [error]);

  // 加载或报错阶段尚未挂载子编辑器，需要响应原生关闭请求，避免窗口无法关闭。
  useEffect(() => {
    if (media) return;
    const id = new URLSearchParams(window.location.search).get("id") ?? "";
    return Events.On("editor:request-close", () => {
      void Events.Emit("editor:closed", id);
      void desktopWindows.closeEditor();
    });
  }, [media]);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((current) => {
      const next = current === "dark" ? "light" : "dark";
      void desktopPreferences.save({ editorTheme: next }).catch(() => undefined);
      return next;
    });
  }, []);

  if (error) {
    return (
      <main className="editor-window-error">
        <strong>编辑器无法打开</strong>
        <span>{error}</span>
        <button type="button" onClick={() => {
          void Events.Emit("editor:closed", new URLSearchParams(window.location.search).get("id") ?? "");
          void desktopWindows.closeEditor();
        }}>关闭编辑器</button>
      </main>
    );
  }
  if (!media) return <div className="editor-window-loading">正在打开字幕编辑器…</div>;

  const sharedProps = {
    media,
    theme,
    onToggleTheme: toggleTheme,
    onClose: () => void desktopWindows.closeEditor(),
    onSaved: () => undefined,
  };
  return <>
    {editorMode === "aeg"
      ? <Suspense fallback={<div className="editor-window-loading">正在打开 Aeg 编辑器…</div>}>
          <AegEditorWindow {...sharedProps} initialDocumentID={media.id} />
        </Suspense>
      : <Suspense fallback={<div className="editor-window-loading">正在打开 NNK 编辑器…</div>}>
          <NnkEditor {...sharedProps} />
        </Suspense>}
  </>;
}

const root = document.getElementById("root");
if (!root) throw new Error("Nonoka X editor root element is missing");
createRoot(root).render(<EditorWindow />);
void installWindowsTitlebar();
installScrollbarHover();
installDragGuard();
