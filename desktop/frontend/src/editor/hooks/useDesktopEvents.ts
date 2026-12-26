import { useEffect } from "react";
import { Events } from "@wailsio/runtime";
import { screenTextBridge } from "../../bridge/screenText.ts";
import { desktopUpdate } from "../../bridge/update.ts";
import { AUTOSAVE_MS } from "../constants";
import { reloadDocument } from "../lib/boot";
import { promptMandatoryUpdate, requestClose } from "../lib/closeFlow";
import {
  handleDocumentChanged,
  handleScreenTextProgress,
  refreshScreenTextEnvironment,
} from "../lib/screenTextMerge";
import { handleEraseProgress } from "../lib/screenTextErase";
import { proxyFailed, switchToProxy } from "../lib/videoSource";
import { getVid, isLeaving, reportBootError } from "../session";
import { flushLayout } from "../store/layoutStore";
import { editDirty, saveStore, startAutosave } from "../store/saveStore";
import { modalStore, toast } from "../store/uiStore";
import { videoStore } from "../store/videoStore";
import { errText, fmt } from "../utils";

export function useDesktopEvents() {
  useEffect(() => {
    const onError = (event: ErrorEvent) => reportBootError(event.error || event.message);
    const onRejection = (event: PromiseRejectionEvent) => reportBootError(event.reason);
    addEventListener("error", onError);
    addEventListener("unhandledrejection", onRejection);
    return () => {
      removeEventListener("error", onError);
      removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      flushLayout();
      if (isLeaving()) return;
      const state = saveStore.get();
      if ((state.dirty && !state.conflicted) || editDirty()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const onPageHide = () => flushLayout();
    addEventListener("beforeunload", onBeforeUnload);
    addEventListener("pagehide", onPageHide);
    return () => {
      removeEventListener("beforeunload", onBeforeUnload);
      removeEventListener("pagehide", onPageHide);
      flushLayout();
    };
  }, []);

  // 强制更新等的就是这个窗口关掉；状态事件可能早于编辑器脚本就绪，所以补查一次。
  useEffect(() => {
    const off = desktopUpdate.onStatus(promptMandatoryUpdate);
    void desktopUpdate.status().then(promptMandatoryUpdate).catch(() => undefined);
    return off;
  }, []);

  useEffect(() => startAutosave(AUTOSAVE_MS), []);

  useEffect(() => Events.On("editor:request-close", event => {
    if (event.data === getVid()) requestClose();
  }), []);

  useEffect(() => Events.On("media:progress", (event) => {
    const progress = event.data as { id?: string; stage?: string; phase?: string; done?: number; total?: number };
    if (progress.stage === "transcode" && progress.id === getVid() && progress.total) {
      const pct = Math.max(0, Math.min(100, Math.round((progress.done || 0) / progress.total * 100)));
      videoStore.set({
        badge: `转码 ${pct}%`,
        transcodePct: `${pct}%（${fmt(progress.done || 0)} / ${fmt(progress.total)}）`,
      });
    }
    if (progress.stage === "erase" && progress.id === "erase_" + getVid()) {
      handleEraseProgress(progress);
    }
    if (progress.stage === "proxy" && progress.id === getVid() && progress.total) {
      const pct = Math.max(0, Math.min(100, Math.round((progress.done || 0) / progress.total * 100)));
      videoStore.set({ badge: `生成预览代理 ${pct}%` });
    }
  }), []);

  useEffect(() => Events.On("media:proxy", (event) => {
    const result = event.data as { id?: string; ok?: boolean; error?: string };
    if (result.id !== getVid()) return;
    if (result.ok) void switchToProxy().catch(() => videoStore.set({ badge: null }));
    else proxyFailed(result.error || "未知错误");
  }), []);

  useEffect(() => screenTextBridge.onProgress((event) => {
    void handleScreenTextProgress(event);
  }), []);

  useEffect(() => screenTextBridge.onDocumentChanged((event) => {
    void handleDocumentChanged(event);
  }), []);

  // The home screen imported a subtitle file over this document; unsaved edits stay and will conflict
  useEffect(() => Events.On("document:replaced", (event) => {
    if (event.data !== getVid()) return;
    const state = saveStore.get();
    if (state.dirty || state.saving || editDirty()) {
      toast("主界面导入了新字幕。这里还有没保存的改动，保存时会提示冲突", true);
      return;
    }
    void reloadDocument()
      .then(() => toast("已换成主界面导入的字幕"))
      .catch((error) => toast("读取导入的字幕失败：" + errText(error), true));
  }), []);

  useEffect(() => {
    const offRuntime = Events.On("runtime:changed", () => {
      if (modalStore.get().sideTab === "screen-text") void refreshScreenTextEnvironment();
    });
    const onFocus = () => {
      if (modalStore.get().sideTab === "screen-text") void refreshScreenTextEnvironment();
    };
    addEventListener("focus", onFocus);
    return () => {
      offRuntime();
      removeEventListener("focus", onFocus);
    };
  }, []);
}
