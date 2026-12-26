import { DEFAULT_STYLE_SHEET } from './constants.ts';
import { buildAssFrom, buildSrtFrom, clipAss } from './build.ts';
import { fitSourceToFrame, onDefaultCanvas, type Size } from './canvas.ts';
import { normalizeEffectBindings } from './effects.ts';
import type { BuildAssOptions, SrtLang } from './build.ts';
import { composeSheet } from './styles.ts';
import type { SubtitleSource } from './types.ts';
import type { EditDocument } from '../documents/types.ts';
import { retimeAssFile, writeOpenedAss, type OpenedAss } from './ass/opened.ts';
import { editableAegRows, openAegForNnk } from './aegNnk.ts';

/**
 * 服务端读回的 EditDocument → 拼装管线的输入。编辑器把文档摊进 docStore 再拼，
 * 插件宿主没有 docStore，直接按同样的字段映射喂进去。
 */
export function sourceOfDocument(document: EditDocument): SubtitleSource {
  const hideAegOriginals = document.aeg_document?.show_original === false;
  document = editableAegRows(document);
  const hideJaLane = <T extends { hidden: boolean; style: string | null }>(lane: T): T =>
    hideAegOriginals ? { ...lane, hidden: true } : lane;
  const source: SubtitleSource = {
    segs: document.subtitles ?? [],
    tracks: (document.tracks ?? []).map(track => hideAegOriginals ? { ...track, ja: hideJaLane(track.ja) } : track),
    trackMeta: document.track_meta
      ? (hideAegOriginals ? { ...document.track_meta, ja: hideJaLane(document.track_meta.ja) } : document.track_meta)
      : null,
    effects: normalizeEffectBindings(document.effects),
  };
  return source;
}

/**
 * 该用哪份样式表：文档自带的优先，其次是传进来的本机默认模板（老文档还没有 styles
 * 字段时就走它，与编辑器打开文档时的种子口径一致），最后才是写死的那套。
 */
export const styleSheetText = (docStyles?: string, fallback?: string) =>
  docStyles?.trim() || onDefaultCanvas(fallback?.trim() ?? "") || DEFAULT_STYLE_SHEET;

export interface SubtitleRange { t0: number; t1: number }

/**
 * 文档 → ASS，与编辑器导出的那份逐字相同。
 * fallback 是「本机默认模板」，只在文档还没有自己那份样式表时才用得上。
 * opened：文档从 ASS 文件打开时的那份文件，以它为底写出。
 * frame：视频画面的尺寸，还在默认画布上的文档按它换画布；从 ASS 文件打开的文档不换。
 */
export function documentAss(document: EditDocument, fallback?: string, range?: SubtitleRange,
  options: BuildAssOptions = {}, opened?: OpenedAss | null,
  frame?: Size): string {
  const styles = styleSheetText(document.styles, fallback);
  const source = sourceOfDocument(document);
  if (document.aeg_document) opened = openAegForNnk(document);
  if (opened) {
    const sheet = composeSheet(styles);
    const full = writeOpenedAss(opened, source, styles, sheet, options);
    return range ? retimeAssFile(full, [range]) : full;
  }
  const fitted = frame && !document.ass_import ? fitSourceToFrame(source, styles, frame) : { source, styles };
  const full = buildAssFrom(fitted.source, composeSheet(fitted.styles), options);
  return range ? clipAss(full, range.t0, range.t1) : full;
}

/** 文档 → SRT，与编辑器导出的那份逐字相同 */
export function documentSrt(document: EditDocument, lang: SrtLang, range?: SubtitleRange): string {
  const source = sourceOfDocument(document);
  return range ? buildSrtFrom(source, lang, [range]) : buildSrtFrom(source, lang);
}
