import {
  formatStyleExtLine, isScreenTextStyleName, parseSheet, parseStyleExtLine, SCREEN_TEXT_STYLE, styleLine, TEMPLATE_KEY,
} from './styles.ts';
import {
  patchStyleText, removeStyleText, safeStyleName, styleFieldsOf, styleLineSpacingOf,
} from './styleEdit.ts';
import type { StylePatch } from './styleEdit.ts';
import { ASS_EVENTS_HEAD, ASS_FMT_DEFAULT, ASS_STYLE_FORMAT } from './constants.ts';

// 用户只认「样式模板」：轨道套用一个模板，在轨道上微调时才给它单独复制一份。
// 那份副本照样是一条 Style，靠扩展注释里的 template=模板名 认出来，不进模板列表。

/** 老版本给单句复制出来的样式都带这个前缀，同样不算模板 */
export const SEG_COPY_PREFIX = "专属样式_";

/** 轨道副本照着哪个模板来的；是模板本身就返回 null */
export const templateOf = (sheetText: string, name: string): string | null =>
  parseSheet(sheetText).ext[name]?.[TEMPLATE_KEY] || null;

/** names 里能当模板选的那些 */
export function templateNamesOf(sheetText: string, names: readonly string[]): string[] {
  const { ext } = parseSheet(sheetText);
  return names.filter(name => !ext[name]?.[TEMPLATE_KEY] && !name.startsWith(SEG_COPY_PREFIX)
    && (name === SCREEN_TEXT_STYLE || !isScreenTextStyleName(name)));
}

const trackCopiesOf = (sheetText: string): string[] => {
  const sheet = parseSheet(sheetText);
  return sheet.order.filter(name => sheet.ext[name]?.[TEMPLATE_KEY]);
};

/** 一个样式的全部外观，当成 patch 写到别的样式上（行间距为 0 也要写，盖掉对方的） */
export function lookOf(sheetText: string, name: string): StylePatch {
  const fields = styleFieldsOf(sheetText, name);
  const patch: StylePatch = { linespacing: styleLineSpacingOf(sheetText, name) };
  for (const key of ASS_FMT_DEFAULT) if (key !== "name") patch[key] = fields[key];
  return patch;
}

/** 去掉轨道副本，只留模板：导出和「新视频默认」用 */
export const templatesText = (sheetText: string): string =>
  trackCopiesOf(sheetText).reduce(removeStyleText, sheetText);

/** 外来样式表里的轨道副本标记去掉：导入进来的一律是模板 */
export const asTemplates = (sheetText: string): string =>
  trackCopiesOf(sheetText).reduce((text, name) => patchStyleText(text, name, { [TEMPLATE_KEY]: "" }).text, sheetText);

/** 这些样式写成一份能在 Aegisub 里打开、也能再导入回来的 ASS */
export function templatesAss(sheetText: string, names: readonly string[], playRes: { x: number; y: number }): string {
  const { ext } = parseSheet(sheetText);
  const extLines = names.map(name => formatStyleExtLine(name, ext[name])).filter(line => line !== null);
  return [
    "[Script Info]", "ScriptType: v4.00+", `PlayResX: ${playRes.x}`, `PlayResY: ${playRes.y}`,
    "WrapStyle: 2", "ScaledBorderAndShadow: yes", "",
    "[V4+ Styles]", ASS_STYLE_FORMAT, ...names.map(name => styleLine(name, styleFieldsOf(sheetText, name))), ...extLines,
  ].join("\n") + "\n" + ASS_EVENTS_HEAD;
}

/** 给样式改名：Style 行、扩展注释、副本记着的模板名一起改，其余字节不动 */
export function renameStyleText(sheetText: string, from: string, rawTo: string): string {
  const to = safeStyleName(rawTo);
  if (!to || to === from) return sheetText;
  let inEvents = false;
  const copies = trackCopiesOf(sheetText).filter(name => templateOf(sheetText, name) === from);
  const renamed = (sheetText || "").split("\n").map(line => {
    inEvents ||= /^\s*\[events\]/i.test(line);
    if (inEvents) return line;
    const isStyle = /^(\s*style\s*:\s*)([^,]*)(,[\s\S]*)$/i.exec(line);
    if (isStyle) return isStyle[2].trim() === from ? isStyle[1] + to + isStyle[3] : line;
    if (parseStyleExtLine(line)?.name !== from) return line;
    const comma = line.indexOf(",");
    return line.slice(0, line.indexOf(":") + 1) + " " + to + line.slice(comma);
  }).join("\n");
  return copies.reduce((text, name) =>
    patchStyleText(text, name, { [TEMPLATE_KEY]: to }).text, renamed);
}
