import { assStyles } from '../../bridge/assStyles';
import { lanesUsingStyle, segsUsingStyle } from '../../subtitles/build';
import type { StyleBinding } from '../../subtitles/build';
import { onDefaultCanvas } from '../../subtitles/canvas';
import { DEFAULT_EFFECT_TRACK_ID } from '../../subtitles/effects';
import {
  cloneStyleText, patchStyleText, removeStyleText, resampleStyleText, safeStyleName, styleFieldsOf, styleLineSpacingOf, uniqueStyleName,
} from '../../subtitles/styleEdit';
import type { StylePatch } from '../../subtitles/styleEdit';
import {
  asTemplates, lookOf, renameStyleText, SEG_COPY_PREFIX, templateNamesOf, templateOf, templatesAss, templatesText,
} from '../../subtitles/styleTemplates';
import {
  CN_STYLE, isScreenTextStyleName, mergeStyleText, ORIGIN_STYLE, parseSheet, SCREEN_TEXT_STYLE,
  styleLine, TEMPLATE_KEY,
} from '../../subtitles/styles';
import { inRanges } from '../../subtitles/ass/import';
import { getPlayRes, getStyleNames, getStyleSheet, resolveStyle, setStyleSheet } from '../ass';
import { DEFAULT_STYLE_SHEET } from '../constants';
import { BUILTIN_ASS_STYLES } from '../../subtitles/constants';
import { bumpDoc, docStore, laneNames, trackName } from '../store/docStore';
import { markDirty } from '../store/saveStore';
import { toast } from '../store/uiStore';
import { getOpenedAss } from './assBase';
import { docSource } from './assBuild';
import { refreshAll } from './edits';
import { historyGeneration, pushHistory } from './history';
import { isOcrTrack } from './screenTextDoc';
import { refreshFontMetrics, syncSubs } from './subtitles';
import type { Lang, LaneMeta, Seg } from '../types';

/**
 * 样式表的写入口。样式跟着视频走（document.json 的 styles 字段），所以这里只管
 * 「内存生效 + 标脏」，落盘完全交给文档那条保存链路（Ctrl+S / 每 5 分钟自动保存）。
 * 也正因如此，拖动时每帧改样式不需要任何防抖写盘。
 *
 * 渲染读的是 ass.ts 那个模块级单例，不是 docStore，所以两边必须一起更新。
 */
export function setDocStyles(text: string, opt: { dirty?: boolean } = {}) {
  docStore.set({ styles: text });
  setStyleSheet(text);
  bumpDoc();     // 轨道标签/时间轴块的主题色取自样式主色（docStore::laneColor）
  syncSubs();    // 整份 ASS 重解析——只重画当前帧的话画的还是旧 track
  if (opt.dirty !== false) markDirty();
}

/** 面板与预览拖动的唯一写入口：按字段改一个样式 */
export function patchStyle(name: string, patch: StylePatch) {
  const { text, normalised } = patchStyleText(docStore.get().styles, name, patch);
  setDocStyles(text);
  if (normalised) toast("样式表的 Format 行装不下这个字段，已按标准 23 字段重排");
  // 换了字体，逐字特效的排版度量和覆盖层的框宽都得重量一遍
  if ("fontname" in patch) void refreshFontMetrics();
}

// 属性条上连续调整（拖着标签改数值、拖取色器）算一步撤销：
// 同一个对象、间隔不超过这么久的改动并进上一步
const PANEL_COALESCE_MS = 800;
let panelEdit = { key: "", at: 0, gen: -1 };

function rememberPanelEdit(key: string) {
  const now = Date.now();
  const gen = historyGeneration();
  if (panelEdit.key !== key || panelEdit.gen !== gen || now - panelEdit.at > PANEL_COALESCE_MS) pushHistory();
  panelEdit = { key, at: now, gen };
}

/** 样式管理器的写入口：只改模板，已经套用它的轨道和句子样子不变 */
export function patchTemplate(name: string, patch: StylePatch) {
  rememberPanelEdit("template:" + name);
  detachTemplate(name);
  patchStyle(name, patch);
}

/** 样式页的写入口：只改这条轨道的这一行，模板不动 */
export function patchLaneStyle(trackId: string, lang: Lang, patch: StylePatch) {
  rememberPanelEdit(`lane:${trackId}:${lang}`);
  const name = ownStyleOf(trackId, lang);
  if (name) patchStyle(name, patch);
}

/** 某个样式当前的 23 字段原文（面板读值走它，绕开有损的 AssStyle） */
export const styleFields = (name: string) => styleFieldsOf(docStore.get().styles, name);

/** 某个样式当前的行间距（PlayRes 像素，>= 0） */
export const styleLineSpacing = (name: string) => styleLineSpacingOf(docStore.get().styles, name);

/** 哪些 lane 正用着这个样式（直接指着模板的，或者副本的主人） */
export const stylesInUse = (name: string): StyleBinding[] =>
  lanesUsingStyle(docSource(), getStyleSheet(), name);

/** 一条 lane 的展示元数据（就地可变），没有这条轨返回 null */
export function laneMetaOf(trackId: string, lang: Lang): LaneMeta | null {
  const d = docStore.get();
  if (trackId === DEFAULT_EFFECT_TRACK_ID) return d.trackMeta?.[lang] ?? null;
  return d.tracks[trackIndexOf(trackId)]?.[lang] ?? null;
}

/** trackId → 轨道下标，默认轨是 -1（认不出的轨也是 -1，先用 laneMetaOf 判断） */
export const trackIndexOf = (trackId: string): number => trackId === DEFAULT_EFFECT_TRACK_ID ? -1
  : docStore.get().tracks.findIndex((track, index) => (track.id || `track-${index + 1}`) === trackId);

// ── 轨道套用模板 ─────────────────────────────────────────────

const onlyUser = (name: string) => stylesInUse(name).filter(b => b.direct).length < 2;

/** 文字识别每条轨本来就有自己的「文字识别 N」（原文、译文两行共用），直接改它；重新识别时也认这个名字 */
const isOwnScreenText = (trackId: string, name: string) =>
  isOcrTrack(docStore.get().tracks[trackIndexOf(trackId)]) && isScreenTextStyleName(name)
  && stylesInUse(name).every(b => b.trackId === trackId);

const sameLook = (a: string, b: string) => {
  const text = docStore.get().styles;
  const look = lookOf(text, b);
  return Object.entries(lookOf(text, a)).every(([key, value]) => look[key] === value);
};

/** 这条 lane 套的是哪个模板、现在和模板还一不一样（微调过，或者模板后来改了、没了） */
export function laneTemplate(trackId: string, lang: Lang): { template: string; adjusted: boolean } {
  const name = resolveStyle(laneMetaOf(trackId, lang)?.style ?? "", lang);
  const template = templateOf(docStore.get().styles, name)
    ?? (isOwnScreenText(trackId, name) ? SCREEN_TEXT_STYLE : name);
  return { template, adjusted: name !== template && !(getStyleNames().includes(template) && sameLook(name, template)) };
}

/** 单句用的样式在界面上算哪个模板（副本算它照着的那个） */
export const segTemplate = (name: string): string => templateOf(docStore.get().styles, name) ?? name;

/** 照 from 现在的样子写一份副本，返回名字；记着它是从哪个模板来的 */
function copyStyle(from: string, wanted: string): string {
  const text = docStore.get().styles;
  const name = uniqueStyleName(wanted, getStyleNames());
  setDocStyles(patchStyleText(text, name, { ...lookOf(text, from), [TEMPLATE_KEY]: templateOf(text, from) ?? from }).text);
  return name;
}

const copyForLane = (trackId: string, lang: Lang, meta: LaneMeta) => meta.style =
  copyStyle(resolveStyle(meta.style ?? "", lang), `${trackName(trackIndexOf(trackId))} ${laneNames()[lang]}`);

/** 这条 lane 可以放心改的那个样式：还套着模板就先复制一份归它用。不入撤销栈，调用方先压 */
export function ownStyleOf(trackId: string, lang: Lang): string | null {
  const meta = laneMetaOf(trackId, lang);
  if (!meta) return null;
  const current = resolveStyle(meta.style ?? "", lang);
  const own = !!templateOf(docStore.get().styles, current) && onlyUser(current);
  return own || isOwnScreenText(trackId, current) ? meta.style = current : copyForLane(trackId, lang, meta);
}

/** 模板要改或要删之前：用着它的轨道和句子各留一份现在的样子。不入撤销栈，调用方先压 */
function detachTemplate(name: string) {
  for (const { trackId, lang } of stylesInUse(name)) {
    const meta = laneMetaOf(trackId, lang);
    if (!meta || resolveStyle(meta.style ?? "", lang) !== name) continue;
    if (!isOcrTrack(docStore.get().tracks[trackIndexOf(trackId)]) || !isScreenTextStyleName(name)) {
      copyForLane(trackId, lang, meta);
      continue;
    }
    // 文字识别轨的副本沿用「文字识别 N」的叫法，两行一起换
    const copy = copyStyle(name, SCREEN_TEXT_STYLE);
    patchStyle(copy, { [TEMPLATE_KEY]: "" });
    for (const each of ["ja", "zh"] as Lang[]) {
      const lane = laneMetaOf(trackId, each);
      if (lane?.style === name) lane.style = copy;
    }
  }
  if (!segsUsingStyle(docSource(), name)) return;
  const copy = copyStyle(name, name + " 单句");
  const { segs, tracks } = docStore.get();
  for (const seg of [...segs, ...tracks.flatMap(track => track.segs)]) {
    if (seg.style?.ja === name) seg.style = { ...seg.style, ja: copy };
    if (seg.style?.zh === name) seg.style = { ...seg.style, zh: copy };
  }
}

/** 副本没人用了就从样式表里删掉 */
function dropUnusedCopy(name: string | null | undefined) {
  const text = docStore.get().styles;
  if (!name || !templateOf(text, name) || stylesInUse(name).some(b => b.direct) || segsUsingStyle(docSource(), name)) return;
  setDocStyles(removeStyleText(text, name));
}

/** 删轨道后收走它的副本（调用方已压撤销栈、已把轨道摘掉） */
export const dropTrackCopies = (track: { ja: LaneMeta; zh: LaneMeta }) => {
  dropUnusedCopy(track.ja.style);
  dropUnusedCopy(track.zh.style);
};

function bindTemplate(trackId: string, lang: Lang, template: string) {
  const meta = laneMetaOf(trackId, lang);
  if (!meta || meta.style === template) return;
  const before = meta.style;
  meta.style = template;
  dropUnusedCopy(before);
}

/** 给这条 lane 套用模板现在的样子：之前的微调丢掉，一个撤销步 */
export function applyTemplate(trackId: string, lang: Lang, template: string) {
  const meta = laneMetaOf(trackId, lang);
  if (!meta || meta.style === template) return;
  pushHistory();
  bindTemplate(trackId, lang, template);
  refreshAll(); markDirty();
  void refreshFontMetrics();
}

/** 说话人多半靠颜色区分，套外观时可以各留各的 */
const COLOUR_KEYS = ["primarycolour", "secondarycolour", "outlinecolour", "backcolour"];

/** 把这条 lane 现在的样子套给别的轨道的同一行，一个撤销步 */
export function applyLookTo(trackId: string, lang: Lang, others: readonly string[], keepColours: boolean) {
  const source = resolveStyle(laneMetaOf(trackId, lang)?.style ?? "", lang);
  const { template, adjusted } = laneTemplate(trackId, lang);
  if (!others.length) return;
  const look = lookOf(docStore.get().styles, source);
  if (keepColours) for (const key of COLOUR_KEYS) delete look[key];
  pushHistory();
  for (const other of others) {
    if (!adjusted && !keepColours) { bindTemplate(other, lang, template); continue; }
    const before = lookOf(docStore.get().styles, resolveStyle(laneMetaOf(other, lang)?.style ?? "", lang));
    if (keepColours && Object.keys(look).every(key => before[key] === look[key])) continue;   // 本来就一样
    const name = ownStyleOf(other, lang);
    if (!name) continue;
    const patch = { ...look };
    if (!keepColours && templateOf(docStore.get().styles, name)) patch[TEMPLATE_KEY] = template;
    patchStyle(name, patch);
  }
  refreshAll(); markDirty();
  void refreshFontMetrics();
}

// ── 模板管理 ─────────────────────────────────────────────────

/** 能选的模板，默认译文 / 默认原文排在最前 */
export const templateNames = (): string[] => {
  const names = templateNamesOf(docStore.get().styles, getStyleNames());
  return [CN_STYLE, ORIGIN_STYLE, ...names.filter(name => name !== CN_STYLE && name !== ORIGIN_STYLE)];
};

/** 模板在界面上叫什么：内置的两个不露 ASS 名字 */
export const templateLabel = (name: string): string =>
  name === CN_STYLE ? `默认${laneNames().zh}` : name === ORIGIN_STYLE ? `默认${laneNames().ja}` : name;

/** 照着的模板已经删掉了，只剩字幕自己的样子 */
export const CUSTOM_LOOK = "自定义";

/** 轨道或单句套的模板怎么显示 */
export const usedTemplateLabel = (name: string): string =>
  templateNames().includes(name) ? templateLabel(name) : CUSTOM_LOOK;

/** 程序按名字认的模板：不能改名，也不能删 */
export const isBuiltinTemplate = (name: string) =>
  name === CN_STYLE || name === ORIGIN_STYLE || name === SCREEN_TEXT_STYLE;

/** 自带的那些模板出厂时的样子，按现在的画布尺寸换算 */
function factorySheet(): string {
  const text = [DEFAULT_STYLE_SHEET.trimEnd(), BUILTIN_ASS_STYLES, ""].join("\n");
  return resampleStyleText(text, { x: 1920, y: 1080 }, getPlayRes()).text;
}

/** 改过或删掉了的自带模板 */
export function changedDefaults(): string[] {
  const factory = factorySheet(), { styles } = docStore.get(), names = getStyleNames();
  return parseSheet(factory).order.filter(name => {
    const now = lookOf(styles, name);
    return !names.includes(name) || Object.entries(lookOf(factory, name)).some(([key, value]) => now[key] !== value);
  });
}

/** 把这些自带模板恢复成出厂的样子（删掉的加回来），已经套用的字幕不变，一个撤销步 */
export function restoreDefaults(names: readonly string[]) {
  if (!names.length) return;
  const factory = factorySheet();
  pushHistory();
  for (const name of names) {
    // 名字被轨道副本占了就让出来，副本换个名字
    if (templateOf(docStore.get().styles, name)) renameEverywhere(name, uniqueStyleName(name + " 轨道", getStyleNames()));
    detachTemplate(name);
    patchStyle(name, lookOf(factory, name));
  }
  void refreshFontMetrics();
}

/** 句内 \r 标签，或打开的 ASS 里只存不编辑的行提到了它：改名、删除都会弄坏 */
export function templateLocked(name: string): boolean {
  const { segs, tracks } = docStore.get();
  const resets = (seg: Seg) => [seg.ass?.ja, seg.ass?.zh].some(lane => lane?.inline?.some(op =>
    op.tags.some(tag => tag.k === "tag" && tag.n === "r" && String(tag.v ?? "").trim() === name)));
  const opened = getOpenedAss();
  return segs.some(resets) || tracks.some(track => track.segs.some(resets))
    || !!opened?.file.events.some((event, index) => inRanges(opened.ref.passthrough, index)
      && ((event.fields.style ?? "").trim() === name || (event.fields.text ?? "").includes("\\r" + name)));
}

/** 这个名字能不能给模板用；能用返回 null，否则是原因 */
export function templateNameError(wanted: string): string | null {
  const name = safeStyleName(wanted);
  if (!name) return "名字不能为空";
  if (getStyleNames().includes(name)) return `已经有叫「${name}」的样式了`;
  if (!templateNamesOf("", [name]).length) return "这个名字留给程序用，换一个吧";
  return null;
}

/** 照着 from 新建一个模板，重名就加个序号；返回它的名字 */
export function createTemplate(from: string, wanted: string): string {
  const name = templateNameError(wanted) ? uniqueStyleName(wanted, getStyleNames()) : safeStyleName(wanted);
  pushHistory();
  setDocStyles(cloneStyleText(docStore.get().styles, from, name).text);
  return name;
}

/** 模板改名，用着它的轨道和句子一起改。返回出错原因，null 是改好了 */
export function renameTemplate(from: string, wanted: string): string | null {
  const to = safeStyleName(wanted);
  if (to === from) return null;
  const error = templateNameError(to);
  if (error) return error;
  pushHistory();
  renameEverywhere(from, to);
  return null;
}

/** 样式改名，用着它的轨道和句子一起改。不入撤销栈 */
function renameEverywhere(from: string, to: string) {
  const { segs, tracks, trackMeta, styles } = docStore.get();
  for (const lane of [trackMeta?.ja, trackMeta?.zh, ...tracks.flatMap(track => [track.ja, track.zh])]) {
    if (lane?.style === from) lane.style = to;
  }
  for (const seg of [...segs, ...tracks.flatMap(track => track.segs)]) {
    if (seg.style?.ja === from) seg.style = { ...seg.style, ja: to };
    if (seg.style?.zh === from) seg.style = { ...seg.style, zh: to };
  }
  setDocStyles(renameStyleText(styles, from, to));
}

/** 删掉一个模板，用着它的轨道和句子样子不变 */
export function removeTemplate(name: string) {
  pushHistory();
  detachTemplate(name);
  setDocStyles(removeStyleText(docStore.get().styles, name));
  void refreshFontMetrics();
}

/** 把这条 lane 现在的样子存成新模板，并改为套用它 */
export function saveLaneAsTemplate(trackId: string, lang: Lang, wanted: string): string | null {
  const meta = laneMetaOf(trackId, lang);
  if (!meta) return null;
  const name = createTemplate(resolveStyle(meta.style ?? "", lang), wanted);
  bindTemplate(trackId, lang, name);
  refreshAll();
  return name;
}

/** 从 ASS 文本导入模板：同名覆盖，已经套用的轨道和句子不受影响，字号边距按画布尺寸换算 */
export function importTemplates(incoming: string): { added: string[]; updated: string[] } {
  const { styles } = docStore.get();
  let text = asTemplates(incoming);
  const builtin = parseSheet(BUILTIN_ASS_STYLES).fields;
  for (const name of parseSheet(text).order) {
    if (templateOf(styles, name)) {
      // 和轨道副本撞名的改个名再进来，别把轨道的微调盖掉
      text = renameStyleText(text, name, uniqueStyleName(name, [...getStyleNames(), ...parseSheet(text).order]));
    } else if (builtin[name] && styleLine(name, builtin[name]) === styleLine(name, parseSheet(text).fields[name])) {
      text = removeStyleText(text, name);   // 和出厂的一样，不算改过
    }
  }
  const from = parseSheet(text).playRes, to = getPlayRes();
  if (from && (from.x !== to.x || from.y !== to.y)) text = resampleStyleText(text, from, to).text;
  const incomingNames = parseSheet(text).order;
  if (!incomingNames.length) return { added: [], updated: [] };
  pushHistory();
  // 内置的两个不一定写在样式表里，照样可能被覆盖
  for (const name of incomingNames) if (getStyleNames().includes(name)) detachTemplate(name);
  const { text: merged, added, updated } = mergeStyleText(docStore.get().styles, text);
  setDocStyles(merged);
  void refreshFontMetrics();
  return { added, updated };
}

/** 样式管理器里的模板写成一份 ASS */
export const exportTemplates = (): string => templatesAss(docStore.get().styles, templateNames(), getPlayRes());

// 以前「跟随轨道」开关关掉时给单句复制出来的样式，名字都带这个前缀（专属样式_你好世界…）。
// 这个功能已经去掉（单句改样子用「仅这句」写 ASS 标签）；老文档里还有的，句子改回轨道样式、
// 这份样式又没人用了，就顺手从样式表里删掉。用户自己建的样式不会带这个前缀，不会被误删。
const isSegCopy = (name: string) => name.startsWith(SEG_COPY_PREFIX);

/**
 * 这一句的 Style 字段：用哪个样式（null 跟随轨道），一个撤销步。改回轨道样式时，
 * 老文档留下的单句副本（见上）没人用了就一起删掉。
 */
export function setSegStyle(seg: Seg, lang: Lang, name: string | null) {
  const own = seg.style?.[lang];
  if ((own ?? null) === name) return;
  pushHistory();
  if (name) {
    seg.style = { ...seg.style, [lang]: name };
  } else if (own) {
    delete seg.style![lang];
    if (!seg.style!.ja && !seg.style!.zh) delete seg.style;
  }
  if (own && isSegCopy(own) && !stylesInUse(own).some(b => b.direct) && !segsUsingStyle(docSource(), own)) {
    setDocStyles(removeStyleText(docStore.get().styles, own));
  } else {
    dropUnusedCopy(own);
    markDirty();
  }
  refreshAll();
}

/** 有多少个字幕块单独绑了这个样式（给「改动会一起生效」的提示用） */
export const segsUsingStyleCount = (name: string): number => segsUsingStyle(docSource(), name);

// ── 本机默认模板 ─────────────────────────────────────────────
// 样式表本身跟着视频走，但「新视频从哪套开头」仍然是一个本机偏好：
// 存在 <数据目录>/styles.ass，只在新建/首次打开文档时当种子，不参与渲染。

/** 新文档的种子：本机默认模板，没有就用写死的那套 */
export async function machineDefaultStyles(): Promise<string> {
  const stored = await assStyles.get().catch(() => "");
  return stored?.trim() ? onDefaultCanvas(stored) : DEFAULT_STYLE_SHEET;
}

/** 把当前视频这套存成本机默认，之后新视频都从它开头；轨道自己的微调不带过去 */
export async function saveAsMachineDefault(): Promise<void> {
  await assStyles.save(templatesText(docStore.get().styles));
}
