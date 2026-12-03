import { rescaleLane, resampleOf } from '../../subtitles/ass/rescale';
import { resampleStyleText } from '../../subtitles/styleEdit';
import { getPlayRes } from '../ass';
import { docStore } from '../store/docStore';
import { toast } from '../store/uiStore';
import type { Lang } from '../types';
import { getOpenedAss } from './assBase';
import { pushHistory } from './history';
import { writeLaneAss } from './lineEdit';
import { segsUsingStyleCount, setDocStyles, stylesInUse } from './styleEdit';

/**
 * Changes the canvas (PlayRes) and scales everything drawn on it to match: styles, and every
 * line's positions, clips, drawings, sizes and margins. One undo step. Lines placed by on-screen
 * text recognition are stored as fractions of the frame and need nothing.
 */
export function resamplePlayRes(to: { x: number; y: number }): boolean {
  const from = getPlayRes();
  if (!(to.x > 0 && to.y > 0) || (from.x === to.x && from.y === to.y)) return false;
  pushHistory();
  const scaledBorders = getOpenedAss()?.file.info.get("scaledborderandshadow")?.trim().toLowerCase() !== "no";
  const scale = resampleOf(from, to, scaledBorders);
  const d = docStore.get();
  for (const seg of [...d.segs, ...d.tracks.flatMap(track => track.segs)]) {
    if (!seg.ass) continue;
    for (const lang of ["ja", "zh"] as Lang[]) {
      const lane = seg.ass[lang];
      if (lane) writeLaneAss(seg, lang, rescaleLane(lane, scale));
    }
  }
  // The built-in styles a lane falls back to are scaled too (written into the sheet)
  const builtins = ["origin", "cn"].filter(name => stylesInUse(name).length || segsUsingStyleCount(name));
  const { text, normalised } = resampleStyleText(d.styles, from, to, builtins, scaledBorders);
  setDocStyles(text);
  toast(normalised
    ? `画布改成 ${to.x}×${to.y}；样式表的 Format 行不全，已按标准字段重排`
    : `画布改成 ${to.x}×${to.y}，位置和大小已跟着缩放`);
  return true;
}
