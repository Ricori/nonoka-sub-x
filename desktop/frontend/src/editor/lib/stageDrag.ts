import { DEFAULT_MARGIN_H } from '../../subtitles/constants';
import { ignoresMarginV, marginsForBlock } from '../../subtitles/layout';
import type { BlockRect, Rect } from '../../subtitles/layout';
import { inkMetricsOf } from '../../subtitles/metrics';
import { getPlayRes, getStyleSheet } from '../ass';
import { layoutStore } from '../store/layoutStore';
import { playStore } from '../store/playStore';
import { locateSeg, segsOf } from '../store/docStore';
import { select, setActiveTrack } from '../store/selectionStore';
import { clearStageSelection, selectLane, stageStore } from '../store/stageStore';
import { videoStore } from '../store/videoStore';
import type { Handle } from '../store/stageStore';
import { pushHistory } from './history';
import { anchorOf, boxForLane, editBoxFor, hitTest, laneOfBox, sameLane, subtitleBoxesAt } from './stageHit';
export { anchorOf };
import type { SubtitleBox } from './stageHit';
import { ownStyleOf, patchStyle, styleFields } from './styleEdit';
import { writeSegPos } from './segPos';
import {
  baseFieldsOf, laneAssOf, outputLineOf, refreshLines, trackIdOf, writeLaneAss,
} from './lineEdit';
import { onPauseUI, seek, setPlaying } from './playback';
import { lineOverrides, movedLane, setLineFields } from '../../subtitles/ass/lineEdit';
import type { LaneAss } from '../../subtitles/types';
import type { AssStyle, Lang, Seg, SegmentPos, Ti } from '../types';

/**
 * 预览画面里的拖动：移动改三个 Margin（保持文本框宽度不变）、拖左右柄改 MarginL/MarginR
 * 调整文本框宽度（文字按字号自动换行、框高随行数自适应）、拖顶上的柄改 Angle。
 * 默认改的是这条轨道（它自己那份样式，见 styleEdit.ts::ownStyleOf），别的轨不动；样式页选了
 * 「仅这句」、或这句单独用了别的模板时，只写这一句的标签（见 lineOnly）。
 *
 * 几条从 laneDrag.ts 沿用的约定：pointer capture 挂在稳定祖先（.stage）上，因为框每帧
 * 重渲染；pushHistory 在第一次 pointermove 才懒触发，于是纯点击不进撤销栈；
 * pointercancel 与 pointerup 一起处理。
 */

/** 吸附容差（屏幕像素）。换算成 PlayRes 单位后随舞台大小变，屏幕上看着恒定 */
const SNAP_PX = 6;
const MIN_BOX_WIDTH = 40;

interface Session {
  kind: "move" | "resize" | "rotate";
  handle?: Handle;
  styleName: string;
  /** 起拖那一刻的样式：平移与调宽都以它为基准，避免逐帧漂移 */
  style0: AssStyle;
  block0: BlockRect;
  /** rotate 的旋转中心，PlayRes 坐标 */
  pivot: { x: number; y: number };
  angle0: number;
  screenAngle0: number;
  origin: { x: number; y: number };
  others: SubtitleBox[];
  sx: number;
  sy: number;
  rect: DOMRect;
  pushed: boolean;
  /** Positioned seg being dragged: moves write seg.pos instead of the style's margins */
  seg: Seg | null;
  pos0: SegmentPos | null;
  trackId: string;
  lang: Lang;
  /** Only this line is being edited: moves write `\pos` / `\move`, rotation `\frz`, resizing its margins */
  tagLine: TagLine | null;
}

interface TagLine {
  seg: Seg;
  lang: Lang;
  lane0: LaneAss | undefined;
  /** Where the line is anchored now (its `\pos` when it has none yet) */
  anchor0: { x: number; y: number };
  /** The fields of the style it is drawn in */
  base: Record<string, string>;
}

/** 拖这一句只动这一句：修改范围不是整条轨道，或者它没跟随轨道（改轨道它也不会动） */
export const lineOnly = (box: SubtitleBox): boolean => !!box.seg && !box.seg.pos
  && (stageStore.get().scope !== "track"
    || (!!box.ownStyle && box.ownStyle === box.styleName));

function tagLineOf(box: SubtitleBox, block: BlockRect): TagLine | null {
  if ((!box.tagPlaced && !lineOnly(box)) || !box.seg || box.seg.pos) return null;
  const line = outputLineOf(box.trackId, box.lang);
  if (!line) return null;
  return {
    seg: box.seg, lang: box.lang, lane0: laneAssOf(box.seg, box.lang),
    anchor0: anchorOf(block, box.align), base: baseFieldsOf(box.seg, line),
  };
}

let session: Session | null = null;
/** 命中字幕时吞掉紧随其后的那次 click —— pointerdown 和 click 是两个事件，stopPropagation 拦不住 */
let swallowClick = false;
let blankStart: { x: number; y: number } | null = null;
let frame = 0;
let pending: PointerEvent | null = null;

export const shouldSwallowStageClick = (event?: React.MouseEvent) => {
  // 漏选时也不要把拖拽手势当成播放点击。
  const dragged = blankStart && event && Math.hypot(event.clientX - blankStart.x, event.clientY - blankStart.y) >= 4;
  blankStart = null;
  const swallow = swallowClick || !!dragged;
  swallowClick = false;
  return swallow;
};

const toPlayRes = (rect: DOMRect, sx: number, sy: number, clientX: number, clientY: number) =>
  ({ x: (clientX - rect.left) / sx, y: (clientY - rect.top) / sy });

const screenAngleAt = (pivot: { x: number; y: number }, x: number, y: number) =>
  Math.atan2(y - pivot.y, x - pivot.x) * 180 / Math.PI;

/** 归一到 (-180, 180]，免得连着转几圈后数值变得没法读 */
function normaliseAngle(deg: number): number {
  let value = ((deg + 180) % 360 + 360) % 360 - 180;
  if (value === -180) value = 180;
  return Math.round(value * 10) / 10;
}

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

// ── 吸附 ─────────────────────────────────────────────────────
// 候选：画面中线、标题安全区、样式自己当前的边距（吸回原位），以及别的字幕块的边。

function snapTargets(session: Session) {
  const { x: X, y: Y } = getPlayRes();
  const xs = [0, X, DEFAULT_MARGIN_H, X - DEFAULT_MARGIN_H, X / 2, X * 0.1, X * 0.9];
  const ys = [Y / 2, Y * 0.1, Y * 0.9, session.block0.top, session.block0.top + session.block0.height];
  const cover = session.seg?.cover?.box;
  if (session.seg) {
    // Positioned text snaps back onto the original text's box (edges and centre). The box bounds
    // ink while the block is libass's line boxes, so vertical targets make room for the font's
    // own gap above and below the glyphs: the ink, not the line box, lands on the original
    if (cover) {
      const ink = inkMetricsOf(session.style0.font);
      const above = ink.top * session.block0.lineHeight, below = ink.bottom * session.block0.lineHeight;
      xs.push(cover[0] * X, (cover[0] + cover[2]) / 2 * X, cover[2] * X);
      ys.push(cover[1] * Y - above, (cover[1] + cover[3]) / 2 * Y + (below - above) / 2, cover[3] * Y + below);
    }
  } else {
    xs.push(session.style0.ml, X - session.style0.mr);
  }
  for (const box of session.others) {
    xs.push(box.block.left, box.block.left + box.block.width / 2, box.block.left + box.block.width);
    ys.push(box.block.top, box.block.top + box.block.height / 2, box.block.top + box.block.height);
  }
  return { xs, ys };
}

/** 三个参考点里最先落进容差的那个吸附量；没有就返回 0 */
function bestSnap(edges: number[], targets: number[], tolerance: number) {
  let best = 0, bestDistance = tolerance, hit: number | null = null;
  for (const target of targets) {
    for (const edge of edges) {
      const distance = Math.abs(target - edge);
      if (distance < bestDistance) { bestDistance = distance; best = target - edge; hit = target; }
    }
  }
  return { delta: best, guide: hit };
}

function applySnap(session: Session, want: Rect, off: boolean): Rect {
  if (off || !layoutStore.get().snap) {
    stageStore.set({ guides: { x: [], y: [] } });
    return want;
  }
  const { xs, ys } = snapTargets(session);
  const tolerance = SNAP_PX / session.sx;
  const x = bestSnap([want.left, want.left + want.width / 2, want.left + want.width], xs, tolerance);
  const y = bestSnap([want.top, want.top + want.height / 2, want.top + want.height], ys, SNAP_PX / session.sy);
  stageStore.set({
    guides: { x: x.guide === null ? [] : [x.guide], y: y.guide === null ? [] : [y.guide] },
  });
  return { ...want, left: want.left + x.delta, top: want.top + y.delta };
}

// ── 各种拖动 ──────────────────────────────────────────────────

/** Positioned seg: translate its \pos by the snapped block offset */
function movePosTo(session: Session, point: { x: number; y: number }, alt: boolean) {
  const { seg, pos0 } = session;
  if (!seg || !pos0) return;
  const want = applySnap(session, {
    left: session.block0.left + point.x - session.origin.x,
    top: session.block0.top + point.y - session.origin.y,
    width: session.block0.width, height: session.block0.height,
  }, alt);
  const { x: X, y: Y } = getPlayRes();
  writeSegPos(seg, {
    x: pos0.x + (want.left - session.block0.left) / X,
    y: pos0.y + (want.top - session.block0.top) / Y,
  });
}

/** A tag-placed line: its `\pos` (or both `\move` points) follows the snapped block */
function moveTagTo(session: Session, point: { x: number; y: number }, alt: boolean) {
  const t = session.tagLine!;
  const want = applySnap(session, {
    left: session.block0.left + point.x - session.origin.x,
    top: session.block0.top + point.y - session.origin.y,
    width: session.block0.width, height: session.block0.height,
  }, alt);
  writeLaneAss(t.seg, t.lang, movedLane(t.lane0, t.anchor0, want.left - session.block0.left,
    want.top - session.block0.top));
  refreshLines();
}

function moveTo(session: Session, point: { x: number; y: number }, alt: boolean) {
  if (session.seg) { movePosTo(session, point, alt); return; }
  if (session.tagLine) { moveTagTo(session, point, alt); return; }
  const dx = point.x - session.origin.x;
  // 垂直居中时 libass 忽略 MarginV：锁死 Y 轴，并在框上挂个一键切换的提示
  const locked = ignoresMarginV(session.style0.align);
  const dy = locked ? 0 : point.y - session.origin.y;
  const want = applySnap(session, {
    left: session.block0.left + dx, top: session.block0.top + dy,
    width: session.block0.width, height: session.block0.height,
  }, alt);
  patchStyle(session.styleName, marginsForBlock(want, session.style0, getStyleSheet()));
  if (locked) stageStore.set({ hint: "middle-v" });
}

/** 拖左右柄调整文本框宽度：只改 MarginL 或 MarginR，文字按新宽度自动折行、框高自适应 */
function resizeTo(session: Session, point: { x: number; y: number }, alt: boolean) {
  const { x: X } = getPlayRes();
  const handle = session.handle ?? "e";
  const minWidth = Math.min(X, Math.max(MIN_BOX_WIDTH, Math.round(session.style0.size * session.style0.scx / 100)));
  const snapEdge = (value: number, lo: number, hi: number): number => {
    const clamped = clamp(value, lo, hi);
    if (alt || !layoutStore.get().snap) {
      stageStore.set({ guides: { x: [], y: [] } });
      return clamped;
    }
    const { xs } = snapTargets(session);
    const snap = bestSnap([clamped], xs, SNAP_PX / session.sx);
    const next = clamp(clamped + snap.delta, lo, hi);
    const hit = snap.guide !== null && Math.abs(next - (clamped + snap.delta)) < 0.5;
    stageStore.set({ guides: { x: hit ? [snap.guide!] : [], y: [] } });
    return hit ? next : clamped;
  };

  const t = session.tagLine;
  const own = t ? lineOverrides(t.lane0, t.base) : {};
  const write = (key: "marginl" | "marginr", value: number) => {
    if (!t) { patchStyle(session.styleName, { [key]: Math.round(value) }); return; }
    // An event margin of 0 means "the style's"
    writeLaneAss(t.seg, t.lang, setLineFields(t.lane0, { [key]: Math.max(1, Math.round(value)) }, t.base));
    refreshLines();
  };
  if (handle === "w") {
    const right = X - Number(own.marginr ?? session.style0.mr);
    write("marginl", snapEdge(point.x, 0, Math.max(0, right - minWidth)));
  } else {
    const left = Number(own.marginl ?? session.style0.ml);
    write("marginr", X - snapEdge(point.x, Math.min(X, left + minWidth), X));
  }
}

function rotateTo(session: Session, point: { x: number; y: number }, shift: boolean) {
  // ASS 的 \frz 逆时针为正，而屏幕 y 轴朝下让 atan2 顺时针为正，所以取负号
  const delta = screenAngleAt(session.pivot, point.x, point.y) - session.screenAngle0;
  let angle = normaliseAngle(session.angle0 - delta);
  if (shift) angle = Math.round(angle / 15) * 15;
  const t = session.tagLine;
  if (t) {
    writeLaneAss(t.seg, t.lang, setLineFields(t.lane0, { angle }, t.base));
    refreshLines();
    return;
  }
  patchStyle(session.styleName, { angle });
}

// ── 会话 ──────────────────────────────────────────────────────

function apply(event: PointerEvent) {
  if (!session) return;
  const point = toPlayRes(session.rect, session.sx, session.sy, event.clientX, event.clientY);
  if (!session.pushed) {
    // 懒入栈：光点一下选中不该占一步撤销
    pushHistory();
    session.pushed = true;
    if (!session.seg && !session.tagLine) {
      session.styleName = ownStyleOf(session.trackId, session.lang) ?? session.styleName;
    }
  }
  if (session.kind === "move") moveTo(session, point, event.altKey);
  else if (session.kind === "resize") resizeTo(session, point, event.altKey);
  else rotateTo(session, point, event.shiftKey);
}

export function beginDrag(
  event: React.PointerEvent | PointerEvent,
  stage: HTMLElement,
  box: SubtitleBox,
  kind: "move" | "resize" | "rotate",
  handle?: Handle,
) {
  const sheet = getStyleSheet();
  const style0 = sheet.styleMap[box.styleName];
  if (!style0) return;
  const seg = box.positioned && box.seg?.pos ? box.seg : null;
  // Positioned text has no margins to resize or style angle of its own: move only
  if (seg && kind !== "move") return;
  const rect = stage.getBoundingClientRect();
  const sx = rect.width / sheet.playRes.x, sy = rect.height / sheet.playRes.y;
  const origin = toPlayRes(rect, sx, sy, event.clientX, event.clientY);
  // 碰撞避让推过的块，其 block.top 与 MarginV 对不上；反解要用未推移的那份
  const block0 = box.shifted && !lineOnly(box)
    ? { ...box.block, top: box.block.top - box.shifted }
    : box.block;

  // Placed by its own tags: a drag writes the tags (the style would not move it); no resizing.
  // Use the visible (possibly collision-shifted) box.block so converting to \pos does not jump.
  const tagLine = tagLineOf(box, box.block);
  if (box.tagPlaced && (!tagLine || kind === "resize")) return;
  const pivot = box.rotation ? { x: box.rotation.x, y: box.rotation.y }
    : anchorOf(tagLine ? box.block : block0, box.align);

  session = {
    kind, handle, styleName: box.styleName, style0, block0, pivot, tagLine, trackId: box.trackId, lang: box.lang,
    angle0: box.rotation?.deg ?? styleAngle(box.styleName),
    screenAngle0: screenAngleAt(pivot, origin.x, origin.y),
    origin, sx, sy, rect, pushed: false,
    seg, pos0: seg?.pos ? { ...seg.pos } : null,
    // Other positioned boxes on the same lane are separate pieces of text and still snap targets
    others: subtitleBoxesAt().filter(other =>
      !(sameLane(other, box) && (!box.positioned || other.seg === box.seg))),
  };
  stageStore.set({ drag: { kind, handle } });
  swallowClick = true;
  stage.setPointerCapture(event.pointerId);

  const onMove = (moveEvent: PointerEvent) => {
    pending = moveEvent;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (pending) apply(pending);
      pending = null;
    });
  };
  const done = () => {
    stage.removeEventListener("pointermove", onMove);
    stage.removeEventListener("pointerup", done);
    stage.removeEventListener("pointercancel", done);
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    if (pending) { apply(pending); pending = null; }
    session = null;
    stageStore.set({ drag: null, guides: { x: [], y: [] } });
  };
  stage.addEventListener("pointermove", onMove);
  stage.addEventListener("pointerup", done);
  stage.addEventListener("pointercancel", done);
}

/** Angle 不在 AssStyle 的建模范围内（它是有损投影），只能从 23 字段原文里读 */
export function styleAngle(name: string): number {
  const value = Number(styleFields(name).angle);
  return Number.isFinite(value) ? value : 0;
}

/**
 * 舞台上的 pointerdown：命中字幕就选中并起拖，没命中就什么都不做——
 * .stage 原来的 onClick 照常切播放。
 */
export function onStagePointerDown(event: React.PointerEvent, stage: HTMLElement): boolean {
  swallowClick = false;
  blankStart = null;
  if (event.button !== 0 || playStore.get().playing) return false;
  const sheet = getStyleSheet();
  const rect = stage.getBoundingClientRect();
  const point = toPlayRes(rect, rect.width / sheet.playRes.x, rect.height / sheet.playRes.y,
    event.clientX, event.clientY);
  const boxes = subtitleBoxesAt();
  const current = stageStore.get().sel;
  const cycleFrom = event.altKey && current
    ? boxes.find(box => sameLane(box, current) && (!current.seg || box.seg === current.seg))
    : undefined;
  const hit = hitTest(boxes, point.x, point.y, cycleFrom,
    { sx: rect.width / sheet.playRes.x, sy: rect.height / sheet.playRes.y });
  if (!hit) {
    blankStart = { x: event.clientX, y: event.clientY };
    // 点在画面空白处：取消选中（这次点击照常切播放/暂停）
    if (current) clearStageSelection();
    return false;
  }
  event.preventDefault();
  selectLane(laneOfBox(hit));
  beginDrag(event, stage, hit, "move");
  return true;
}

/** 对指定字幕块打开画面上的就地改字框 */
export function openInlineEditForBox(box: SubtitleBox): boolean {
  if (playStore.get().playing || !box.seg) return false;
  const at = locateSeg(box.seg);
  if (!at) return false;
  setActiveTrack(at.ti, { silent: true });
  select(at.i, { scroll: true });
  selectLane(laneOfBox(box));
  stageStore.set({ edit: { trackId: box.trackId, lang: box.lang, seg: box.seg } });
  return true;
}

/** 停下播放、跳到这一句，并在画面上打开改字框；画面上改不了（注释行、没加载视频）返回 false */
export function editLineOnStage(ti: Ti, i: number, lang: Lang): boolean {
  const seg = segsOf(ti)[i];
  if (!seg) return false;
  setPlaying(false);
  // pause 事件是异步的：先把播放态落下，否则改字框一开就被当成「正在播放」收起
  if (playStore.get().playing) onPauseUI();
  setActiveTrack(ti, { silent: true });
  select(i, { scroll: true });
  seek(seg.t0 + 0.01);
  if (videoStore.get().fallbackOpen) return false;
  const edit = { trackId: trackIdOf(ti), lang, seg };
  const box = editBoxFor(edit);
  if (!box) return false;
  selectLane(laneOfBox(box));
  stageStore.set({ edit });
  return true;
}

/**
 * 舞台上的双击：命中哪句就把它设成当前句，并在画面上就地打开改字框。
 * 前面两次 pointerdown 已经选中了 lane（也起了拖，但没动就不进撤销栈），这里只管开框。
 */
export function onStageDoubleClick(event: React.MouseEvent, stage: HTMLElement): boolean {
  if (playStore.get().playing) return false;
  const sheet = getStyleSheet();
  const rect = stage.getBoundingClientRect();
  const point = toPlayRes(rect, rect.width / sheet.playRes.x, rect.height / sheet.playRes.y,
    event.clientX, event.clientY);
  const hit = hitTest(subtitleBoxesAt(), point.x, point.y, undefined,
    { sx: rect.width / sheet.playRes.x, sy: rect.height / sheet.playRes.y });
  if (!hit?.seg) return false;
  if (!openInlineEditForBox(hit)) return false;
  event.preventDefault();
  return true;
}

// 连着按方向键算一步撤销：隔了这么久再按才重新落栈（换了选中同样重新落栈，
// 时刻记在 stageStore 里，selectLane 会把它清零）
const NUDGE_COALESCE_MS = 800;

/** 方向键微调 */
export function nudgeSelection(dx: number, dy: number) {
  const lane = stageStore.get().sel;
  if (!lane) return;
  const box = boxForLane(lane);
  const sheet = getStyleSheet();
  const style = box && sheet.styleMap[box.styleName];
  // 空隙里没字、也不画框，不该被看不见地挪动
  if (!box?.seg || !style) return;
  // 标签定位的句：挪它自己的 \pos（还没有就按现在的位置加一个）
  if ((box.tagPlaced || lineOnly(box)) && !box.seg.pos) {
    if (!dx && !dy) return;
    const now = Date.now();
    const previous = stageStore.get().nudgeAt;
    if (!previous || now - previous > NUDGE_COALESCE_MS) pushHistory();
    stageStore.set({ nudgeAt: now });
    writeLaneAss(box.seg, box.lang, movedLane(laneAssOf(box.seg, box.lang), anchorOf(box.block, box.align), dx, dy));
    refreshLines();
    return;
  }
  if (box.positioned && box.seg.pos) {
    if (!dx && !dy) return;
    const now = Date.now();
    const previous = stageStore.get().nudgeAt;
    if (!previous || now - previous > NUDGE_COALESCE_MS) pushHistory();
    stageStore.set({ nudgeAt: now });
    writeSegPos(box.seg, {
      x: box.seg.pos.x + dx / sheet.playRes.x,
      y: box.seg.pos.y + dy / sheet.playRes.y,
    });
    return;
  }
  if (ignoresMarginV(style.align) && dy) {
    stageStore.set({ hint: "middle-v" });
    dy = 0;
  }
  if (!dx && !dy) return;
  const now = Date.now();
  const previous = stageStore.get().nudgeAt;
  if (!previous || now - previous > NUDGE_COALESCE_MS) pushHistory();
  stageStore.set({ nudgeAt: now });
  const block = box.shifted ? { ...box.block, top: box.block.top - box.shifted } : box.block;
  const margins = marginsForBlock({
    left: block.left + dx, top: block.top + dy, width: block.width, height: block.height,
  }, style, sheet);
  patchStyle(ownStyleOf(box.trackId, box.lang) ?? box.styleName, margins);
}

/**
 * Drags a point of a line's tags (a `\move` end, `\org`, a `\clip` edge, a scale corner):
 * `onPoint` gets the pointer in PlayRes units each frame. One undo step, pushed on the first
 * move so a plain click is not one.
 */
export function beginPointDrag(event: React.PointerEvent, stage: HTMLElement,
  onPoint: (point: { x: number; y: number }, event: PointerEvent) => void) {
  event.stopPropagation();
  event.preventDefault();
  const sheet = getStyleSheet();
  const rect = stage.getBoundingClientRect();
  const sx = rect.width / sheet.playRes.x, sy = rect.height / sheet.playRes.y;
  let pushed = false;
  let raf = 0;
  let last: PointerEvent | null = null;
  const run = (moveEvent: PointerEvent) => {
    if (!pushed) { pushHistory(); pushed = true; }
    onPoint(toPlayRes(rect, sx, sy, moveEvent.clientX, moveEvent.clientY), moveEvent);
  };
  const onMove = (moveEvent: PointerEvent) => {
    last = moveEvent;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (last) run(last);
      last = null;
    });
  };
  const done = () => {
    stage.removeEventListener("pointermove", onMove);
    stage.removeEventListener("pointerup", done);
    stage.removeEventListener("pointercancel", done);
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (last) { run(last); last = null; }
    stageStore.set({ drag: null });
  };
  stageStore.set({ drag: { kind: "move" } });
  swallowClick = true;
  stage.setPointerCapture(event.pointerId);
  stage.addEventListener("pointermove", onMove);
  stage.addEventListener("pointerup", done);
  stage.addEventListener("pointercancel", done);
}
