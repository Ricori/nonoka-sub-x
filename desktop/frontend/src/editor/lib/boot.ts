import { documents, type Peaks } from "../../bridge/documents.ts";
import { editableAegRows } from "../../subtitles/aegNnk.ts";
import type { EditDocument } from "../../documents/types.ts";
import { mediaLibrary } from "../../bridge/library.ts";
import { backHome, getVid, setLoadedDocument } from "../session";
import { bumpDoc, docStore } from "../store/docStore";
import { layoutStore } from "../store/layoutStore";
import { setLoadedState, saveStore, setSaveBaseline } from "../store/saveStore";
import { resetScreenTextStore } from "../store/screenTextStore";
import { select, selStore } from "../store/selectionStore";
import { askStore, ctxStore, modalStore, toast, toastStore } from "../store/uiStore";
import { openLaneStyle, stageStore } from "../store/stageStore";
import { videoStore } from "../store/videoStore";
import { ensureBlkWin, relayout, setDuration, syncZoomRange, viewStore } from "../store/viewStore";
import { playStore } from "../store/playStore";
import { errText } from "../utils";
import { unknownStyles } from "./assBuild";
import { clearOpenedAss, loadOpenedAss } from "./assBase";
import { fitCanvasToVideo } from "./playRes";
import { machineDefaultStyles, setDocStyles } from "./styleEdit";
import { DEFAULT_EFFECT_TRACK_ID, normalizeEffectBindings } from "../../subtitles/effects";
import { CN_STYLE, ORIGIN_STYLE } from "../../subtitles/styles";
import { initSubtitles, preloadSubtitles, refreshFontMetrics } from "./subtitles";
import { setupVideo, showVideoFallback } from "./videoSource";
import { resetAutoGain } from "./wave";
import { resetHistory } from "./history";
import { dragStore } from "../store/dragStore";
import type { Lang } from "../types";
import { normalizePieces } from "../../subtitles/pieces.ts";
import { mapDocumentTracks, mapSegs } from "./screenTextDoc";
import { vselStore } from "../store/vselStore";

export { mapSegs };

function resetTransientState() {
  resetHistory();
  resetScreenTextStore();
  clearOpenedAss();
  setSaveBaseline(null);
  stageStore.set({
    sel: null, scope: layoutStore.get().styleScope, drag: null, guides: { x: [], y: [] }, hint: null, nudgeAt: 0, edit: null,
  });
  modalStore.set({
    bootDone: false, closeOpen: false, stylesOpen: false, applyFrom: null, karaokeOpen: false,
    shortcutsOpen: false, historyOpen: false, sideTab: "subtitle",
  });
  ctxStore.set({ menu: null });
  askStore.set({ dialog: null });
  toastStore.set({ msg: "", show: false, sticky: false, ok: false, onClick: null });
  dragStore.set({ marquee: null, dropTi: null });
  saveStore.set({ dirty: false, saving: false, conflicted: false, stateText: "正在加载", stateCls: "" });
  selStore.set({ curTrack: -1, sel: -1, selSet: new Set(), preview: null });
  playStore.set({ t: 0, playing: false, rate: 1 });
  videoStore.set({
    src: "", fallbackOpen: false, collapsed: false, retrieving: false, retrievePct: "",
    transcoding: false, transcodePct: "", canTranscode: false, playError: false, fbMsg: "", warn: "",
    usePath: null, badge: null, subBusy: null, audioOnly: false, erasedFrom: "",
  });
  viewStore.set({ duration: 60, t0: 0, t1: 60, pieces: null, focus: false, blkWin: null });
  vselStore.set({ vsel: null, videoActive: false });
}

/** 切到侧栏「样式」页，并选中第一条绑着缺失样式的 lane，在那里换一个模板 */
function openStyleTabAt(missing: string[]) {
  const { tracks, trackMeta } = docStore.get();
  const lanes: { trackId: string; lang: Lang; style: string | null | undefined }[] = [
    { trackId: DEFAULT_EFFECT_TRACK_ID, lang: "zh", style: trackMeta?.zh.style },
    { trackId: DEFAULT_EFFECT_TRACK_ID, lang: "ja", style: trackMeta?.ja.style },
    ...tracks.flatMap((track, index) => (["zh", "ja"] as Lang[]).map(lang => ({
      trackId: track.id || `track-${index + 1}`, lang, style: track[lang].style,
    }))),
  ];
  const hit = lanes.find(lane => lane.style && missing.includes(lane.style));
  if (hit) openLaneStyle(hit.trackId, hit.lang);
  else modalStore.set({ sideTab: "style" });
  stageStore.set({ scope: "track" });
}

/**
 * 把读回的文档装进各个 store：打开编辑器时，以及主界面导入字幕整份换掉文档之后。
 * 视频、播放器和渲染器不在这里，换文档用不着重来一遍。
 */
async function applyDocument(videoID: string, data: EditDocument, peaks: Peaks | null) {
  setLoadedDocument(data);
  setSaveBaseline(data);
  await loadOpenedAss(videoID, data);
  // 样式表跟着视频走。老文档和云端投影下来的那些没有这个字段，拿本机默认模板当种子——
  // 只装进内存不标脏：只看不改就关掉的文档不该平白 bump 一次 rev、多出一份历史快照。
  const styles = data.styles?.trim() ? data.styles : await machineDefaultStyles();

  const editable = editableAegRows(data);
  const segs = mapSegs(editable.subtitles, !!data.aeg_document);
  const tracks = mapDocumentTracks(editable.tracks, !!data.aeg_document);
  const sourceMeta = data.track_meta ?? {
    name: "默认轨",
    ja: { hidden: false, style: ORIGIN_STYLE },
    zh: { hidden: false, style: CN_STYLE },
  };
  const trackMeta = {
    name: sourceMeta.name || "默认轨",
    ja: { hidden: !!sourceMeta.ja?.hidden, style: sourceMeta.ja?.style || ORIGIN_STYLE },
    zh: { hidden: !!sourceMeta.zh?.hidden, style: sourceMeta.zh?.style || CN_STYLE },
  };
  const effects = normalizeEffectBindings(data.effects);

  docStore.set({
    rev: data.rev || 0,
    title: data.title || videoID,
    videoFp: data.fp || null,
    segs,
    tracks,
    trackMeta,
    effects,
    knowledgeBase: "",
    canLearnKnowledge: false,
    knowledgeLearning: { status: "idle" },
    correctOnly: data.projection?.correct_only === true,
    peaks,
  });
  setDocStyles(styles, { dirty: false });
  fitCanvasToVideo();   // 视频信息先到的情形；后到的由 VideoStage 的 loadedmetadata 补上
  resetAutoGain();
  return { segs };
}

/** 文档在后端被整份换掉之后（主界面导入字幕、恢复历史版本）：重新读回来，撤销历史清空 */
export async function reloadDocument() {
  const videoID = getVid();
  const [data, peaks] = await Promise.all([documents.read(videoID), documents.peaks(videoID)]);
  resetHistory();
  resetScreenTextStore();
  stageStore.set({
    sel: null, scope: layoutStore.get().styleScope, drag: null, guides: { x: [], y: [] }, hint: null, nudgeAt: 0, edit: null,
  });
  selStore.set({ curTrack: -1, sel: -1, selSet: new Set(), preview: null });
  saveStore.set({ dirty: false, saving: false, conflicted: false });
  const { segs } = await applyDocument(videoID, data, peaks);
  bumpDoc();
  void refreshFontMetrics();
  relayout();
  syncZoomRange();
  ensureBlkWin(true);
  if (segs.length) select(0);
  setLoadedState();
}

export async function runBootSequence() {
  resetTransientState();
  const videoID = getVid();
  try {
    setupVideo().catch((error) => showVideoFallback(false, "视频加载失败：" + errText(error)));
    preloadSubtitles().catch(() => undefined);
    const [data, peaks] = await Promise.all([
      documents.read(videoID),
      documents.peaks(videoID),
    ]);
    const { segs } = await applyDocument(videoID, data, peaks);
    const entry = await mediaLibrary.get(videoID).catch(() => null);
    videoStore.set({ audioOnly: !!entry?.audioOnly, erasedFrom: entry?.erasedFrom ?? "" });
    // 视频轨片段存在本地媒体库里。打开时总是完整片：剪辑都在完整片里做，成片只供预览，要看再切过去
    const stored = normalizePieces(await mediaLibrary.getVideoEdit(videoID).catch(() => []));
    viewStore.set({ pieces: stored.length ? stored : null, focus: false });
    setDuration(peaks?.duration || (segs.length ? segs[segs.length - 1].t1 + 2 : 60));

    modalStore.set({ bootDone: true });
    bumpDoc();
    initSubtitles((text) => videoStore.set({ subBusy: text }))
      .catch((error) => toast("字幕预览渲染器加载失败：" + errText(error)));
    void refreshFontMetrics();
    relayout();
    syncZoomRange();
    ensureBlkWin(true);
    if (segs.length) select(0);
    setLoadedState();
    // 云端投影下来的文档常绑着这份样式表里没有的样式：照常出图（回退 origin/cn），但得说一声
    const unknown = unknownStyles();
    if (unknown.length) {
      toast("找不到样式模板 " + unknown.join("、") + "，相关轨道先用默认样式 · 点此查看",
        true, () => openStyleTabAt(unknown), 3000);
    }
  } catch (error) {
    toast("打开字幕失败：" + errText(error), true);
    backHome();
  }
}
