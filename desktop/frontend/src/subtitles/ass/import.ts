// An ASS file → the editor's tracks and segments, every editable event bound to its source.
//
// The editor shows lines as segments with a source lane (ja) and a translation lane (zh) on
// tracks; an ASS file is a flat list of events. The mapping:
//
// - Events the editor should not touch stay in the file only ("passthrough"): Comment lines,
//   karaoke-template output (Effect `fx`) and template/code lines, zero-length or unreadable
//   events, and styles drawn by so many events at once that they are typesetting layers
//   rather than lines. They are written back exactly as they were, in place.
// - Every other event becomes one lane of one segment, with `ass.<lane>.src` = its id.
// - An event goes to the source lane when its style is marked Japanese (or, unmarked, its
//   text has kana), otherwise to the translation lane; a Japanese line and a Chinese line with the same start, end and Name on the same
//   speaker become one segment. Nothing else is merged: two lines are never joined into one.
// - Tracks: one per speaker style (the style name minus a language marker such as `-JP`)
//   and one per typesetting style ("排版·<style>"); in a file NNK exported, one per Name, as
//   the tracks were (trackMarks.ts). Within a track, events that overlap in
//   time go to extra tracks ("<name> · 2"), because a lane shows one line at a time.

import { CN_STYLE, ORIGIN_STYLE } from '../styles.ts';
import type { Lang, LaneAss, LaneMeta, SubtitleSegment, SubtitleTrack } from '../types.ts';
import { parseEventText, type EventText } from './eventText.ts';
import { playResOf, type AssEvent, type AssFile } from './file.ts';
import { builtinLangOf, ownTracksOf } from './trackMarks.ts';

/** More events of one style on screen at once than this: typesetting layers, not lines */
const MAX_CONCURRENT_LINES = 8;

const KANA = /[぀-ヿ]/;

export interface ImportedAss {
  segs: SubtitleSegment[];
  tracks: SubtitleTrack[];
  trackMeta: { name: string; ja: LaneMeta; zh: LaneMeta };
  /** The document's style sheet: the file's PlayRes and its [V4+ Styles] as written */
  styles: string;
  /** Events kept only in the file, as [first, last] index ranges (ids are "e" + index) */
  passthrough: [number, number][];
  /** comments: plain Comment lines in the file (in the comment track only if asked for) */
  stats: { events: number; editable: number; passthrough: number; paired: number; comments: number };
}

export interface ImportOptions {
  /**
   * Put plain Comment lines (no template or code Effect) in a track named 注释, as notes
   * (LaneAss.comment): shown on the timeline, not drawn, written back as Comment. Otherwise
   * they are kept only in the file.
   */
  comments?: boolean;
  /** Force every editable non-comment event onto one lane (e.g. "zh" for a Chinese-only axis) */
  forceLang?: Lang;
}

/** The name of the track the file's Comment lines open in */
export const COMMENT_TRACK = "注释";

interface Lane {
  event: AssEvent;
  index: number;
  t0: number;
  t1: number;
  lang: Lang;
  /** The style says the lane, rather than the text's kana */
  sure: boolean;
  style: string;
  name: string;
  text: EventText;
  group: string;
  /** The track's Name in a file NNK exported */
  own?: string;
  /** a Comment line (see ImportOptions.comments) */
  comment?: boolean;
  /** Re-imported from an `nnk-fx-src` Comment line */
  fxSource?: boolean;
}

const JA_ASCII = String.raw`(?:jp|ja|jpn|jap|japanese)`;
const ZH_ASCII = String.raw`(?:cn|zh|chs|cht|chn|sc|tc|chinese)`;
const JA_CJK_MULTI = String.raw`(?:日文|日语|原文)`;
const ZH_CJK_MULTI = String.raw`(?:中文|译文|翻译)`;
const JA_CJK_ONE = String.raw`日`;
const ZH_CJK_ONE = String.raw`(?:中|简|繁)`;
const SEP = String.raw`[\s_\-—·.]`;
const BOUND_L = String.raw`(?:^|[\s_\-—·.()\[\]【】])`;
const BOUND_R = String.raw`(?:$|[\s_\-—·.()\[\]【】])`;
const LANG_ALL = String.raw`(?:${JA_ASCII}|${ZH_ASCII}|${JA_CJK_MULTI}|${ZH_CJK_MULTI}|${JA_CJK_ONE}|${ZH_CJK_ONE})`;
const LANG_EXACT = new RegExp(String.raw`^${LANG_ALL}$`, "i");
const LANG_SUFFIX = new RegExp(String.raw`${SEP}+${LANG_ALL}$`, "i");
const LANG_PREFIX = new RegExp(String.raw`^${LANG_ALL}${SEP}+`, "i");
const JA_MARK = new RegExp(
  String.raw`(?:^|[^a-z])${JA_ASCII}(?:[^a-z]|$)|${JA_CJK_MULTI}|${BOUND_L}${JA_CJK_ONE}${BOUND_R}`, "i");
const ZH_MARK = new RegExp(
  String.raw`(?:^|[^a-z])${ZH_ASCII}(?:[^a-z]|$)|${ZH_CJK_MULTI}|${BOUND_L}${ZH_CJK_ONE}${BOUND_R}`, "i");

/**
 * Which lane an event belongs to. The style says it when it carries a language marker
 * (`Haru-JP`, `CN`): kanji-only Japanese such as 元気？ has no kana to go by. Otherwise kana
 * means Japanese and anything else goes to the translation lane.
 */
function langOf(style: string, plain: string): Pick<Lane, "lang" | "sure"> {
  const builtin = builtinLangOf(style);
  if (builtin) return { lang: builtin, sure: true };
  const ja = JA_MARK.test(style), zh = ZH_MARK.test(style);
  if (ja !== zh) return { lang: ja ? "ja" : "zh", sure: true };
  return { lang: KANA.test(plain) ? "ja" : "zh", sure: false };
}

const TYPESET_STYLE = /(^|[^a-z])(signs?|title|staff|screen|op|ed|logo|note|kara|karaoke|romaji)([^a-z]|$)|注释|屏注|标题|片头|片尾|歌词/i;

/** H:MM:SS.cc → seconds; NaN when unreadable */
export function parseAssTime(raw: string): number {
  const m = /^\s*(\d+):(\d+):(\d+(?:\.\d+)?)\s*$/.exec(raw);
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : NaN;
}

/** Centiseconds, the precision ASS times are written in */
export const centis = (seconds: number) => Math.round(seconds * 100);

function speakerOf(style: string): string {
  const trimmed = style.trim();
  if (LANG_EXACT.test(trimmed) || trimmed === ORIGIN_STYLE) return "对白";
  const stripped = trimmed.replace(LANG_SUFFIX, "").replace(LANG_PREFIX, "").trim();
  return stripped || "对白";
}

function isTypeset(lane: Omit<Lane, "group">, layer: number): boolean {
  const { line, inline } = lane.text;
  return !!(line.position || line.clip || layer > 0 || TYPESET_STYLE.test(lane.style)
    || inline.some(op => op.draw !== undefined));
}

/** What counts as one style when looking for typesetting layers: tracks NNK exported share styles */
const crowdKey = (lane: { style: string; own?: string }) => `${lane.own ?? ""}\u0000${lane.style}`;

/** Styles (see crowdKey) drawn by more than MAX_CONCURRENT_LINES events at once */
function crowdedStyles(lanes: readonly { style: string; own?: string; t0: number; t1: number }[]): Set<string> {
  const byStyle = new Map<string, { t: number; d: number }[]>();
  for (const lane of lanes) {
    const key = crowdKey(lane);
    const edges = byStyle.get(key) ?? [];
    edges.push({ t: lane.t0, d: 1 }, { t: lane.t1, d: -1 });
    byStyle.set(key, edges);
  }
  const out = new Set<string>();
  for (const [style, edges] of byStyle) {
    edges.sort((a, b) => a.t - b.t || a.d - b.d);
    let active = 0;
    for (const edge of edges) {
      active += edge.d;
      if (active > MAX_CONCURRENT_LINES) { out.add(style); break; }
    }
  }
  return out;
}

const PASSTHROUGH_EFFECT = /^\s*(fx|template|code|karaoke)\b/i;

/**
 * Lines NNK wrote for a per-glyph effect (ass/write.ts): the line it was made from is kept as
 * a Comment with Effect `nnk-fx-src` and is read back as an ordinary line; the glyph events
 * (Effect `nnk-fx`) are made again on the next export and are not read.
 */
export const FX_SOURCE = "nnk-fx-src";
export const FX_OUTPUT = "nnk-fx";

function laneAssOf(lane: Lane): LaneAss {
  const out = eventLaneAss(lane.event, lane.text);
  return lane.comment ? { ...out, comment: true } : out;
}

/** How a lane bound to `event` must write it: its id, Name, Layer, margins, Effect and tags */
export function eventLaneAss(event: Pick<AssEvent, "id" | "fields">, text: EventText = parseEventText(event.fields.text ?? "")): LaneAss {
  const f = event.fields;
  const out: LaneAss = { src: event.id, actor: (f.name ?? "").trim() };
  const layer = Number(f.layer);
  if (Number.isFinite(layer) && layer !== 0) out.layer = layer;
  const margin: [number, number, number] = [Number(f.marginl) || 0, Number(f.marginr) || 0, Number(f.marginv) || 0];
  if (margin.some(v => v !== 0)) out.margin = margin;
  const effect = (f.effect ?? "").trim();
  if (effect && effect !== FX_SOURCE) out.effect = effect;
  const { line, inline } = text;
  if (Object.keys(line).length) out.line = line;
  if (inline.length) out.inline = inline;
  return out;
}

function mostCommon(values: readonly string[]): string | null {
  const counts = new Map<string, number>();
  let best: string | null = null;
  let most = 0;
  for (const v of values) {
    const n = (counts.get(v) ?? 0) + 1;
    counts.set(v, n);
    if (n > most) { best = v; most = n; }
  }
  return best;
}

/** Sorted indices → [first, last] runs */
export function ranges(indices: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const i of [...indices].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && last[1] === i - 1) last[1] = i;
    else out.push([i, i]);
  }
  return out;
}

export const inRanges = (ranges: readonly [number, number][], index: number): boolean =>
  ranges.some(([a, b]) => index >= a && index <= b);

/** The document's style sheet for an imported file: its canvas and its styles as written */
export function importedStyles(file: AssFile): string {
  const { x, y } = playResOf(file);
  const section = file.sections.find(s => s.name === "v4+ styles" || s.name === "v4 styles");
  const body = section ? file.lines.slice(section.start, section.end).map(l => l.text).join("\n").trimEnd() : "";
  return `[Script Info]\nPlayResX: ${x}\nPlayResY: ${y}\n\n${body}\n`;
}

interface Draft { t0: number; t1: number; first: number; ja?: Lane; zh?: Lane }

/** Keeps the groups of a file NNK exported apart from the names made up here (对白, 排版·…) */
const OWN_GROUP = "\u0001";

/**
 * Two lines of one track at the same time that read as the same language: they are its two
 * lanes. Kana did not settle it, so the exporter's order does: translation first.
 */
function splitTwins(draft: Draft, lane: Lane): boolean {
  const first = (draft.ja ?? draft.zh)!;
  if (first.sure && lane.sure) return false;
  const zhFirst = first.sure ? first.lang === "zh" : lane.sure ? lane.lang === "ja" : true;
  const [zh, ja] = zhFirst ? [first, lane] : [lane, first];
  draft.zh = { ...zh, lang: "zh" };
  draft.ja = { ...ja, lang: "ja" };
  return true;
}

export function importAss(file: AssFile, options: ImportOptions = {}): ImportedAss {
  const passthrough: number[] = [];
  const candidates: Omit<Lane, "group">[] = [];
  const own = ownTracksOf(file);
  let comments = 0;
  file.events.forEach((event, index) => {
    const f = event.fields;
    const t0 = parseAssTime(f.start ?? "");
    const t1 = parseAssTime(f.end ?? "");
    const effect = (f.effect ?? "").trim();
    if (effect === FX_OUTPUT) return;
    const fxSource = effect === FX_SOURCE;
    const type = event.type.toLowerCase();
    const timed = Number.isFinite(t0) && Number.isFinite(t1) && centis(t1) > centis(t0);
    const comment = type === "comment" && !fxSource && timed && !PASSTHROUGH_EFFECT.test(f.effect ?? "");
    if (comment) comments++;
    if ((type !== "dialogue" && !fxSource && !(comment && options.comments)) || PASSTHROUGH_EFFECT.test(f.effect ?? "")
      || !timed) {
      passthrough.push(index);
      return;
    }
    const text = parseEventText(f.text ?? "");
    const style = (f.style ?? "").trim();
    const actor = comment ? null : own?.actorOf(event) ?? null;
    const marked = actor !== null ? own?.langOf(actor, style) : null;
    candidates.push({
      event, index, t0, t1, text, style,
      ...(!comment && options.forceLang ? { lang: options.forceLang, sure: true }
        : marked ? { lang: marked, sure: true } : langOf(style, text.plain)),
      ...(actor !== null ? { own: actor } : {}),
      name: (f.name ?? "").trim(),
      ...(comment ? { comment } : {}),
      ...(fxSource ? { fxSource } : {}),
    });
  });

  const crowded = crowdedStyles(candidates.filter(lane => !lane.comment && !lane.fxSource));
  const lanes: Lane[] = [];
  for (const lane of candidates) {
    if (lane.comment) { lanes.push({ ...lane, group: COMMENT_TRACK }); continue; }
    if (!lane.fxSource && crowded.has(crowdKey(lane))) { passthrough.push(lane.index); continue; }
    if (lane.own !== undefined) { lanes.push({ ...lane, group: OWN_GROUP + lane.own }); continue; }
    const layer = Number(lane.event.fields.layer) || 0;
    lanes.push({ ...lane, group: isTypeset(lane, layer) ? `排版·${lane.style || "Default"}` : speakerOf(lane.style) });
  }

  // Pair a source line with its translation: same group, start, end and Name, first come first served
  const drafts: Draft[] = [];
  const open = new Map<string, Draft[]>();
  let paired = 0;
  for (const lane of lanes) {
    const key = `${lane.group}\u0000${centis(lane.t0)}\u0000${centis(lane.t1)}\u0000${lane.name}`;
    const waiting = open.get(key) ?? [];
    const partner = waiting.find(d => !d[lane.lang]);
    if (partner) {
      partner[lane.lang] = lane;
      paired++;
      continue;
    }
    // Both lanes of a track in one style, and the text did not tell them apart
    const twin = lane.own !== undefined ? waiting.find(d => !d.ja || !d.zh) : undefined;
    if (twin && splitTwins(twin, lane)) { paired++; continue; }
    const draft: Draft = { t0: lane.t0, t1: lane.t1, first: lane.index, [lane.lang]: lane };
    waiting.push(draft);
    open.set(key, waiting);
    drafts.push(draft);
  }

  // The exporter trims a lane's overlaps on its own, so the two halves of a line may end apart
  const halves = new Map<string, Draft>();
  for (const draft of [...drafts]) {
    const lane = (draft.ja ?? draft.zh)!;
    if (lane.own === undefined || (draft.ja && draft.zh)) continue;
    const key = `${lane.group}\u0000${centis(draft.t0)}`;
    const other = halves.get(key);
    if (!other) { halves.set(key, draft); continue; }
    if (other[lane.lang]) continue;
    other[lane.lang] = lane;
    other.t1 = Math.min(other.t1, draft.t1);
    drafts.splice(drafts.indexOf(draft), 1);
    halves.delete(key);
    paired++;
  }

  // Group → sub-tracks without overlaps
  const groups = new Map<string, Draft[]>();
  for (const draft of drafts) {
    const group = (draft.ja ?? draft.zh)!.group;
    const list = groups.get(group) ?? [];
    list.push(draft);
    groups.set(group, list);
  }
  interface Built { rank: number; name: string; drafts: Draft[]; duration: number; typeset: boolean; comment: boolean }
  const built: Built[] = [];
  for (const [group, list] of groups) {
    list.sort((a, b) => a.t0 - b.t0 || a.first - b.first);
    const subs: { end: number; drafts: Draft[] }[] = [];
    for (const draft of list) {
      let sub = subs.find(s => s.end <= draft.t0 + 1e-6);
      if (!sub) { sub = { end: -Infinity, drafts: [] }; subs.push(sub); }
      sub.drafts.push(draft);
      sub.end = draft.t1;
    }
    const actor = (list[0].ja ?? list[0].zh)!.own;
    const name = actor !== undefined && own ? own.nameOf(actor) : group;
    subs.forEach((sub, i) => built.push({
      rank: actor !== undefined && own ? own.orderOf(actor) : Infinity,
      name: i === 0 ? name : `${name} · ${i + 1}`,
      drafts: sub.drafts,
      duration: sub.drafts.reduce((sum, d) => sum + (d.t1 - d.t0), 0),
      typeset: group.startsWith("排版·"),
      comment: group === COMMENT_TRACK,
    }));
  }
  // The tracks the file lists open in that order. Otherwise the busiest dialogue track opens as
  // the default one and the rest keep the file's first-seen order
  const byRank = (a: Built, b: Built) => (a.rank === b.rank ? 0 : a.rank - b.rank);
  const order = [...built].sort((a, b) => byRank(a, b) || a.drafts[0].first - b.drafts[0].first);
  const main = order.find(b => b.rank !== Infinity) ?? built.filter(b => !b.comment)
    .sort((a, b) => Number(a.typeset) - Number(b.typeset) || b.duration - a.duration)[0];

  const toTrack = (b: Built) => {
    const styleOf = (lang: Lang) => mostCommon(b.drafts.map(d => d[lang]?.style).filter((s): s is string => !!s));
    const laneStyle = { ja: styleOf("ja"), zh: styleOf("zh") };
    const segs: SubtitleSegment[] = b.drafts.map(d => {
      const seg: SubtitleSegment = { t0: d.t0, t1: d.t1, ja: d.ja?.text.plain ?? "", zh: d.zh?.text.plain ?? "" };
      for (const lang of ["ja", "zh"] as Lang[]) {
        const lane = d[lang];
        if (!lane) continue;
        (seg.ass ??= {})[lang] = laneAssOf(lane);
        if (lane.style !== laneStyle[lang]) (seg.style ??= {})[lang] = lane.style;
      }
      return seg;
    });
    const meta = (lang: Lang): LaneMeta => ({
      hidden: false,
      style: laneStyle[lang] ?? (lang === "ja" ? ORIGIN_STYLE : CN_STYLE),
    });
    return { name: b.name, ja: meta("ja"), zh: meta("zh"), segs };
  };

  const mainTrack = main ? toTrack(main) : null;
  const tracks: SubtitleTrack[] = order.filter(b => b !== main).map((b, i) => ({ id: `ass${i + 1}`, ...toTrack(b) }));
  return {
    segs: mainTrack?.segs ?? [],
    tracks,
    trackMeta: mainTrack
      ? { name: mainTrack.name, ja: mainTrack.ja, zh: mainTrack.zh }
      : { name: "默认轨", ja: { hidden: false, style: ORIGIN_STYLE }, zh: { hidden: false, style: CN_STYLE } },
    styles: importedStyles(file),
    passthrough: ranges(passthrough),
    stats: {
      events: file.events.length,
      editable: lanes.length,
      passthrough: passthrough.length,
      paired,
      comments,
    },
  };
}
