import { createStore } from '../../home/lib/createStore';
import {
  LAYOUT_KEY, LBL_W_MIN, ROW_H0, ROW_MAX, ROW_MIN, SPECTRUM_ROW_H0, VIDEO_ROW_H0, VIDEO_ROW_MAX, VIDEO_ROW_MIN,
  SPECTRUM_GAIN_MAX, WAVE_GAIN_MAX, WAVE_ROW_MAX, ZOOM_MAX,
} from '../constants';
import { clampN } from '../utils';
import { viewStore } from './viewStore';

// 与视频无关的本机偏好，存 localStorage；轨道隐藏/自定义轨行高随字幕数据存服务端。

export type SavedStyleScope = "track" | "line";

interface RawLayout {
  sideW?: number; pps?: number; lblW?: number; tlH?: number;
  rowH?: { video?: number; wave?: number; ja?: number; zh?: number };
  waveGain?: number; spectrumGain?: number; audioView?: "wave" | "spectrum"; scrubAudio?: boolean;
  snapPlayhead?: boolean; trimFollow?: boolean; lineTools?: boolean;
  styleScope?: SavedStyleScope;
}

export const LAYOUT: RawLayout = (() => {
  try { return JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null") || {}; } catch { return {}; }
})();

interface LayoutState {
  sideW: number;
  lblW: number;
  /** 轨道区可视高度（拖 hsplit 调）：轨道总高超过它就纵向滚动 */
  tlViewH: number;
  rowH: { video: number; wave: number; ja: number; zh: number };
  /** 波形显示增益：只放大画出来的高度，不动音频本身。0 = 自动 */
  waveGain: number;
  /** 频谱亮度，0 = 自动 */
  spectrumGain: number;
  audioView: "wave" | "spectrum";
  /** 擦洗音：拖时间轴/步进时播一小段声音，默认不开 */
  scrubAudio: boolean;
  snap: boolean;
  /** 拖播放头时吸到字幕边和切点，默认开 */
  snapPlayhead: boolean;
  /** 修剪跟随：拖字幕/片段边缘时画面跟到边缘那一帧，默认关 */
  trimFollow: boolean;
  /** 检查器里的行样式工具栏展开着，默认收起 */
  lineTools: boolean;
  /** 样式页和画面拖动记住上次选的是整条轨道还是仅这句，默认整条轨道 */
  styleScope: SavedStyleScope;
}

export const layoutStore = createStore<LayoutState>({
  sideW: clampN(LAYOUT.sideW, 340, 640, 400),
  lblW: clampN(LAYOUT.lblW, LBL_W_MIN, 360, 160),
  tlViewH: clampN(LAYOUT.tlH, 150, 900, Math.round(window.innerHeight * .45)),
  rowH: {
    video: clampN(LAYOUT.rowH?.video, VIDEO_ROW_MIN, VIDEO_ROW_MAX, VIDEO_ROW_H0),
    wave: clampN(LAYOUT.rowH?.wave, LAYOUT.audioView === "spectrum" ? SPECTRUM_ROW_H0 : ROW_MIN,
      WAVE_ROW_MAX, LAYOUT.audioView === "spectrum" ? SPECTRUM_ROW_H0 : ROW_H0),
    ja: clampN(LAYOUT.rowH?.ja, ROW_MIN, ROW_MAX, ROW_H0),
    zh: clampN(LAYOUT.rowH?.zh, ROW_MIN, ROW_MAX, ROW_H0),
  },
  waveGain: (typeof LAYOUT.waveGain === "number" && isFinite(LAYOUT.waveGain) && LAYOUT.waveGain >= 0)
    ? Math.min(LAYOUT.waveGain, WAVE_GAIN_MAX) : 0,
  spectrumGain: clampN(LAYOUT.spectrumGain, 0, SPECTRUM_GAIN_MAX, 0),
  audioView: LAYOUT.audioView === "spectrum" ? "spectrum" : "wave",
  scrubAudio: LAYOUT.scrubAudio === true,
  snap: true,
  snapPlayhead: LAYOUT.snapPlayhead !== false,
  trimFollow: LAYOUT.trimFollow === true,
  lineTools: LAYOUT.lineTools === true,
  styleScope: LAYOUT.styleScope === "line" ? "line" : "track",
});

/** 缩放的初值也来自本机偏好（下限等视口/时长就绪后再钳） */
viewStore.set({ pps: clampN(LAYOUT.pps, 0.001, ZOOM_MAX, 46) });

let saveTimer: ReturnType<typeof setTimeout> | undefined;

function persistLayout() {
  const l = layoutStore.get();
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({
      sideW: l.sideW, pps: viewStore.get().pps, rowH: l.rowH, tlH: l.tlViewH,
      lblW: l.lblW, waveGain: l.waveGain, spectrumGain: l.spectrumGain, audioView: l.audioView,
      scrubAudio: l.scrubAudio, snapPlayhead: l.snapPlayhead, trimFollow: l.trimFollow,
      lineTools: l.lineTools, styleScope: l.styleScope,
    }));
  } catch { /* 隐私模式下写不进去，忽略 */ }
}

export function saveLayout() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    persistLayout();
  }, 300);
}

/** 关闭独立编辑器窗口前立即写入，避免最后一次拖动仍在防抖队列中。 */
export function flushLayout() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  persistLayout();
}

/** 轨道区高度再按窗口收一道，轨道再多也挤不掉视频区 */
export const tlCap = () => Math.min(layoutStore.get().tlViewH, Math.max(180, window.innerHeight - 300));

export const setRowH = (key: "video" | "wave" | "ja" | "zh", v: number) =>
  layoutStore.set(s => ({ rowH: { ...s.rowH, [key]: v } }));
