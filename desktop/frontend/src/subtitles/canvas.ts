import { rescaleLane, resampleOf } from './ass/rescale.ts';
import { resampleStyleText } from './styleEdit.ts';
import { CN_STYLE, ORIGIN_STYLE, parseSheet } from './styles.ts';
import type { Lang, SubtitleSegment, SubtitleSource } from './types.ts';

/**
 * 画布（PlayRes）的宽高比必须和画面一致：libass 横向位置按宽度缩放，字号只按高度缩放，
 * 两者不一致时 layoutBlock 算出的行宽就不是画面上的行宽（竖版视频一行能超出画面三倍）。
 */

export interface Size { x: number; y: number }

/** NNK 自己的样式表没写 PlayRes 时用的画布 */
export const DEFAULT_CANVAS: Size = { x: 1920, y: 1080 };

/** 宽高比差在这以内不换：854×480、1920×1088 这类都算 16:9 */
const ASPECT_TOLERANCE = 0.01;

/**
 * 默认画布配这个画面该换成多大；不用换返回 null。只动还在默认尺寸上的画布，用户改过的不碰。
 * 高度留在 1080，只改宽度：字号、描边这些按高度算的数值全都不变，后来补进来的默认样式
 * 也不用换算；预览代理和原片分辨率不同，算出来也是同一个画布。
 */
export function fittedCanvas(current: Size, frame: Size): Size | null {
  if (current.x !== DEFAULT_CANVAS.x || current.y !== DEFAULT_CANVAS.y) return null;
  if (!(frame.x > 0 && frame.y > 0)) return null;
  const aspect = frame.x / frame.y;
  if (Math.abs(aspect / (current.x / current.y) - 1) <= ASPECT_TOLERANCE) return null;
  return { x: Math.max(1, Math.round(current.y * aspect)), y: current.y };
}

/** 换画布时一起写进样式表的内置样式：它们随时可能被新轨道用上，边距也要跟着换算 */
export const CANVAS_BUILTINS: readonly string[] = [ORIGIN_STYLE, CN_STYLE];

/** 样式表换算回默认画布：本机默认模板可能是在竖版视频里存的，拿来当种子前先统一 */
export function onDefaultCanvas(styles: string): string {
  const from = parseSheet(styles).playRes;
  if (!from || (from.x === DEFAULT_CANVAS.x && from.y === DEFAULT_CANVAS.y)) return styles;
  return resampleStyleText(styles, from, DEFAULT_CANVAS).text;
}

/** 没经过编辑器的文档（插件导出）按画面换画布，结果与编辑器打开它时一致；输入不改动 */
export function fitSourceToFrame(source: SubtitleSource, styles: string, frame: Size): { source: SubtitleSource; styles: string } {
  const from = parseSheet(styles).playRes ?? DEFAULT_CANVAS;
  const to = fittedCanvas(from, frame);
  if (!to) return { source, styles };
  const scale = resampleOf(from, to);
  const fit = <T extends SubtitleSegment>(seg: T): T => {
    if (!seg.ass) return seg;
    const ass = { ...seg.ass };
    for (const lang of ["ja", "zh"] as Lang[]) {
      const lane = ass[lang];
      if (lane) ass[lang] = rescaleLane(lane, scale);
    }
    return { ...seg, ass };
  };
  return {
    source: {
      ...source,
      segs: source.segs.map(fit),
      tracks: source.tracks.map(track => ({ ...track, segs: track.segs.map(fit) })),
    },
    styles: resampleStyleText(styles, from, to, CANVAS_BUILTINS).text,
  };
}
