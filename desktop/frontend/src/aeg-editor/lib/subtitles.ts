import JASSUB from "jassub";
import workerUrl from "jassub/dist/worker/worker.js?worker&url";
import wasmUrl from "jassub/dist/wasm/jassub-worker-modern.wasm?url";
import webViewWorkerUrl from "../../subtitles/vendor/jassub-worker.js?url";
import { ASS_EVENTS_HEAD, ASS_SCRIPT_INFO } from "../../subtitles/constants.ts";
import { composeSheet } from "../../subtitles/styles.ts";
import { loadFontMetrics } from "../../subtitles/metrics.ts";
import { sharedAssStylesText } from "../../subtitles/sharedDocument.ts";
import { getAegAssStyleFontSpecs, getAegSystemFontBytes, getGrantedAegSystemFontFaces,
  hasAegSystemFontName, resolveAegSystemFontName, rewriteAegAssStyleFontNames,
  type AegLocalFontAccess, type AegLocalFontFace } from "../aegSystemFonts.ts";
import { buildRenderAss, outputLines } from "./assBuild.ts";
import { playStore } from "../store/playStore.ts";
import { docStore } from "../store/docStore.ts";
import { subCanvas, video } from "./media.ts";
import { createAegVSFilterModPreview, usesAegVSFilterModPreview, type AegVSFilterModPreview } from "./vsfilterModPreview.ts";
import { toast } from "../store/uiStore.ts";

const fontUrl = (file: string) => new URL(`fonts/${file}`, document.baseURI).href;
const bundledFonts: Record<string, string> = {
  "方正准圆_gbk": "FZZhunYuan.woff2", "方正准圆": "FZZhunYuan.woff2",
  "fz-zhunyuan-gbk": "FZZhunYuan.woff2", "荆南波波黑": "JingNanBoBoHei.woff2",
  "jingnanbobohei": "JingNanBoBoHei.woff2",
};
const bundledFontUrl = (name: string) => {
  const file = bundledFonts[name.trim().toLowerCase()];
  return file ? fontUrl(file) : null;
};
const isWebView2 = () => typeof window !== "undefined"
  && !!(window as Window & { chrome?: { webview?: unknown } }).chrome?.webview;

let renderer: JASSUB | null = null;
let fixedRenderer: AegVSFilterModPreview | null = null;
let rendererLoad: Promise<JASSUB> | null = null;
let loadingRenderer: JASSUB | null = null;
let previewGeneration = 0;
let lastAss = "";
let pinnedSubtitleTime: number | null = null;
const trackUpdates = new WeakMap<JASSUB, Promise<void>>();
const fontBytes = new Map<string, Uint8Array[]>();
const fontsOnRenderer = new WeakMap<JASSUB, Set<string>>();
const fontLoads = new WeakMap<JASSUB, Map<string, Promise<void>>>();
let localFontFaces: AegLocalFontFace[] = [];
let localFontPermissionChecked = false;
const fontKey = (fontName: string) => fontName.trim().toLocaleLowerCase();

async function addSystemFont(inst: JASSUB, fontName: string, bytes: Uint8Array[]) {
  const key = fontKey(fontName);
  if (!key || !bytes.length) return;
  let loaded = fontsOnRenderer.get(inst);
  if (!loaded) { loaded = new Set(); fontsOnRenderer.set(inst, loaded); }
  if (loaded.has(key)) return;
  let pendingLoads = fontLoads.get(inst);
  if (!pendingLoads) { pendingLoads = new Map(); fontLoads.set(inst, pendingLoads); }
  const pending = pendingLoads.get(key);
  if (pending) return pending;
  const loading = inst.renderer.addFonts(bytes).then(() => { loaded.add(key); })
    .finally(() => { pendingLoads?.delete(key); });
  pendingLoads.set(key, loading);
  return loading;
}

async function grantedLocalFonts() {
  if (localFontPermissionChecked) return localFontFaces;
  localFontPermissionChecked = true;
  try {
    localFontFaces = await getGrantedAegSystemFontFaces(window as Window & AegLocalFontAccess, async () => {
      if (!navigator.permissions?.query) return "denied";
      return (await navigator.permissions.query({ name: "local-fonts" as PermissionName })).state;
    });
  } catch { /* Font permission remains opt-in and does not block editor startup. */ }
  return localFontFaces;
}

async function prepareAss(inst: JASSUB, ass: string, isCurrent: () => boolean): Promise<string | null> {
  const faces = await grantedLocalFonts();
  if (!isCurrent() || !faces.length) return isCurrent() ? ass : null;
  const names = new Map<string, string>();
  for (const style of getAegAssStyleFontSpecs(ass)) {
    if (style.fontName && hasAegSystemFontName(faces, style.fontName)) {
      const resolved = resolveAegSystemFontName(style.fontName, faces, style.bold);
      names.set(fontKey(resolved), resolved);
    }
  }
  for (const name of names.values()) {
    const key = fontKey(name);
    let bytes = fontBytes.get(key);
    if (!bytes) {
      bytes = await getAegSystemFontBytes(faces, name).catch(() => []);
      if (!isCurrent()) return null;
      if (bytes.length) fontBytes.set(key, bytes);
    }
    if (bytes?.length) {
      try { await addSystemFont(inst, name, bytes); } catch { if (!isCurrent()) return null; }
      if (!isCurrent()) return null;
    }
  }
  return rewriteAegAssStyleFontNames(ass, (name, bold) => resolveAegSystemFontName(name, faces, bold));
}

export async function preloadSubtitles(): Promise<JASSUB> {
  if (!rendererLoad) rendererLoad = (async () => {
    const generation = previewGeneration;
    lastAss = ASS_SCRIPT_INFO + ASS_EVENTS_HEAD;
    const canvas = subCanvas();
    if (!canvas) throw new Error("字幕预览画布尚未挂载");
    const instance = new JASSUB({ canvas, subContent: lastAss,
      workerUrl: isWebView2() ? webViewWorkerUrl : workerUrl, wasmUrl, modernWasmUrl: wasmUrl,
      fonts: [fontUrl("FZZhunYuan.woff2"), fontUrl("JingNanBoBoHei.woff2")],
      defaultFont: "方正准圆_gbk", queryFonts: false });
    loadingRenderer = instance;
    await instance.ready;
    if (generation !== previewGeneration) throw new Error("字幕预览画布已更换");
    loadingRenderer = null;
    renderer = instance;
    return instance;
  })();
  return rendererLoad;
}

function setPreviewTrack(instance: JASSUB, assSource: string, generation: number): Promise<void> {
  const isCurrent = () => generation === previewGeneration && renderer === instance;
  const update = (trackUpdates.get(instance) ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (!isCurrent()) return;
    const ass = await prepareAss(instance, assSource, isCurrent);
    if (!isCurrent()) return;
    if (ass !== null && ass !== lastAss) {
      await instance.renderer.setTrack(ass);
      if (!isCurrent()) return;
      lastAss = ass;
    }
    drawSubs();
  });
  trackUpdates.set(instance, update.catch(() => {}));
  return update;
}

export async function initSubtitles(setBusy: (text: string | null) => void) {
  const generation = previewGeneration;
  const timer = setTimeout(() => { if (generation === previewGeneration) setBusy("字幕预览加载中…"); }, 300);
  try {
    if (usesAegVSFilterModPreview()) {
      const canvas = subCanvas();
      if (!canvas) throw new Error("字幕预览画布尚未挂载");
      const ass = buildRenderAss();
      let frameReady = false;
      const instance = await createAegVSFilterModPreview(canvas, ass, error => {
        if (frameReady) toast("固定 VSFilterMod 字幕预览失败：" + (error instanceof Error ? error.message : String(error)), true);
      });
      if (generation !== previewGeneration) { await instance.destroy(); return; }
      fixedRenderer = instance;
      try {
        const latestAss = buildRenderAss();
        if (latestAss !== ass) await instance.setTrack(latestAss);
        if (generation !== previewGeneration) { await instance.destroy(); return; }
        await drawFixedSubs();
        if (generation !== previewGeneration) { await instance.destroy(); return; }
      } catch (error) {
        if (fixedRenderer === instance) fixedRenderer = null;
        await instance.destroy().catch(closeError => toast("关闭 VSFilterMod 字幕预览失败：" + String(closeError), true));
        throw error;
      }
      frameReady = true;
      setBusy(null);
      return;
    }
    const instance = await preloadSubtitles();
    if (generation !== previewGeneration) return;
    await setPreviewTrack(instance, buildRenderAss(), generation);
    setBusy(null);
  } catch (error) {
    if (generation !== previewGeneration) return;
    rendererLoad = null;
    setBusy("字幕预览加载失败");
    throw error;
  } finally { clearTimeout(timer); }
}

export function syncSubs() {
  if (fixedRenderer) {
    const ass = buildRenderAss();
    const update = fixedRenderer.setTrack(ass);
    void update.then(() => drawFixedSubs(), error => {
      toast("固定 VSFilterMod 字幕预览更新失败：" + (error instanceof Error ? error.message : String(error)), true);
    }).catch(() => {});
    return;
  }
  if (renderer) void setPreviewTrack(renderer, buildRenderAss(), previewGeneration).catch(() => {});
}
let syncTimer: ReturnType<typeof setTimeout> | undefined;
export function syncSubsSoon() { clearTimeout(syncTimer); syncTimer = setTimeout(syncSubs, 80); }

export async function refreshFontMetrics() {
  const state = docStore.get();
  const sheet = composeSheet(state.assDocument ? sharedAssStylesText(state.assDocument) : state.styles);
  const fonts = new Set(outputLines().flatMap(line => sheet.styleMap[line.style]?.font ? [sheet.styleMap[line.style].font] : []));
  if (await loadFontMetrics(fonts, bundledFontUrl).catch(() => false)) syncSubs();
}

export async function registerSubtitleSystemFont(fontName: string, bytes: Uint8Array[], faces: readonly AegLocalFontFace[] = []) {
  const key = fontKey(fontName);
  if (!key || !bytes.length) return;
  if (faces.length) { localFontFaces = [...faces]; localFontPermissionChecked = true; }
  fontBytes.set(key, bytes);
  if (renderer) await addSystemFont(renderer, fontName, bytes);
}

export function destroySubtitles() {
  previewGeneration++;
  clearTimeout(syncTimer);
  const current = renderer ?? loadingRenderer;
  renderer = null; loadingRenderer = null; rendererLoad = null; lastAss = "";
  const fixed = fixedRenderer;
  fixedRenderer = null;
  if (fixed) void fixed.destroy().catch(error => toast("关闭 VSFilterMod 字幕预览失败：" + String(error), true));
  pinnedSubtitleTime = null;
  localFontPermissionChecked = false;
  if (current) void current.destroy().catch(() => {});
}

export function setAegSubtitlePreviewTime(mediaTime: number | null): void {
  pinnedSubtitleTime = mediaTime;
}

export function drawSubs(
  mediaTime = pinnedSubtitleTime ?? playStore.get().t,
  invalidateOlderFrame = !playStore.get().playing,
) {
  if (fixedRenderer) { void drawFixedSubs(mediaTime, invalidateOlderFrame).catch(() => {}); return; }
  if (!renderer) return;
  const element = video();
  const state = docStore.get();
  const playRes = composeSheet(state.assDocument ? sharedAssStylesText(state.assDocument) : state.styles).playRes;
  renderer.manualRender({ mediaTime, expectedDisplayTime: performance.now(),
    width: element?.videoWidth || playRes.x, height: element?.videoHeight || playRes.y }, true).catch(() => {});
}

function previewSize() {
  const element = video();
  const state = docStore.get();
  const playRes = composeSheet(state.assDocument ? sharedAssStylesText(state.assDocument) : state.styles).playRes;
  return { width: element?.videoWidth || playRes.x, height: element?.videoHeight || playRes.y };
}

function drawFixedSubs(
  mediaTime = pinnedSubtitleTime ?? playStore.get().t,
  invalidateOlderFrame = !playStore.get().playing,
) {
  if (!fixedRenderer) return Promise.resolve();
  const { width, height } = previewSize();
  return fixedRenderer.render(mediaTime, width, height, invalidateOlderFrame);
}
