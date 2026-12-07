import { ASS_FMT_DEFAULT, ASS_STYLE_FORMAT, BUILTIN_ASS_STYLES } from './constants.ts';
import {
  FIELD_FALLBACK, formatStyleExtLine, parseSheet, parseStyleExtLine, styleLine, TEMPLATE_KEY,
} from './styles.ts';
import type { StyleExt, StyleFields } from './styles.ts';

// 按字段改样式表。图形化面板和预览里的拖动都走这里，所以口径有两条硬要求：
//
// 1. **无损**：AssStyle 是 23 字段的有损投影（丢了 SecondaryColour / Underline /
//    StrikeOut / Angle / BorderStyle / Encoding），改一个字号不能把那六项抹掉。
//    所以读写一律走 StyleFields 原文，不经过 AssStyle。
// 2. **外科手术**：只重写目标那一行，别的字节一个不动。拖一下字幕就把用户手写的
//    注释、[Aegisub Project Garbage]、字段顺序全洗一遍太粗暴——整份重排留给导入
//    样式（mergeStyleText）。只有当文件自己的 Format 行装不下要改的字段时才退回重排。

/** 小写 ASS 字段名 → 新值。数字会被 String() 一下再写回 */
export type StylePatch = Record<string, string | number>;

const isEvents = (line: string) => /^\s*\[events\]/i.test(line);
const isFormat = (line: string) => /^\s*format\s*:/i.test(line);
const isStyle = (line: string) => /^\s*style\s*:/i.test(line);
const isStylesHead = (line: string) => /^\s*\[v4\+?\s*styles\]/i.test(line);

/** Style 行拆成字段数组；第一列是 Name */
const styleParts = (line: string) => line.replace(/^\s*style\s*:/i, "").split(",").map(s => s.trim());

/** 样式名不能含逗号（Style 行按逗号分列）和换行（会截断整行） */
export const safeStyleName = (name: string) => (name || "").replace(/[,\r\n]/g, " ").trim();

/** 把 patch 归一成字符串；顺带挡住会毁掉 Style 行的逗号与换行 */
function applyPatch(fields: StyleFields, patch: StylePatch): StyleFields {
  const out = { ...fields };
  for (const [key, value] of Object.entries(patch)) {
    out[key.toLowerCase()] = String(value).replace(/[,\r\n]/g, " ").trim();
  }
  return out;
}

/** [Events] 之前的行数——样式段只在它前面，之后的内容一律不碰 */
const eventsAt = (lines: string[]) => {
  const i = lines.findIndex(isEvents);
  return i < 0 ? lines.length : i;
};

/** 该位置生效的 Format 字段序；文件没写就用标准 23 字段 */
function formatKeysBefore(lines: string[], limit: number): string[] {
  for (let i = limit - 1; i >= 0; i--) {
    if (isFormat(lines[i])) return lines[i].replace(/^\s*format\s*:/i, "").toLowerCase().split(",").map(s => s.trim());
  }
  return ASS_FMT_DEFAULT;
}

/** 第一条同名 Style 行的下标（对齐 parseSheet 的 first-wins），没有返回 -1 */
function findStyleLine(lines: string[], limit: number, name: string): number {
  for (let i = 0; i < limit; i++) {
    if (isStyle(lines[i]) && styleParts(lines[i])[0] === name) return i;
  }
  return -1;
}

/** 写死的 origin/cn 的字段原文（样式表里没有这个名字时拿来当底子） */
let builtinFields: Record<string, StyleFields> | null = null;
const builtinOf = (name: string): StyleFields | undefined => {
  if (!builtinFields) builtinFields = parseSheet(BUILTIN_ASS_STYLES).fields;
  return builtinFields[name];
};

/**
 * 某个样式当前的 23 字段原文：样式表里那份优先 → 写死的 origin/cn → Aegisub 新建样式的默认值。
 * 面板读值、复制样式都走它（而不是有损的 AssStyle）。
 */
export function styleFieldsOf(sheetText: string, name: string): StyleFields {
  const own = parseSheet(sheetText).fields[name];
  const base = own ?? builtinOf(name) ?? {};
  const out: StyleFields = {};
  for (const key of ASS_FMT_DEFAULT) out[key] = base[key] ?? FIELD_FALLBACK[key];
  out.name = name;
  return out;
}

/** 不在标准 ASS 23 字段里的扩展属性键名（存为 `; NonokaStyleExt:` 注释） */
const EXT_KEYS = new Set(["linespacing", TEMPLATE_KEY]);

/** 读取某样式的行间距（PlayRes 像素，>= 0，默认 0） */
export function styleLineSpacingOf(sheetText: string, name: string): number {
  const value = Number(parseSheet(sheetText).ext[name]?.linespacing);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** 规范化兜底：整份按标准 Format 重排（会丢普通注释，但保留 NonokaStyleExt 扩展注释） */
function normalised(sheetText: string, name: string, patch: StylePatch): string {
  const sheet = parseSheet(sheetText);
  const order = sheet.fields[name] ? sheet.order : [...sheet.order, name];
  const info = sheet.playRes
    ? `[Script Info]\nPlayResX: ${sheet.playRes.x}\nPlayResY: ${sheet.playRes.y}\n\n`
    : "";
  const lines = order.map(n => styleLine(n, n === name
    ? applyPatch(styleFieldsOf(sheetText, name), patch)
    : sheet.fields[n]));
  const extLines = Object.entries(sheet.ext)
    .map(([styleName, ext]) => formatStyleExtLine(styleName, ext))
    .filter((line): line is string => !!line);
  return info + ["[V4+ Styles]", ASS_STYLE_FORMAT, ...lines, ...extLines, ""].join("\n");
}

/** 原地更新/插入/删除某样式的 `; NonokaStyleExt:` 注释行，不碰其余字节 */
function patchStyleExt(sheetText: string, name: string, extPatch: StylePatch): string {
  const lines = (sheetText || "").split("\n");
  const limit = eventsAt(lines);
  const cur: StyleExt = { ...parseSheet(sheetText).ext[name] };
  for (const [rawKey, rawVal] of Object.entries(extPatch)) {
    const key = rawKey.toLowerCase();
    if (key === "linespacing") {
      const n = Math.max(0, Math.round(Number(rawVal) || 0));
      if (n > 0) cur.linespacing = String(n);
      else delete cur.linespacing;
    } else {
      const value = safeStyleName(String(rawVal));
      if (value) cur[key] = value;
      else delete cur[key];
    }
  }
  const formatted = formatStyleExtLine(name, cur);

  const matches: number[] = [];
  for (let i = 0; i < limit; i++) {
    const parsed = parseStyleExtLine(lines[i]);
    if (parsed?.name === name) matches.push(i);
  }
  if (!formatted) {
    if (!matches.length) return sheetText;
    const drop = new Set(matches);
    return lines.filter((_, i) => !drop.has(i)).join("\n");
  }
  if (matches.length) {
    lines[matches[0]] = formatted;
    const drop = new Set(matches.slice(1));
    return (drop.size ? lines.filter((_, i) => !drop.has(i)) : lines).join("\n");
  }

  let insertAt = -1;
  for (let i = limit - 1; i >= 0; i--) {
    if (isStyle(lines[i]) || parseStyleExtLine(lines[i])) { insertAt = i + 1; break; }
  }
  if (insertAt < 0) {
    for (let i = limit - 1; i >= 0; i--) {
      if (isFormat(lines[i]) || isStylesHead(lines[i])) { insertAt = i + 1; break; }
    }
  }
  if (insertAt < 0) {
    const head = ["[V4+ Styles]", ASS_STYLE_FORMAT, formatted];
    const pad = limit > 0 && lines[limit - 1].trim() ? [""] : [];
    lines.splice(limit, 0, ...pad, ...head);
  } else {
    lines.splice(insertAt, 0, formatted);
  }
  return lines.join("\n");
}

/**
 * 把 patch 写回样式表原文。命中就原地改那一行，其余字节不动；样式表里没有这个名字
 * 就现造一条（底子取写死的 origin/cn 或 Aegisub 默认值）插在 [Events] 之前。
 *
 * 扩展属性（例如 linespacing）单独写进 `; NonokaStyleExt:` 注释行，不污染标准 23 列，
 * 也不会因为 Format 列不全触发整份重排。
 *
 * 文件自己的 Format 行装不下要改的标准字段时只能整份重排，此时 normalised 为 true，
 * 调用方应当告诉用户「样式表已按标准 Format 规范化」——那一步会丢普通注释。
 */
export function patchStyleText(sheetText: string, rawName: string, patch: StylePatch):
  { text: string; normalised: boolean } {
  const name = safeStyleName(rawName);
  if (!name) return { text: sheetText, normalised: false };

  const assPatch: StylePatch = {};
  const extPatch: StylePatch = {};
  for (const [key, value] of Object.entries(patch)) {
    if (EXT_KEYS.has(key.toLowerCase())) extPatch[key] = value;
    else assPatch[key] = value;
  }

  let text = sheetText;
  let didNormalise = false;

  const patchKeys = Object.keys(assPatch).map(k => k.toLowerCase());
  if (patchKeys.length) {
    const lines = (text || "").split("\n");
    const limit = eventsAt(lines);
    const keys = formatKeysBefore(lines, limit);

    // 文件的 Format 列不全，这一行表达不了要改的字段：只能整份按标准 Format 重排
    if (patchKeys.some(k => !keys.includes(k))) {
      text = normalised(text, name, assPatch);
      didNormalise = true;
    } else {
      const emit = (fields: StyleFields) =>
        "Style: " + keys.map(k => (k === "name" ? name : fields[k] ?? FIELD_FALLBACK[k])).join(",");

      const at = findStyleLine(lines, limit, name);
      if (at >= 0) {
        const parts = styleParts(lines[at]);
        const fields: StyleFields = {};
        keys.forEach((k, i) => { if (i < parts.length) fields[k] = parts[i]; });
        lines[at] = emit(applyPatch(fields, assPatch));
        text = lines.join("\n");
      } else {
        // 没有这个样式：拿写死的 origin/cn 或默认值当底子现造一条
        const seed: StyleFields = {};
        const base = builtinOf(name);
        for (const k of keys) seed[k] = base?.[k] ?? FIELD_FALLBACK[k] ?? "";
        const line = emit(applyPatch(seed, assPatch));

        // 插在 [Events] 之前的最后一条 Style 行之后；没有就跟在 Format 行后面；
        // 连 [V4+ Styles] 段都没有就把整段补出来
        let insertAt = -1;
        for (let i = limit - 1; i >= 0; i--) {
          if (isStyle(lines[i])) { insertAt = i + 1; break; }
        }
        if (insertAt < 0) {
          for (let i = limit - 1; i >= 0; i--) {
            if (isFormat(lines[i]) || isStylesHead(lines[i])) { insertAt = i + 1; break; }
          }
        }
        if (insertAt < 0) {
          const head = ["[V4+ Styles]", ASS_STYLE_FORMAT, line];
          // 段前留一个空行，除非文件本来就是空的或已经以空行收尾
          const pad = limit > 0 && lines[limit - 1].trim() ? [""] : [];
          lines.splice(limit, 0, ...pad, ...head);
        } else {
          lines.splice(insertAt, 0, line);
        }
        text = lines.join("\n");
      }
    }
  }

  if (Object.keys(extPatch).length) text = patchStyleExt(text, name, extPatch);
  return { text, normalised: didNormalise };
}

/** 复制一条样式（同一份字段与扩展属性，换个名字）。已存在同名则原样返回 */
export function cloneStyleText(sheetText: string, from: string, to: string):
  { text: string; normalised: boolean } {
  const fields = styleFieldsOf(sheetText, from);
  const patch: StylePatch = {};
  for (const key of ASS_FMT_DEFAULT) if (key !== "name") patch[key] = fields[key];
  const lineSpacing = styleLineSpacingOf(sheetText, from);
  if (lineSpacing > 0) patch.linespacing = lineSpacing;
  return patchStyleText(sheetText, to, patch);
}

/** 删掉某个样式的 Style 行及其扩展注释（同名的都删），其余字节不动 */
export function removeStyleText(sheetText: string, name: string): string {
  const lines = (sheetText || "").split("\n");
  const limit = eventsAt(lines);
  return lines.filter((line, i) => {
    if (i >= limit) return true;
    if (isStyle(line) && styleParts(line)[0] === name) return false;
    if (parseStyleExtLine(line)?.name === name) return false;
    return true;
  }).join("\n");
}

/** 不与 taken 里任何名字相撞的新名字：蓝字白边 → 蓝字白边 2 → 蓝字白边 3 … */
export function uniqueStyleName(base: string, taken: Iterable<string>): string {
  const used = new Set<string>();
  for (const n of taken) used.add(n);
  const stem = safeStyleName(base).replace(/\s+\d+$/, "") || "样式";
  if (!used.has(stem)) return stem;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem} ${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${stem} ${Date.now()}`;
}

/** Writes PlayResX/PlayResY into the sheet's [Script Info], adding them (or the section) if missing */
export function setPlayResText(sheetText: string, x: number, y: number): string {
  const lines = (sheetText || "").split("\n");
  const limit = eventsAt(lines);
  let sawX = false, sawY = false;
  for (let i = 0; i < limit; i++) {
    const cr = lines[i].endsWith("\r") ? "\r" : "";
    if (/^\s*playresx\s*:/i.test(lines[i])) { lines[i] = `PlayResX: ${x}${cr}`; sawX = true; }
    else if (/^\s*playresy\s*:/i.test(lines[i])) { lines[i] = `PlayResY: ${y}${cr}`; sawY = true; }
  }
  const missing = [...(sawX ? [] : [`PlayResX: ${x}`]), ...(sawY ? [] : [`PlayResY: ${y}`])];
  if (!missing.length) return lines.join("\n");
  const info = lines.findIndex((line, i) => i < limit && /^\s*\[script info\]/i.test(line));
  if (info >= 0) lines.splice(info + 1, 0, ...missing);
  else lines.unshift("[Script Info]", ...missing, "");
  return lines.join("\n");
}

const scaled = (value: string | undefined, by: number, whole = false): string | undefined => {
  const n = Number(value);
  if (value === undefined || value.trim() === "" || !Number.isFinite(n)) return undefined;
  const out = whole ? Math.round(n * by) : Math.round(n * by * 1000) / 1000;
  return String(Object.is(out, -0) ? 0 : out);
};

/**
 * The sheet resampled from `from` to `to` so it looks the same in libass (see ass/rescale.ts):
 * sizes, spacing, borders, shadows, MarginV and line spacing by the height, side margins by the
 * width, ScaleX kept. Each style line is patched in place; PlayRes is rewritten.
 * `builtins`: built-in styles (origin/cn) the document draws with but the sheet lacks; they
 * are written into the sheet, scaled like the rest.
 */
export function resampleStyleText(sheetText: string, from: { x: number; y: number },
  to: { x: number; y: number }, builtins: readonly string[] = [],
  scaledBorders = true): { text: string; normalised: boolean } {
  const rx = to.x / from.x, ry = to.y / from.y;
  const sheet = parseSheet(sheetText);
  let text = sheetText;
  let normalisedAny = false;
  for (const name of [...sheet.order, ...builtins.filter(name => !sheet.fields[name])]) {
    const fields = sheet.fields[name] ?? styleFieldsOf(sheetText, name);
    const patch: StylePatch = {};
    const put = (key: string, value: string | undefined) => {
      if (value !== undefined && key in fields && value !== fields[key]) patch[key] = value;
    };
    put("fontsize", scaled(fields.fontsize, ry));
    if (scaledBorders) {
      put("outline", scaled(fields.outline, ry));
      put("shadow", scaled(fields.shadow, ry));
    }
    put("spacing", scaled(fields.spacing, ry));
    put("marginl", scaled(fields.marginl, rx, true));
    put("marginr", scaled(fields.marginr, rx, true));
    put("marginv", scaled(fields.marginv, ry, true));
    const spacing = styleLineSpacingOf(text, name);
    if (spacing > 0) patch.linespacing = Math.round(spacing * ry);
    if (!Object.keys(patch).length) continue;
    const result = patchStyleText(text, name, patch);
    text = result.text;
    normalisedAny ||= result.normalised;
  }
  return { text: setPlayResText(text, to.x, to.y), normalised: normalisedAny };
}
