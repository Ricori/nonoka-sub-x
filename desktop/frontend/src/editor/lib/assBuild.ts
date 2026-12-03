import { fontsMissing, getStyleMap, getStyleSheet } from '../ass';
import { docStore } from '../store/docStore';
import { videoStore } from '../store/videoStore';
import {
  buildAssFrom, buildPlatesAss, maskedSegments, outputLinesOf, piecesAss, unknownStylesOf, usedStylesOf,
} from '../../subtitles/build';
import type { BuildAssOptions } from '../../subtitles/build';
import type { Piece } from '../../subtitles/pieces.ts';
import type { OutputLine } from '../../subtitles/build';
import type { SubtitleSegment, SubtitleSource } from '../../subtitles/types';
import { retimeAssFile, writeOpenedAss } from '../../subtitles/ass/opened.ts';
import { getOpenedAss } from './assBase';
import { fontsInEventText, fontsInOps } from '../../subtitles/ass/fonts.ts';
import { inRanges } from '../../subtitles/ass/import.ts';

/**
 * 编辑器这一侧的入口：把 docStore 里那份就地可变的文档喂给 src/subtitles 的拼装管线，
 * 拼出交给 libass 的 ASS；普通字幕和特效模板都在 src/subtitles 的公共管线里生成，
 * 于是预览、导出和插件宿主拿到的字幕只差「谁来渲染」。
 */
export const docSource = (): SubtitleSource => {
  const { segs, tracks, trackMeta, effects } = docStore.get();
  return { segs, tracks, trackMeta, effects };
};

export const outputLines = (): OutputLine[] => outputLinesOf(docSource(), getStyleSheet());

/**
 * 有绑定、但这个视频的样式表里查不到的样式名。这些线会回退到 origin/cn 照常出图
 * （见 outputLines），换了副样子却一声不响，所以打开文档时得拿它提一句。
 */
export const unknownStyles = (): string[] => unknownStylesOf(docSource(), getStyleSheet());

/**
 * options.plates: "draw" (default), "omit" (burn export erases the text instead) or "unerased".
 * 从 ASS 文件打开的文档以那份文件为底写出：没改过的行原样保留。
 */
export const buildAss = (options: BuildAssOptions = {}): string => {
  const opened = getOpenedAss();
  return opened
    ? writeOpenedAss(opened, docSource(), docStore.get().styles, getStyleSheet(), options)
    : buildAssFrom(docSource(), getStyleSheet(), options);
};

/** 画面里的原字已经被 LaMa 抹掉了：底板没有要盖的东西 */
export const videoErased = (): boolean => !!videoStore.get().erasedFrom;

/** 抹过字的视频只给抹完之后才识别出来的字画底板（那些原字还在画面上） */
export const platesForVideo = (): BuildAssOptions => (videoErased() ? { plates: 'unerased' } : {});

/** 预览画布用的 ASS：试跑结果直接写进文档，所以就是文档本身 */
export const buildPreviewAss = (): string => buildAss({ ...platesForVideo(), render: true });

/** Plates for every cover box (fill or not): the text-removal mask for burn export */
export const buildPlates = (): string => buildPlatesAss(docSource(), getStyleSheet());

/** The segments buildPlates masks, i.e. what an erase run with it removes */
export const maskedSegs = (): SubtitleSegment[] => maskedSegments(docSource(), getStyleSheet());

/** 抹字视频上还没抹掉的原字（抹完之后才识别出来的）有几处 */
export const unerasedCount = (): number => maskedSegs().filter(seg => seg.cover?.erased === false).length;

/** 成片 ASS：在整片那份外面包一层，按视频轨片段映射到成片时间 */
export const buildPiecesAss = (pieces: readonly Piece[], options: BuildAssOptions = {}): string =>
  (getOpenedAss() ? retimeAssFile : piecesAss)(buildAss(options), pieces);

/** buildPlates mapped to the edited cut's timeline */
export const buildPiecesPlates = (pieces: readonly Piece[]): string => piecesAss(buildPlates(), pieces);

/**
 * 会真的出现在画面上的字体：样式（轨道的 + 句子单独绑的）引用的，句子里行内标签
 * 要的（\fn、\r样式名），以及打开的 ASS 文件里只存不编辑的那些行用到的。
 */
export function usedFonts(): Set<string> {
  const styleMap = getStyleMap();
  const fonts = new Set<string>();
  const addStyle = (name: string) => {
    const st = styleMap[name];
    if (st && st.font) fonts.add(String(st.font).trim());
  };
  const source = docSource();
  for (const name of usedStylesOf(source, getStyleSheet())) addStyle(name);
  const scan = (segs: readonly SubtitleSegment[]) => {
    for (const seg of segs) {
      if (!seg.ass) continue;
      fontsInOps(seg.ass.ja?.inline, styleMap, fonts);
      fontsInOps(seg.ass.zh?.inline, styleMap, fonts);
    }
  };
  scan(source.segs);
  for (const track of source.tracks) scan(track.segs);
  const opened = getOpenedAss();
  if (opened) {
    opened.file.events.forEach((event, index) => {
      if (!inRanges(opened.ref.passthrough, index) || event.type.toLowerCase() !== 'dialogue') return;
      addStyle((event.fields.style ?? '').trim());
      fontsInEventText(event.fields.text ?? '', styleMap, fonts);
    });
  }
  return fonts;
}

/** 当前会真的出现在画面上的那些样式所引用的字体里，系统找不到的那部分 */
export const missingFonts = (): Promise<string[]> => fontsMissing([...usedFonts()]);
