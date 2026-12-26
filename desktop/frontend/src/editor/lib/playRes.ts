import { rescaleLane, resampleOf } from '../../subtitles/ass/rescale';
import { CANVAS_BUILTINS, fittedCanvas, type Size } from '../../subtitles/canvas';
import { resampleStyleText } from '../../subtitles/styleEdit';
import { getPlayRes } from '../ass';
import { getLoadedDocument } from '../session';
import { docStore } from '../store/docStore';
import { toast } from '../store/uiStore';
import type { Lang } from '../types';
import { getOpenedAss } from './assBase';
import { pushHistory } from './history';
import { writeLaneAss } from './lineEdit';
import { video } from './media';
import { segsUsingStyleCount, setDocStyles, stylesInUse } from './styleEdit';

/**
 * Changes the canvas (PlayRes) and scales everything drawn on it to match: styles, and every
 * line's positions, clips, drawings, sizes and margins. One undo step. Lines placed by on-screen
 * text recognition are stored as fractions of the frame and need nothing.
 */
export function resamplePlayRes(to: Size): boolean {
  const from = getPlayRes();
  if (!(to.x > 0 && to.y > 0) || (from.x === to.x && from.y === to.y)) return false;
  pushHistory();
  // The built-in styles a lane falls back to are scaled too (written into the sheet)
  const builtins = ["origin", "cn"].filter(name => stylesInUse(name).length || segsUsingStyleCount(name));
  const normalised = rescaleDocument(from, to, builtins);
  toast(normalised
    ? `画布改成 ${to.x}×${to.y}；样式表的 Format 行不全，已按标准字段重排`
    : `画布改成 ${to.x}×${to.y}，位置和大小已跟着缩放`);
  return true;
}

/**
 * Gives a document still on the default canvas one shaped like its video, so that lines wrap at
 * the edge of the picture. Runs whenever the document or the video is (re)loaded, whichever comes
 * last. No undo step and not marked unsaved: opening a video is not an edit, and the canvas is
 * worked out the same way next time. A document opened from an ASS file keeps the file's canvas.
 */
export function fitCanvasToVideo(): void {
  const doc = getLoadedDocument(), media = video();
  if (!doc || doc.ass_import || doc.aeg_document || !media) return;
  const from = getPlayRes();
  const to = fittedCanvas(from, { x: media.videoWidth, y: media.videoHeight });
  if (to) rescaleDocument(from, to, CANVAS_BUILTINS, { dirty: false });
}

/** Scales every line and style from one canvas to another; whether the sheet had to be rewritten */
function rescaleDocument(from: Size, to: Size, builtins: readonly string[], opt: { dirty?: boolean } = {}): boolean {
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
  const { text, normalised } = resampleStyleText(d.styles, from, to, builtins, scaledBorders);
  setDocStyles(text, opt);
  return normalised;
}
