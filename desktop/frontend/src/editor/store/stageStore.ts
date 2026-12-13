import { createStore } from '../../home/lib/createStore';
import type { LaneRef } from '../lib/stageHit';
import type { Lang, Seg } from '../types';
import { layoutStore, saveLayout } from './layoutStore';
import { modalStore } from './uiStore';

/**
 * 预览画面里的直接操控状态。选中锚定在 **lane**（哪条轨的哪个语言轴）而不是某一句：
 * 框宽随每句文本变，擦洗过去时句子来来去去，但用户心里选中的是「这条字幕」。
 */
export interface DragKind {
  kind: "move" | "resize" | "rotate";
  /** resize 的柄：左右调宽（w / e） */
  handle?: Handle;
}

export type Handle = "e" | "w";

/** 样式页和画面拖动改的是谁：整条轨道 / 仅这句 / 选中的几句 */
export type StyleScope = "track" | "line" | "sel";

interface StageState {
  sel: LaneRef | null;
  /** 整条轨道 / 仅这句会记住到本机偏好；选中几句只在当前多选时生效 */
  scope: StyleScope;
  drag: DragKind | null;
  /** 吸附参考线，PlayRes 坐标 */
  guides: { x: number[]; y: number[] };
  /** 框上那条行内提示（例如垂直居中不吃 MarginV） */
  hint: string | null;
  /** 上一次方向键微调的时刻。连着按算一步撤销，换了选中或隔久了就重新落栈 */
  nudgeAt: number;
  /** 双击画面里的字幕进入的就地改字：认准那条 lane 上的那一句，换句/起播就收起 */
  edit: (LaneRef & { seg: Seg }) | null;
}

export const stageStore = createStore<StageState>({
  sel: null,
  scope: layoutStore.get().styleScope,
  drag: null,
  guides: { x: [], y: [] },
  hint: null,
  nudgeAt: 0,
  edit: null,
});

export const selectLane = (sel: LaneRef | null) =>
  stageStore.set({ sel, guides: { x: [], y: [] }, hint: null, nudgeAt: 0 });

export const clearStageSelection = () => selectLane(null);

/** 切换样式修改范围；选「整条轨道」或「仅这句」时记住选择 */
export function setStyleScope(scope: StyleScope) {
  stageStore.set({ scope });
  if (scope !== "sel") {
    layoutStore.set({ styleScope: scope });
    saveLayout();
  }
}

/** 离开样式页时收起临时的「选中几句」，回到记住的「整条轨道 / 仅这句」 */
export function leaveStyleScope() {
  if (stageStore.get().scope === "sel") {
    stageStore.set({ scope: layoutStore.get().styleScope });
  }
}

/** 打开样式页，并切到某条轨道的某一行 */
export function openLaneStyle(trackId: string, lang: Lang) {
  modalStore.set({ sideTab: "style" });
  selectLane({ trackId, lang });
}
