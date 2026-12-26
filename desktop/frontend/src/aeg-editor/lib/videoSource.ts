import { mediaLibrary } from "../../bridge/library.ts";
import {
  clearAegVideoFrameTimes, preserveAegVideoTimeForSourceChange, video as aegVideoElement,
} from "./media.ts";
import { getVid, captureEditorSession, isCurrentEditorSession } from "../session.ts";
import { toast } from "../store/uiStore.ts";
import { playStore } from "../store/playStore.ts";
import { videoStore } from "../store/videoStore.ts";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error ?? "");
let cancelPendingProxySwitch: (() => void) | null = null;

export function cancelAegProxySwitch() {
  cancelPendingProxySwitch?.();
  cancelPendingProxySwitch = null;
}

export const mountVideo = (url: string, audioOnly = false) => {
  cancelAegProxySwitch();
  if (videoStore.get().src !== url) preserveAegVideoTimeForSourceChange();
  clearAegVideoFrameTimes();
  videoStore.set(state => ({
    src: url,
    sourceRevision: state.sourceRevision + 1,
    audioOnly,
    fallbackOpen: false,
    badge: null,
  }));
};
export function showVideoFallback(collapsed: boolean, message?: string) {
  videoStore.set({ retrieving: false, collapsed, fallbackOpen: true, warn: "", usePath: null,
    ...(message !== undefined ? { fbMsg: message, canTranscode: false } : {}) });
}
export function showPlaybackError(message: string) { showVideoFallback(false, message); videoStore.set({ canTranscode: true }); }

export function proxyFailed(message: string) {
  videoStore.set({ badge: null });
  toast("预览代理生成失败，继续播放原片：" + message, true);
}

export async function switchToProxy(identity = captureEditorSession()) {
  cancelAegProxySwitch();
  const preview = await mediaLibrary.previewURL(identity.mediaID, false);
  if (!isCurrentEditorSession(identity)) return;
  if (!preview.proxy) {
    videoStore.set({ badge: null });
    return;
  }
  const swap = () => {
    if (!isCurrentEditorSession(identity)) return;
    if (videoStore.get().src === preview.url) {
      videoStore.set({ badge: null });
      return;
    }
    preserveAegVideoTimeForSourceChange();
    videoStore.set({
      src: preview.url,
      badge: null,
      fallbackOpen: false,
      collapsed: false,
      canTranscode: false,
      fbMsg: "",
      warn: "",
      usePath: null,
    });
    toast("已换用 720p 预览代理，拖动更流畅；导出仍使用原片");
  };
  const activeVideo = aegVideoElement();
  if (!playStore.get().playing && (!activeVideo || activeVideo.paused)) {
    swap();
    return;
  }
  videoStore.set({ badge: "预览代理已就绪 · 暂停后切换" });
  let unsubscribe = () => {};
  let cancelled = false;
  let trySwitchWhilePaused = () => {};
  const onVideoPause = () => queueMicrotask(trySwitchWhilePaused);
  const cancelWait = () => {
    cancelled = true;
    unsubscribe();
    activeVideo?.removeEventListener("pause", onVideoPause);
    if (cancelPendingProxySwitch === cancelWait) cancelPendingProxySwitch = null;
  };
  trySwitchWhilePaused = () => {
    if (cancelled || playStore.get().playing || (activeVideo && !activeVideo.paused)) return;
    cancelWait();
    swap();
  };
  unsubscribe = playStore.subscribe(() => {
    if (!playStore.get().playing) queueMicrotask(trySwitchWhilePaused);
  });
  activeVideo?.addEventListener("pause", onVideoPause);
  cancelPendingProxySwitch = cancelWait;
  queueMicrotask(trySwitchWhilePaused);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function handleAegProxyProgress(value: unknown) {
  const progress = asRecord(value);
  if (!progress || typeof progress.id !== "string" || typeof progress.stage !== "string") return;
  const identity = captureEditorSession();
  if (progress.id !== identity.mediaID || progress.stage !== "proxy" || !progress.total) return;
  const total = progress.total;
  const done = progress.done === undefined ? 0 : progress.done;
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0
    || typeof done !== "number" || !Number.isFinite(done)) return;
  const pct = Math.max(0, Math.min(100, Math.round(done / total * 100)));
  videoStore.set({ badge: `生成预览代理 ${pct}%` });
}

export function handleAegProxyResult(value: unknown) {
  const result = asRecord(value);
  if (!result || typeof result.id !== "string" || typeof result.ok !== "boolean"
    || (result.error !== undefined && typeof result.error !== "string")) return;
  const identity = captureEditorSession();
  if (!identity.mediaID || result.id !== identity.mediaID) return;
  if (result.ok) {
    void switchToProxy(identity).catch(() => {
      if (isCurrentEditorSession(identity)) videoStore.set({ badge: null });
    });
    return;
  }
  proxyFailed(typeof result.error === "string" && result.error ? result.error : "未知错误");
}

async function mountMediaPreview(mediaID: string, identity: ReturnType<typeof captureEditorSession>) {
  const [preview, entry] = await Promise.all([
    mediaLibrary.previewURL(mediaID, false),
    mediaLibrary.get(mediaID).catch(() => null),
  ]);
  if (!isCurrentEditorSession(identity)) return false;
  mountVideo(preview.url, entry?.audioOnly === true);
  if (preview.heavy && !preview.proxy) {
    videoStore.set({ badge: "准备预览代理…" });
    mediaLibrary.buildProxy(mediaID).catch(error => proxyFailed(errorText(error)));
  }
  return true;
}

export async function setupVideo() {
  const identity = captureEditorSession();
  try {
    const mediaID = identity.mediaID || getVid();
    await mountMediaPreview(mediaID, identity);
  } catch (error) {
    if (isCurrentEditorSession(identity)) showVideoFallback(false, errorText(error));
  }
}

export async function pickVideoFile() {
  const identity = captureEditorSession();
  const mediaID = identity.mediaID || getVid();
  try {
    const relinked = await mediaLibrary.relink(mediaID);
    if (!relinked?.id || !isCurrentEditorSession(identity)) return;
    if (!await mountMediaPreview(mediaID, identity)) return;
    toast(videoStore.get().audioOnly ? "已重新关联本地音频" : "已重新关联本地视频");
  } catch (error) {
    const message = errorText(error);
    if (message && isCurrentEditorSession(identity)) toast("重新关联失败：" + message, true);
  }
}
export const attachChosen = pickVideoFile;

export async function transcodeToH264() {
  videoStore.set({ transcoding: true, transcodePct: "", warn: "", usePath: null, fallbackOpen: true, collapsed: false });
  try {
    const result = await mediaLibrary.transcodeToH264(getVid());
    videoStore.set({ transcoding: false, transcodePct: "", canTranscode: false, badge: null });
    mountVideo(result.url);
    toast("转码完成，已存入缓存目录");
  } catch (error) {
    const message = errorText(error);
    videoStore.set({ transcoding: false, transcodePct: "", badge: null });
    if (!message.includes("已取消")) toast("转码失败：" + message, true);
  }
}

export function cancelTranscode() { void mediaLibrary.cancelTranscode(getVid()); }
