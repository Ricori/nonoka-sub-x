import { BUNDLED_FONTS } from './constants.ts';
import { parseAssColor } from '../subtitles/color.ts';
import {
  assHeadOf, composeSheet, resolveStyleIn,
} from '../subtitles/styles.ts';
import type { StyleSheet } from '../subtitles/styles.ts';
import { sharedAssStylesText } from '../subtitles/sharedDocument.ts';
import type { SharedSubtitleDocument } from '../subtitles/sharedDocument.ts';
import type { Lang } from './types';

// Machine defaults and the current video's NNK sheet are parsed separately;
// a shared ASS document has its own authoritative Style rows.

export { mergeStyleText, parseSheet } from '../subtitles/styles.ts';

const composeNnkSheet = (styles: string) => composeSheet(styles);

let sheet: StyleSheet = composeNnkSheet("");
let sharedSheet: StyleSheet | null = null;
let documentSheet: StyleSheet | null = null;
let sharedStyleNames: string[] | null = null;

const activeSheet = () => sharedSheet ?? documentSheet ?? sheet;

export const getStyleMap = () => activeSheet().styleMap;
// A shared ASS document may use origin/cn as rendering fallbacks, but those
// synthetic rows must never be offered as real document Style bindings.
export const getStyleNames = () => sharedStyleNames ?? activeSheet().styleNames;
export const getPlayRes = () => activeSheet().playRes;
/** 当前样式表本体：导出/预览的拼装函数要整份喂进去 */
export const getStyleSheet = () => activeSheet();

/**
 * 装入本机样式表：写死的 origin/cn 打底，本机样式表接在后面；同名以本机那份为准，
 * 于是 origin/cn 永远存在（resolveStyle 的回退目标），但用户想重定义也拦得住。
 */
export function setStyleSheet(userText: string) {
  sheet = composeNnkSheet(userText);
}

/** Install the current NNK video's Style sheet without changing the machine default. */
export function setDocumentStyleSheet(userText: string | null) {
  documentSheet = userText === null ? null : composeNnkSheet(userText);
}

/** A shared ASS document owns the Style definitions used by both editor modes. */
export function setSharedStyleDocument(document: SharedSubtitleDocument | null) {
  sharedSheet = document ? composeNnkSheet(sharedAssStylesText(document)) : null;
  sharedStyleNames = document
    ? [...new Set(document.styles.map(style => style.fields.name).filter(Boolean))]
    : null;
}

/** NNK missing Style bindings fall back to its fixed origin/cn styles. */
export const resolveStyle = (name: string, lang: Lang): string => resolveStyleIn(activeSheet(), name, lang);

/** 预览与导出共用的 ASS 头：[Script Info] + 合并后的 [V4+ Styles] */
export const assHead = () => assHeadOf(activeSheet());

/** 样式的主色，统一成 rgb() 形式（调用方要拆出 "r,g,b" 拼透明度） */
export function styleRgb(name: string | null, fallback: string): string {
  const st = name ? sheet.styleMap[name] : null;
  if (st) { const c = parseAssColor(st.c1); return `rgb(${c.r},${c.g},${c.b})`; }
  return fallback;
}

// ── 缺字检测 ──────────────────────────────────────────────
// 随包字体之外，样式表里引用的字体得靠系统装了同名的。
// document.fonts.check() 对本地字体不可靠，用经典的 canvas 宽度比对法：
// 「目标, 基线」和单独「基线」量同一串字，宽度不同就说明目标字体真被用上了。
// 基线要多备几个：目标字体本身可能就是某个默认回退（zh-CN 的 Win11 上 sans-serif 就是 Noto Sans SC）。
const PROBE = "汉字AWMil測試0123";
const BASELINES = ["monospace", "serif", "sans-serif"];
const cssFam = (n: string) => `"${n.replace(/["\\]/g, "\\$&")}"`;

/**
 * 批量查缺字。必须是异步的：@font-face 声明的字体是懒加载的，
 * 没先 load 一遍就量宽，量到的是回退字体，会把装着的字体误报成缺失。
 */
export async function fontsMissing(names: string[]): Promise<string[]> {
  const list = names.filter(n => n && !BUNDLED_FONTS.some(f => f.toLowerCase() === n.toLowerCase()));
  if (!list.length) return [];
  await Promise.all(list.map(n => document.fonts.load(`40px ${cssFam(n)}`, PROBE).catch(() => {})));
  await document.fonts.ready;
  const cv = document.createElement("canvas").getContext("2d");
  if (!cv) return [];
  const width = (f: string) => { cv.font = `40px ${f}`; return cv.measureText(PROBE).width; };
  const base = BASELINES.map(width);
  return list.filter(n => BASELINES.every((b, i) => width(`${cssFam(n)}, ${b}`) === base[i]));
}
