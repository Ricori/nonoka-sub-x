// 导入已有产物：解析 ASS/SRT，判定它是空轴、日文轴、中文轴还是双语轴，顺带把说话人读出来。
//
// 四种产物走三条路（服务端见 src/nonoka_x/axis.py 顶部）：
//   空轴   —— 只有时间没有文字。引擎没有「按给定轴识别」这回事，所以识别照常跑完，
//             再由 Projector 把结果重新落到这条轴上，每一行都保留你打的时间。
//   日文轴 —— 原文有了缺译文。不做人声分离、不做 VAD、不做识别，worker 直接把轴
//             写成 stable.json 交给 LLM 阶段补译文。
//   中文轴 —— 译文有了缺原文，什么都不做，直接落成文档（原文列留空）。
//   双语轴 —— 齐了，同样直接落成文档。
// 判定错一次的代价很高（把日文轴当空轴 = 白跑一遍识别），所以结果一律回显给用户，
// 且允许他在下拉里手动改判。
//
// 有文字**不等于**有内容：真实的空轴里常有打轴人留下的中文批注（"前压可以再紧紧"、
// "轴过头到下一句声音出来了"）。它与真正的中文轴靠**重复度**分开——批注翻来覆去就那几句
// （实测唯一率 0.45），字幕几乎句句不同（实测 0.85~1.00）。判成空轴时批注会被丢掉。
//
// 语种归列只在**双语轴**上做。单语轴一律整行进它自己那一列：中文字幕里常引用日文原词
// （"放了一大堆グッピーw"），日文字幕里也有整行没假名的（全汉字短句），逐行猜语种必然把
// 它们塞错列——而单语轴根本不需要猜。

import { parseAssFile } from "./ass/file.ts";
import type { SubtitleImportRole } from "./types.ts";
import { projectAssTextForNnk } from "./assTextProjection.ts";
import {
  isGeneratedAssEffect, sharedSegmentIDForAssEvent, type SharedSubtitleDocument,
} from "./sharedDocument.ts";
import { ownTracksOf } from './ass/trackMarks.ts';

export type AxisKind = "empty" | "ja" | "zh" | "bi";

export interface AxisRow {
  /** Initial Aeg ASS imports assign this before the provider creates the shared document. */
  id?: string;
  t0: number;
  t1: number;
  ja: string;
  zh: string;
  /** 说话人（取自 ASS 的 Style 名，一人一个样式；本软件导出的取自 Name，即轨道名）；"" = 这份轴没标 */
  spk: string;
  src?: string;
  /** Complete ASS imports bind each visible lane to its own source Event. */
  ass_event_ids?: Partial<Record<"ja" | "zh", string>>;
  /** Fallback lane Style when a projected result has no shared ASS source; direct imports read it from Events. */
  style?: Partial<Record<"ja" | "zh", string>>;
  /** Local-only linkage and Style metadata for a task created from an ASS axis. */
  source_ass_event_id?: string;
  source_ass_style?: string;
}

export interface AxisParse {
  rows: AxisRow[];
  kind: AxisKind;
  /** 每行原始的几段文字，未归列。用户改判类型时据它重新归列，不必重读文件 */
  parts: string[][];
  /** 轴里出现过的说话人，按累计时长降序；长度 < 2 视为「没标说话人」 */
  speakers: string[];
  /** 跨说话人重叠的条数：两个人同时说话，轴上各占一条。不是错误，但会影响识别效果 */
  overlaps: number;
  /** 丢弃的事件数（注释轨、时间码解析不了、零长度） */
  skipped: number;
  /** 单个 ASS Dialogue 的完整干净正文；重归单语轴时用于保留该 Event 的软换行。 */
  sourceAssTexts?: Array<string | null>;
}

/** Only complete Chinese and bilingual axes skip the AI task route. */
export function isDirectAxisImport(kind: AxisKind): boolean {
  return kind === "zh" || kind === "bi";
}

// 假名出现即判日文——汉字两边都有，靠它区分不了；平/片假名是日文独有的。
const KANA = /[぀-ヿ]/;
// 中文特征：有汉字但一个假名都没有
const HAN = /[一-鿿]/;

const isJa = (s: string) => KANA.test(s);
const isZh = (s: string) => !KANA.test(s) && HAN.test(s);
const CHINESE_TEXT_UNIQUE_RATIO_THRESHOLD = 0.7;
const uniqueRatio = (texts: readonly string[]) => texts.length ? new Set(texts).size / texts.length : 0;

/** Remove local ASS identity and Style metadata before the axis enters a task request. */
export function taskAxisForRequest<T extends {
  kind: AxisKind;
  filename: string;
  rows: readonly AxisRow[];
  import_role?: SubtitleImportRole;
}>(axis: T, options: { nativeAssEventOrder?: boolean } = {}): {
  kind: AxisKind;
  filename: string;
  rows: Array<Pick<AxisRow, "t0" | "t1" | "ja" | "zh" | "spk">>;
  import_role?: SubtitleImportRole;
} {
  const rows = axis.rows.map(({ t0, t1, ja, zh, spk, source_ass_event_id }) => ({
    t0,
    t1,
    ja,
    zh,
    spk: source_ass_event_id ? "" : spk,
  }));
  if (options.nativeAssEventOrder) rows.sort((left, right) => left.t0 - right.t0 || left.t1 - right.t1);
  return {
    kind: axis.kind,
    filename: axis.filename,
    rows,
    ...(axis.import_role ? { import_role: axis.import_role } : {}),
  };
}

// 这些 Style 是排版用途而不是人：注释轨整条丢掉，其余的只是不当说话人。
export const NOTE_STYLES = new Set(["注释", "註釋", "注釋", "comment", "note", "屏注", "字幕注释"]);
const NON_SPEAKER_STYLES = new Set([
  "default", "jp", "cn", "zh", "ja", "sign", "signs", "staff", "title", "op", "ed", "screen",
]);
const NATIVE_NNK_NON_SPEAKER_STYLES = new Set([
  "default", "jp", "cn", "origin", "zh", "ja", "sign", "signs", "staff", "title", "op", "ed", "screen",
]);

/** ASS 的 H:MM:SS.cc / SRT 的 HH:MM:SS,mmm → 秒；解析不了返回 NaN */
function parseTime(raw: string): number {
  const m = /^\s*(\d+):([0-5]?\d):([0-5]?\d)[.,](\d{1,3})\s*$/.exec(raw);
  if (!m) return NaN;
  const frac = m[4].padEnd(3, "0");
  return +m[1] * 3600 + +m[2] * 60 + +m[3] + +frac / 1000;
}

/** 去掉 ASS 覆写标签（{\pos(...)}、{\an8} 等），\N/\n 还原成真换行（双语常写在一条事件的两行里）*/
function cleanAssText(raw: string): string {
  return projectAssTextForNnk(raw).text
    .replace(/\u00a0/g, " ")
    .split("\n").map(s => s.replace(/\s+/g, " ").trim()).filter(Boolean)
    .join("\n");
}

/** Match the fixed NNK parser's ASS text projection for ordinary subtitle imports. */
function cleanNativeNnkAssText(raw: string): string {
  return raw
    .replace(/\{[^}]*\}/g, "")
    .replace(/\\[Nn]/g, "\n")
    .replace(/\\h/g, " ")
    .split("\n").map(s => s.replace(/\s+/g, " ").trim()).filter(Boolean)
    .join("\n");
}

/** 与轴导入显示文本采用相同的清理规则，并折叠换行供来源匹配使用。 */
export function normalizeAssAxisText(raw: string): string {
  return cleanAssText(raw).replace(/\s+/g, " ").trim();
}

interface RawEvent {
  t0: number;
  t1: number;
  text: string;
  style: string;
  track?: string;
  index?: number;
  sourceEventID?: string;
  sourceAxisRowID?: string;
  sourceOrder?: number;
}

function parseAssEvents(text: string): { events: RawEvent[]; skipped: number } {
  const events: RawEvent[] = [];
  let skipped = 0;
  // 走 ass/file.ts 的解析：Format 行决定各字段的下标，事件序号与「打开 ASS」的 id 一致
  const file = parseAssFile(text);
  const own = ownTracksOf(file);
  file.events.forEach((event, index) => {
    if (event.type.toLowerCase() !== "dialogue") return;   // Comment: 行是被注释掉的，不算产物
    const style = (event.fields.style ?? "").trim();
    // 注释轨是给打轴人自己看的排版说明，不是台词——整条丢掉
    if (NOTE_STYLES.has(style.toLowerCase()) || style === "备注") { skipped++; return; }
    const t0 = parseTime(event.fields.start ?? "");
    const t1 = parseTime(event.fields.end ?? "");
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) { skipped++; return; }
    events.push({ t0, t1, text: cleanNativeNnkAssText(event.fields.text ?? ""), style, track: own?.actorOf(event) ?? undefined, index });
  });
  return { events, skipped };
}

function parseSrtEvents(text: string): { events: RawEvent[]; skipped: number } {
  const events: RawEvent[] = [];
  let skipped = 0;
  // 空轴的块只有序号和时间行，正文为空——按空行切块时这类块同样要留下
  for (const block of text.replace(/^﻿/, "").split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/).filter(l => l.trim() !== "");
    const at = lines.findIndex(l => l.includes("-->"));
    if (at < 0) { if (lines.length) skipped++; continue; }
    const [a, b] = lines[at].split("-->");
    const t0 = parseTime((a || "").replace(/\./g, ","));
    const t1 = parseTime((b || "").split(/\s+/).filter(Boolean)[0]?.replace(/\./g, ",") ?? "");
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) { skipped++; continue; }
    // 正文按行保留：SRT 的双语就是一行译文一行原文
    events.push({
      t0, t1, style: "",
      text: lines.slice(at + 1).map(s => s.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n"),
    });
  }
  return { events, skipped };
}

// 外来文件的说话人一律读 **Style** 列，不读 Name。这是这套轴的实际约定：人名写在样式上
// （比如 优花 / haru / 芽衣），一人一个样式，颜色也跟着走。Name 列则装什么的都有
// ——实测有把整句日文原文写进去的轴（89 行 89 个不同值），拿它当说话人会在编辑器里炸出
// 几十条空轨。
const MAX_SPEAKERS = 10;

/** Style 集合像不像一组说话人：取值要**少而重复**。一行一个样式的文件装的是排版而不是人，
 *  这时返回 false，交给用户在 UI 上手动选说话人分离。 */
function styleIsSpeaker(events: RawEvent[], nonSpeakerStyles = NON_SPEAKER_STYLES): boolean {
  const distinct = new Set(events.map(e => e.style)
    .filter(s => s && !nonSpeakerStyles.has(s.toLowerCase())));
  return distinct.size >= 2 && distinct.size <= MAX_SPEAKERS && distinct.size * 2 <= events.length;
}

interface Draft {
  t0: number;
  t1: number;
  spk: string;
  parts: string[];
  sourceAssText: string | null;
  sourceEvents: RawEvent[];
}

function classifyAxisParts(parts: readonly string[][]): AxisKind {
  // Count empty Dialogue rows too. This is the fixed classifier's whole-file signal,
  // and keeps a sparse bilingual file from looking like a clear single-language source.
  const n = parts.length || 1;
  const jaRatio = parts.filter(row => row.some(isJa)).length / n;
  const zhRatio = parts.filter(row => row.some(isZh)).length / n;
  const zhLines = parts.flatMap(row => row.filter(isZh));
  const zhUnique = uniqueRatio(zhLines);

  if (jaRatio >= 0.3 && zhRatio >= 0.3) return "bi";
  if (jaRatio >= 0.3) return "ja";
  if (zhRatio >= 0.6 && zhUnique >= CHINESE_TEXT_UNIQUE_RATIO_THRESHOLD) return "zh";
  return "empty";
}

function groupAxisEvents(
  events: RawEvent[],
  isAss: boolean,
  nonSpeakerStyles = NON_SPEAKER_STYLES,
): Draft[] {
  const byStyle = styleIsSpeaker(events, nonSpeakerStyles);
  // Default/JP/CN 这些排版样式不是人：留空当「没标」，免得编辑器里多出一条叫 Default 的轨
  const spkOf = (e: RawEvent) =>
    byStyle && !nonSpeakerStyles.has(e.style.toLowerCase()) ? e.style : "";
  events.sort((x, y) => x.t0 - y.t0 || x.t1 - y.t1);

  // 先只收「这一行有哪几段文字」，语种归列等判完类型再说（见文件头最后一段）
  const drafts: Draft[] = [];
  for (const ev of events) {
    const spk = spkOf(ev);
    const prev: Draft | null = drafts.length ? drafts[drafts.length - 1] : null;
    const same = !!prev && prev.spk === spk
      && Math.abs(prev.t0 - ev.t0) < 1e-6 && Math.abs(prev.t1 - ev.t1) < 1e-6;
    const draft = same && prev ? prev : {
      t0: ev.t0, t1: ev.t1, spk, parts: [], sourceAssText: isAss ? ev.text : null,
      sourceEvents: [ev],
    };
    if (draft !== prev) drafts.push(draft);
    else {
      draft.sourceAssText = null;
      draft.sourceEvents.push(ev);
    }
    for (const chunk of ev.text.split("\n")) {
      if (chunk) draft.parts.push(chunk);
    }
  }
  return drafts;
}

function parseAegAxisEvents(events: RawEvent[], skipped: number): AxisParse {
  const drafts = groupAxisEvents(events, true);
  const dur = new Map<string, number>();
  for (const d of drafts) {
    if (d.spk) dur.set(d.spk, (dur.get(d.spk) ?? 0) + (d.t1 - d.t0));
  }
  const speakers = [...dur.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s);

  let overlaps = 0;
  for (let i = 1; i < drafts.length; i++) {
    if (drafts[i].t0 < drafts[i - 1].t1 - 1e-6 && drafts[i].spk !== drafts[i - 1].spk) overlaps++;
  }

  const frame = drafts.map(d => ({ t0: d.t0, t1: d.t1, spk: d.spk }));
  const parts = drafts.map(d => d.parts);
  const kind = classifyAxisParts(parts);
  const sourceAssTexts = drafts.map(draft => draft.sourceAssText);
  return {
    rows: columnize(frame, parts, kind, sourceAssTexts),
    kind, parts, speakers, overlaps, skipped,
    ...(sourceAssTexts ? { sourceAssTexts } : {}),
  };
}

/** 本软件导出的文件：轨道就是说话人。超出上限的归进主轨，否则后端会整份不分轨 */
function speakerTracks(events: RawEvent[]): Set<string> {
  const time = new Map<string, number>();
  for (const e of events) if (e.track) time.set(e.track, (time.get(e.track) ?? 0) + (e.t1 - e.t0));
  const names = [...time].sort((a, b) => b[1] - a[1]).slice(0, MAX_SPEAKERS).map(([name]) => name);
  return new Set(names.length >= 2 ? names : []);
}

/**
 * 解析一份字幕文件，合成 [{t0,t1,ja,zh,spk}] 并判定类型。
 *
 * 双语的两种写法都要认：一是同一时间区间上并排两条事件（一条日文一条中文，ASS 双轨导出
 * 的常见形态），二是一条事件里两行文本。归组按**时间区间完全相同且同一个说话人**——差一
 * 毫秒或换了个人就不是同一句，宁可当成两条独立的行，也别把两个人同时说的话糊成一条。
 */
export function parseAxisFile(text: string, filename = ""): AxisParse {
  const isAss = /\.(ass|ssa)$/i.test(filename) || /^\s*\[script info\]/im.test(text)
    || /^\s*dialogue\s*:/im.test(text);
  const { events, skipped } = isAss ? parseAssEvents(text) : parseSrtEvents(text);
  const own = events.some(e => e.track);
  const tracks = speakerTracks(events);
  const byStyle = !own && styleIsSpeaker(events, NATIVE_NNK_NON_SPEAKER_STYLES);
  // Default/JP/CN/origin 这些排版样式不是人：留空当「没标」，免得编辑器里多出一条叫 Default 的轨
  const spkOf = (e: RawEvent) =>
    own ? (e.track && tracks.has(e.track) ? e.track : "") : byStyle && !NATIVE_NNK_NON_SPEAKER_STYLES.has(e.style.toLowerCase()) ? e.style : "";
  events.sort((x, y) => x.t0 - y.t0 || x.t1 - y.t1);

  // 先只收「这一行有哪几段文字」，语种归列等判完类型再说（见文件头最后一段）
  interface Draft { t0: number; t1: number; spk: string; parts: string[]; first?: number }
  const drafts: Draft[] = [];
  for (const ev of events) {
    const spk = spkOf(ev);
    let hit: Draft | null = null;
    for (let i = drafts.length - 1; i >= 0; i--) {
      const d = drafts[i];
      if (Math.abs(d.t0 - ev.t0) >= 1e-6) break;
      if (d.spk === spk && Math.abs(d.t1 - ev.t1) < 1e-6) { hit = d; break; }
    }
    const draft = hit ?? { t0: ev.t0, t1: ev.t1, spk, parts: [] };
    if (!hit) drafts.push(draft);
    if (ev.index !== undefined && (draft.first === undefined || ev.index < draft.first)) draft.first = ev.index;
    for (const chunk of ev.text.split("\n")) {
      if (chunk) draft.parts.push(chunk);
    }
  }

  // 说话人按累计时长降序：主说话人排第一，落编辑器的默认轨
  const dur = new Map<string, number>();
  for (const d of drafts) {
    if (d.spk) dur.set(d.spk, (dur.get(d.spk) ?? 0) + (d.t1 - d.t0));
  }
  const speakers = [...dur.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s);

  let overlaps = 0;
  for (let i = 1; i < drafts.length; i++) {
    if (drafts[i].t0 < drafts[i - 1].t1 - 1e-6 && drafts[i].spk !== drafts[i - 1].spk) overlaps++;
  }

  // 判类型用占比而不是「有没有」：空轴里混进一两句日文备注、日文轴里漏了几行，
  // 都不该改变整份文件的结论。
  const n = drafts.length || 1;
  const jaRatio = drafts.filter(d => d.parts.some(isJa)).length / n;
  const zhRatio = drafts.filter(d => d.parts.some(isZh)).length / n;
  // 中文行的唯一率：区分「中文轴」与「打轴批注」的判据，理由见文件头
  const zhLines = drafts.flatMap(d => d.parts.filter(isZh));
  const zhUnique = zhLines.length ? new Set(zhLines).size / zhLines.length : 0;

  let kind: AxisKind = "empty";
  if (jaRatio >= 0.3 && zhRatio >= 0.3) kind = "bi";
  else if (jaRatio >= 0.3) kind = "ja";
  else if (zhRatio >= 0.6 && zhUnique >= 0.7) kind = "zh";

  const frame = drafts.map(d => ({ t0: d.t0, t1: d.t1, spk: d.spk, ...(d.first !== undefined ? { src: "e" + d.first } : {}) }));
  const parts = drafts.map(d => d.parts);
  return { rows: columnize(frame, parts, kind), kind, parts, speakers, overlaps, skipped };
}

/** Classify an already parsed complete ASS document without rebuilding and reparsing source text. */
export function classifyAssDocumentAxis(document: SharedSubtitleDocument): AxisKind {
  const { events } = assDocumentEvents(document);
  return classifyAxisParts(groupAxisEvents(events, true).map(draft => draft.parts));
}

function assDocumentEvents(document: SharedSubtitleDocument): { events: RawEvent[]; skipped: number } {
  const events: RawEvent[] = [];
  let skipped = 0;
  const eventsByID = new Map(document.events.map(event => [event.id, event]));
  for (const [sourceOrder, eventID] of document.eventOrder.entries()) {
    const event = eventsByID.get(eventID);
    if (!event) continue;
    if (event.kind !== "Dialogue" || isGeneratedAssEffect(event.fields.effect ?? "")) continue;
    const style = event.fields.style ?? "";
    if (NOTE_STYLES.has(style.trim().toLowerCase())) { skipped++; continue; }
    const t0 = parseTime(event.fields.start ?? "");
    const t1 = parseTime(event.fields.end ?? "");
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) { skipped++; continue; }
    events.push({
      t0, t1, style, text: cleanAssText(event.text),
      sourceEventID: event.id, sourceOrder,
    });
  }
  return { events, skipped };
}

function axisSpeakerOf(event: RawEvent, hasSpeakerStyles: boolean): string {
  const style = event.style.trim();
  return hasSpeakerStyles && style && !NON_SPEAKER_STYLES.has(style.toLowerCase()) ? style : "";
}

function directAssRow(
  t0: number,
  t1: number,
  ja: string,
  zh: string,
  spk: string,
  assEventIDs: Partial<Record<"ja" | "zh", string>>,
  sourceOrder: number,
): AxisRow & { sourceOrder: number } {
  return {
    t0, t1, ja, zh, spk,
    ass_event_ids: assEventIDs,
    sourceOrder,
  };
}

function directBilingualRows(events: readonly RawEvent[], hasSpeakerStyles: boolean): AxisRow[] {
  // Reuse the fixed classifier's contiguous groups. A global key would merge
  // same-speaker Events across an intervening speaker group.
  const groups = groupAxisEvents([...events], true).map(group => group.sourceEvents);
  const rows: Array<AxisRow & { sourceOrder: number }> = [];
  const emitted = new Set<RawEvent>();
  for (const group of groups.values()) {
    const Japanese = group.filter(event => {
      const parts = languagePartsOf(event);
      return parts.some(isJa) && !parts.some(isZh);
    });
    const Chinese = group.filter(event => {
      const parts = languagePartsOf(event);
      return parts.some(isZh) && !parts.some(isJa);
    });
    if (Japanese.length === 1 && Chinese.length === 1) {
      const ja = Japanese[0], zh = Chinese[0];
      const sourceOrder = Math.min(ja.sourceOrder ?? 0, zh.sourceOrder ?? 0);
      // The shared ASS Events retain these source Styles; boot projects them as track bindings.
      // Copying them onto AxisRow.style would make ordinary direct-import rows look detached.
      rows.push(directAssRow(
        ja.t0, ja.t1, ja.text, zh.text,
        axisSpeakerOf(ja, hasSpeakerStyles),
        { ja: ja.sourceEventID, zh: zh.sourceEventID },
        sourceOrder,
      ));
      emitted.add(ja);
      emitted.add(zh);
    }
  }
  for (const event of [...events].sort((left, right) =>
    left.t0 - right.t0 || (left.sourceOrder ?? 0) - (right.sourceOrder ?? 0))) {
    if (emitted.has(event)) continue;
    const parts = languagePartsOf(event);
    const hasJapanese = parts.some(isJa);
    const hasChinese = parts.some(isZh);
    // English and mixed-language single Events stay intact on the translation
    // side; selecting the Japanese axis explicitly is the only English-to-source mapping.
    const side: "ja" | "zh" = hasJapanese && !hasChinese ? "ja" : "zh";
    rows.push(directAssRow(
      event.t0, event.t1,
      side === "ja" ? event.text : "",
      side === "zh" ? event.text : "",
      axisSpeakerOf(event, hasSpeakerStyles),
      event.sourceEventID ? { [side]: event.sourceEventID } : {},
      event.sourceOrder ?? 0,
    ));
  }
  return rows.sort((left, right) =>
    left.t0 - right.t0 || left.sourceOrder - right.sourceOrder)
    .map(({ sourceOrder: _sourceOrder, ...row }) => row);
}

function languagePartsOf(event: RawEvent): string[] {
  return event.text.split("\n").filter(Boolean);
}

/** A parsed ASS source lets the dialog reuse native classification after a manual type change. */
export interface AssAxisSource {
  /** Fixed native grouping for the classifier summary and its whole-file counts. */
  nativeParse: AxisParse;
  defaultParse: AxisParse;
  forKind(kind: AxisKind): AxisParse;
}

export function createAssAxisSource(
  document: SharedSubtitleDocument,
  options: { preserveSourceIdentity?: boolean } = {},
): AssAxisSource {
  const { events, skipped } = assDocumentEvents(document);
  if (options.preserveSourceIdentity) {
    for (const event of events) {
      event.sourceAxisRowID = event.sourceEventID
        ? sharedSegmentIDForAssEvent(event.sourceEventID, document.sourceIdentity)
        : crypto.randomUUID();
    }
  }
  const nativeParse = parseAegAxisEvents([...events], skipped);
  const hasSpeakerStyles = styleIsSpeaker(events);
  const forKind = (kind: AxisKind): AxisParse => {
    const ordered = [...events].sort((left, right) =>
      left.t0 - right.t0 || (left.sourceOrder ?? 0) - (right.sourceOrder ?? 0));
    const rows: AxisRow[] = kind === "bi"
      ? directBilingualRows(events, hasSpeakerStyles)
      : ordered.map(event => {
      const spk = axisSpeakerOf(event, hasSpeakerStyles);
      if (kind === "empty") return {
        ...(options.preserveSourceIdentity ? { id: event.sourceAxisRowID } : {}),
        ...(event.sourceEventID ? { source_ass_event_id: event.sourceEventID } : {}),
        ...(event.style.trim() ? { source_ass_style: event.style.trim() } : {}),
        t0: event.t0, t1: event.t1, ja: "", zh: "", spk,
      };
      if (kind === "zh") {
        return {
          t0: event.t0, t1: event.t1, ja: "", zh: event.text, spk,
          ...(event.sourceEventID ? { ass_event_ids: { zh: event.sourceEventID } } : {}),
        };
      }
      if (kind === "ja") {
        const side = kind;
        return {
          ...(options.preserveSourceIdentity ? { id: event.sourceAxisRowID } : {}),
          ...(event.sourceEventID ? { source_ass_event_id: event.sourceEventID } : {}),
          ...(event.style.trim() ? { source_ass_style: event.style.trim() } : {}),
          t0: event.t0, t1: event.t1,
          ja: side === "ja" ? event.text : "",
          zh: "",
          spk,
        };
      }
      return { t0: event.t0, t1: event.t1, ja: "", zh: "", spk };
    });
    const parts = kind === "bi"
      ? rows.map(row => [row.ja, row.zh].filter(Boolean))
      : ordered.map(languagePartsOf);
    const sourceAssTexts = kind === "bi" ? rows.map(() => null) : ordered.map(event => event.text);
    return { ...nativeParse, kind, rows, parts, sourceAssTexts };
  };
  return { nativeParse, defaultParse: forKind(nativeParse.kind), forKind };
}

/** Build task or direct-import rows from source Events after native classification. */
export function parseAssDocumentAxis(document: SharedSubtitleDocument, selectedKind?: AxisKind): AxisParse {
  const source = createAssAxisSource(document);
  return selectedKind ? source.forKind(selectedKind) : source.defaultParse;
}

/** 把每行的几段文字分进原文/译文两列。空轴清空：留下的都是打轴批注，不是台词。 */
function columnize(
  frame: readonly { t0: number; t1: number; spk: string; src?: string }[],
  parts: readonly string[][],
  kind: AxisKind,
  sourceAssTexts?: readonly (string | null)[],
): AxisRow[] {
  return frame.map((at, index) => {
    const row: AxisRow = { t0: at.t0, t1: at.t1, ja: "", zh: "", spk: at.spk, ...(at.src ? { src: at.src } : {}) };
    if (kind === "empty") return row;
    const singleSourceAssText = sourceAssTexts?.[index];
    if (kind !== "bi" && singleSourceAssText != null) {
      row[kind] = singleSourceAssText;
      return row;
    }
    for (const chunk of parts[index] ?? []) {
      // 单语轴整行进自己那一列，不猜语种；双语轴才按语种分，认不出的（纯英文/数字/符号）
      // 塞进还空着的那一列、日文优先——两边都可能出现它们，塞空位最不会丢内容。
      const key: "ja" | "zh" = kind === "ja" ? "ja" : kind === "zh" ? "zh"
        : isZh(chunk) ? "zh" : (isJa(chunk) || !row.ja) ? "ja" : "zh";
      row[key] = row[key] ? `${row[key]} ${chunk}` : chunk;
    }
    return row;
  });
}

/** 用户在下拉里改判类型：重新归列，不必重读文件，也不会因为判过一次空轴就丢掉正文。 */
export function recolumn(parse: AxisParse, kind: AxisKind): AxisRow[] {
  return kind === parse.kind ? parse.rows : columnize(parse.rows, parse.parts, kind, parse.sourceAssTexts);
}

/** 徽标用的短名：下拉里要说清「有什么、缺什么」，一枚徽标只放得下轴型本身。 */
export const AXIS_KIND_SHORT: Record<AxisKind, string> = {
  empty: "空轴",
  ja: "日文轴",
  zh: "中文轴",
  bi: "双语轴",
};

export const AXIS_KIND_LABEL: Record<AxisKind, string> = {
  empty: "空轴（只有时间）",
  ja: "日文轴（有原文、缺译文）",
  zh: "中文轴（只有译文）",
  bi: "双语轴（原文译文都有）",
};

export const AXIS_KIND_HINT: Record<AxisKind, string> = {
  empty: "最终字幕的每一行都严格落在你打好的时间上",
  ja: "不做人声分离与识别，只把原文交给 LLM 补中文译文",
  zh: "不做任何处理，直接导入编辑器，原文列留空",
  bi: "不做任何处理，直接导入编辑器",
};
