import { cuesOf, generatorOf, hasDrawingOf, placedLookOf, positionedCueOf, richLaneOf, takesFx } from '../../subtitles/build';
import { bandBlock, hGroupOf, layoutBlock, vGroupOf } from '../../subtitles/layout';
import type { BlockRect } from '../../subtitles/layout';
import { drawScale, parseDrawing } from '../../subtitles/ass/drawing';
import { layoutRich, positionAt, type RichLayout } from '../../subtitles/ass/layoutRich';
import { fileWrapStyle } from '../../subtitles/ass/write';
import type { LaneAss } from '../../subtitles/types';
import { getStyleSheet } from '../ass';
import { playStore } from '../store/playStore';
import { getOpenedAss } from './assBase';
import { outputLines } from './assBuild';
import { styleFields } from './styleEdit';
import type { Lang, Seg } from '../types';

/**
 * 画面上那些字幕块各自占哪块地方——预览里点选、拖动、画选中框都靠它。
 *
 * 坐标取自 src/subtitles/layout.ts，也就是逐字特效用的同一份排版复算，所以框和 libass
 * 真正画出来的字是同一套口径。两处近似要知道：
 *
 * - 字宽是 canvas 量出来逼近 libass 的（见 metrics.ts），有几个像素的出入；
 * - libass 的碰撞避让这里只做了简易模拟（见下），复杂场合会对不齐。
 *
 * 命中时按预览像素留出容差，减少度量误差导致的漏选。
 */
export interface SubtitleBox {
  /** outputLines 里的下标，也就是堆叠次序：越大越靠上层 */
  index: number;
  trackId: string;
  lang: Lang;
  /** 画面上真正生效的样式名：句子自己绑的优先，否则是经 resolveStyle 回退的轨道样式 */
  styleName: string;
  /** 轨道绑定上写的名字；样式表里没有它时与 styleName 不同 */
  boundStyle: string | null;
  /** 这一句自己绑的样式（没绑为 null）；样式表里没有它时照样跟随轨道 */
  ownStyle: string | null;
  trackName: string;
  seg: Seg | null;
  text: string;
  block: BlockRect;
  /** 被碰撞避让往回推了多少（0 = 没推）。不为 0 时框会偏离 MarginV 说的位置 */
  shifted: number;
  /** 这条线绑了生成型特效，真实画面是逐字 \pos 事件，框只是近似 */
  approximate: boolean;
  /** The seg carries its own `pos`: drawn with \pos, dragging writes seg.pos, not the style */
  positioned: boolean;
  /** Alignment that anchors this box: the seg's pos.an when positioned, else the style's */
  align: number;
  /**
   * The line's own ASS tags place it (alignment, position, margins): it cannot be dragged
   * yet, since a drag would change the style and the tags would win
   */
  tagPlaced: boolean;
  /** Turned this many degrees (counter-clockwise, as ASS) about a point: the frz tag about org */
  rotation: { deg: number; x: number; y: number } | null;
}

/**
 * A lane on screen. Positioned segs (on-screen text) can show several at once on the same
 * lane, so `seg` pins which one when the selection came from clicking a positioned box.
 */
export interface LaneRef { trackId: string; lang: Lang; seg?: Seg | null }

export const sameLane = (a: LaneRef | null, b: LaneRef | null) =>
  !!a && !!b && a.trackId === b.trackId && a.lang === b.lang;

/**
 * libass 的 fix_collisions 的简易模拟：下对齐的行互相挤时往上让，上对齐的往下让。
 * 中间对齐那三个不动——libass 不像边对齐那样堆叠它们，硬堆会把框画到没有字的地方。
 *
 * 这里只处理本编辑器会发出的那种事件（全是 Layer 0、没有 \pos、默认碰撞模式）。
 * Positioned boxes are skipped: libass never moves \pos events out of the way.
 */
function avoidCollisions(boxes: SubtitleBox[]) {
  const placed: SubtitleBox[] = [];
  for (const box of boxes) {
    if (box.positioned) continue;
    const group = vGroupOf(box.align);
    if (group === 2) continue;
    // 只避让实际相交的文字，按移动方向依次检查，避免推入下一块。
    const rect = box.block.content;
    const obstacles = placed.filter(other => vGroupOf(other.align) === group)
      .map(other => other.block.content)
      .filter(r => rect.left < r.left + r.width && r.left < rect.left + rect.width)
      .sort((a, b) => group === 1 ? b.top + b.height - a.top - a.height : a.top - b.top);
    for (const r of obstacles) {
      if (rect.top >= r.top + r.height || r.top >= rect.top + rect.height) continue;
      shift(box, group === 1 ? r.top - rect.height - rect.top : r.top + r.height - rect.top);
    }
    placed.push(box);
  }
}

export function anchorOf(block: BlockRect, align: number) {
  const h = hGroupOf(align), v = vGroupOf(align);
  return {
    x: block.left + (h === 1 ? 0 : h === 2 ? block.width / 2 : block.width),
    y: block.top + (v === 3 ? 0 : v === 2 ? block.height / 2 : block.height),
  };
}

function shift(box: SubtitleBox, dy: number) {
  box.block.top += dy;
  box.block.content.top += dy;
  for (const line of box.block.lines) line.top += dy;
  // Anchor-based rotation moves with the block; explicit \org stays fixed on screen
  if (box.rotation && !box.seg?.ass?.[box.lang]?.line?.origin) box.rotation.y += dy;
  box.shifted += dy;
}

/** The style's Angle: AssStyle does not model it, so it is read from the style's own fields */
function angleOf(styleName: string): number {
  const value = Number(styleFields(styleName).angle);
  return Number.isFinite(value) ? value : 0;
}

const TURNS = new Set(["frz", "fr"]);

const placedByTags = (lane: LaneAss | null): boolean =>
  !!lane && (!!lane.line?.align || !!lane.line?.position || !!lane.line?.origin || !!lane.margin?.some(Boolean)
    || !!lane.inline?.some(op => op.tags.some(token => token.k === "tag" && TURNS.has(token.n))));

/**
 * A lane read from an ASS file (or carrying tags) is laid out with its tags: per-run sizes,
 * `\q`, `\pos` / `\move` at this moment, event margins. Null for the plain path.
 */
function richLayoutOf(lane: LaneAss | null, text: string, styleName: string, t0: number, t1: number,
  t: number): RichLayout | null {
  if (!lane) return null;
  const sheet = getStyleSheet();
  const style = sheet.styleMap[styleName];
  if (!style) return null;
  const opened = getOpenedAss();
  return layoutRich(text, lane, style, sheet, {
    wrapStyle: opened ? fileWrapStyle(opened.file) : 1,
    atMs: (t - t0) * 1000,
    durationMs: (t1 - t0) * 1000,
    angle: angleOf(styleName),
  });
}

/** Bounding box for a pure vector drawing (`\p1` with empty plain text) so it can be selected & edited */
function drawingBlockOf(lane: LaneAss, style: { scx: number; scy: number }, sheet: { playRes: { x: number; y: number } }): BlockRect {
  const origin = positionAt(lane.line, { atMs: 0 }) ?? { x: 0, y: 0 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const op of lane.inline ?? []) {
    if (op.draw === undefined) continue;
    const path = parseDrawing(op.draw);
    if (!path) continue;
    const pTag = [...op.tags].reverse().find(t => t.k === "tag" && t.n === "p");
    const k = drawScale(pTag && pTag.k === "tag" ? Number(pTag.v) : 1);
    const sx = (style.scx || 100) / 100 / k;
    const sy = (style.scy || 100) / 100 / k;
    for (const c of path) {
      const pts = [c.start, ...c.segs.flatMap(s => (s.k === "b" ? [s.c1, s.c2, s.to] : [s.to]))];
      for (const p of pts) {
        const px = origin.x + p.x * sx, py = origin.y + p.y * sy;
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
    }
  }
  if (!Number.isFinite(minX)) {
    minX = origin.x || sheet.playRes.x * 0.4;
    minY = origin.y || sheet.playRes.y * 0.4;
    maxX = minX + 40;
    maxY = minY + 40;
  }
  const width = Math.max(16, maxX - minX);
  const height = Math.max(16, maxY - minY);
  const content = { left: minX, top: minY, width, height };
  return { left: minX, top: minY, width, height, content, lineHeight: height, lines: [] };
}

/** Rotation from a positioned cue's own `\frz`/`\fr` tag (or its style's Angle) */
function placedRotationOf(lane: LaneAss | undefined, styleName: string, x: number, y: number): SubtitleBox["rotation"] {
  let deg = angleOf(styleName);
  const baseDeg = deg;
  for (const token of placedLookOf(lane)) {
    if (token.k === "tag" && (token.n === "frz" || token.n === "fr")) {
      deg = token.v === null ? baseDeg : Number(token.v) || 0;
    }
  }
  return deg || deg !== baseDeg ? { deg, x, y } : null;
}

/** 当前播放头时刻画面上的所有字幕块，按绘制顺序（后画的在数组后面） */
export function subtitleBoxesAt(t = playStore.get().t): SubtitleBox[] {
  const sheet = getStyleSheet();
  const boxes: SubtitleBox[] = [];
  const lines = outputLines();
  lines.forEach((line, index) => {
    // 时间口径必须与 buildAssFrom 一致：钳重叠会改出点，自己再算一遍就会选错句。
    // Positioned cues are never clamped and may overlap, so a lane can show several at once
    for (const cue of cuesOf(line, sheet).filter(c => t >= c.t0 && t < c.t1)) {
      const style = sheet.styleMap[cue.style];
      if (!style) continue;
      // 取原始文本：assTx 会把换行转成 \N，layoutBlock 认的是 \n
      const text = (cue.segment[line.lang] || "").trim();
      const rawLane = cue.segment.ass?.[line.lang];
      const pureDraw = !text && hasDrawingOf(rawLane);
      if (!text && !pureDraw) continue;
      const placed = cue.segment.pos && text ? positionedCueOf(cue.segment, line, lines, sheet) : null;
      // An opened file writes every lane of a bound segment through layoutRich (ass/write.ts)
      const lane = placed ? null
        : pureDraw ? rawLane!
          : getOpenedAss() && cue.segment.ass ? (cue.segment.ass[line.lang] ?? {}) : richLaneOf(cue.segment, line);
      const rich = pureDraw ? null : richLayoutOf(lane, cue.segment[line.lang], cue.style, cue.t0, cue.t1, t);
      boxes.push({
        index,
        trackId: line.trackId,
        lang: line.lang,
        styleName: cue.style,
        boundStyle: line.meta.style,
        ownStyle: cue.segment.style?.[line.lang] ?? null,
        trackName: line.name,
        seg: cue.segment as Seg,
        text,
        block: placed ? placed.block : pureDraw ? drawingBlockOf(rawLane!, style, sheet) : rich ? rich.block : layoutBlock(text, style, sheet),
        shifted: 0,
        // Under a per-glyph effect the glyphs come and go and pop: the box is where they rest
        approximate: pureDraw || (rich?.approximate ?? false) || (!!generatorOf(line) && takesFx(cue.segment.ass?.[line.lang])),
        positioned: !!placed || !!rich?.positioned || (pureDraw && !!rawLane?.line?.position),
        align: placed ? placed.an : rich ? rich.align : style.align,
        tagPlaced: placedByTags(lane),
        rotation: placed ? placedRotationOf(rawLane, cue.style, placed.x, placed.y) : rich?.rotation ?? null,
      });
    }
  });
  avoidCollisions(boxes);
  for (const box of boxes) {
    if (box.rotation) continue;
    const deg = angleOf(box.styleName);
    if (deg) box.rotation = { deg, ...anchorOf(box.block, box.align) };
  }
  return boxes;
}

/**
 * 某条 lane 在当前时刻的框。没有可见句时给一个「带」——擦洗时每越过一段空隙就丢一次
 * 选中会很难用，所以空隙里也要能继续选中和拖动。
 */
export function boxForLane(lane: LaneRef, t = playStore.get().t): SubtitleBox | null {
  const onLane = subtitleBoxesAt(t).filter(box => sameLane(box, lane));
  // A positioned pick stays on its own seg; while that seg is off screen there is no box
  // (a margin band means nothing for text that carries its own position)
  if (lane.seg?.pos) return onLane.find(box => box.seg === lane.seg) ?? null;
  // A line placed by its own pos stays picked while it is on screen
  const picked = lane.seg ? onLane.find(box => box.seg === lane.seg) : undefined;
  if (picked) return picked;
  const live = onLane.find(box => !box.positioned) ?? onLane[0];
  if (live) return live;

  const sheet = getStyleSheet();
  const found = outputLines().findIndex(line => line.trackId === lane.trackId && line.lang === lane.lang);
  if (found < 0) return null;
  const line = outputLines()[found];
  const style = sheet.styleMap[line.style];
  if (!style) return null;
  return {
    index: found,
    trackId: line.trackId,
    lang: line.lang,
    styleName: line.style,
    boundStyle: line.meta.style,
    ownStyle: null,
    trackName: line.name,
    seg: null,
    text: "",
    block: bandBlock(style, sheet),
    shifted: 0,
    approximate: !!generatorOf(line),
    positioned: false,
    align: style.align,
    tagPlaced: false,
    rotation: null,
  };
}

/** 就地改这一句时框放哪：画面上它自己那块；还没写字的空句用轨道的「带」；不上画面的句为 null */
export function editBoxFor(lane: LaneRef & { seg: Seg }): SubtitleBox | null {
  const box = boxForLane(lane);
  if (box?.seg === lane.seg) return box;
  return box && !box.seg && !lane.seg[lane.lang].trim() ? box : null;
}

/** 命中测试只查文字紧致区域（content），避免默认全宽文本框拦截空白处的播放/暂停点击 */
const distanceToText = (box: SubtitleBox, px: number, py: number, sx: number, sy: number) => {
  let x = px, y = py;
  if (box.rotation) {
    // Into the box's own frame: turn the point back by the box's rotation (ASS turns
    // counter-clockwise on screen, y pointing down)
    const r = box.rotation, a = r.deg * Math.PI / 180;
    const dx = px - r.x, dy = py - r.y;
    x = r.x + dx * Math.cos(a) - dy * Math.sin(a);
    y = r.y + dx * Math.sin(a) + dy * Math.cos(a);
  }
  const r = box.block.content;
  return Math.hypot(Math.max(r.left - x, x - r.left - r.width, 0) * sx,
    Math.max(r.top - y, y - r.top - r.height, 0) * sy);
};

/**
 * 点中了哪一块。命中多个时默认取最上层（数组末尾），`cycleFrom` 给的是上一次命中的
 * 下标，用来在重叠的块之间轮换（Alt+点击）。
 *
 * 命中测试用文字区域的外接矩形而不是整个容器宽：点击文字两侧空白处照常切播放/暂停，
 * 命中选中后再展开完整宽度的文本框。
 */
export function hitTest(boxes: SubtitleBox[], x: number, y: number,
  cycleFrom?: number | SubtitleBox, scale?: { sx: number; sy: number }): SubtitleBox | null {
  // 直接命中优先，其次选 6 个 CSS 像素内最近的文字，同距才按层级轮换。
  let nearest = scale ? 6 : 0;
  const hits: SubtitleBox[] = [];
  for (const box of boxes) {
    const distance = distanceToText(box, x, y, scale?.sx ?? 1, scale?.sy ?? 1);
    if (distance > nearest) continue;
    if (distance < nearest) hits.length = 0;
    nearest = distance;
    hits.push(box);
  }
  if (!hits.length) return null;
  if (cycleFrom === undefined) return hits[hits.length - 1];
  // Several boxes can share one outputLines index (positioned segs); a box pins its own seg
  const at = typeof cycleFrom === "number"
    ? hits.findIndex(box => box.index === cycleFrom)
    : hits.findIndex(box => box.index === cycleFrom.index && box.seg === cycleFrom.seg);
  return hits[(at + hits.length - 1) % hits.length];
}

/** The selection a click on this box should make */
export const laneOfBox = (box: SubtitleBox): LaneRef => (box.positioned
  ? { trackId: box.trackId, lang: box.lang, seg: box.seg }
  : { trackId: box.trackId, lang: box.lang });
