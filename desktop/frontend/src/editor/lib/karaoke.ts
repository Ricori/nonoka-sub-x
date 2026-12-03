import {
  canReadKaraoke, karaokeFromDuration, karaokeFromWords, karaokeGlyphs,
  karaokeMatches, normalizeWords,
} from '../../subtitles/karaoke';
import { hasKTags, kTagOf, laneK, withKOps, type KTag } from '../../subtitles/ass/karaokeTags';
import { normalizeOps } from '../../subtitles/ass/inlineEdit';
import { bumpDoc, docStore, segsOf, trackName } from '../store/docStore';
import { markDirty } from '../store/saveStore';
import type { KaraokeUnit, Lang, Seg, Ti } from '../types';
import { pushHistory } from './history';
import { laneAssOf, writeLaneAss } from './lineEdit';
import { syncSubs } from './subtitles';

// K 轴（逐字时间）在编辑器这一侧的动作。
//
// 一句的 K 轴有两种存法（见 subtitles/ass/karaokeTags.ts）：
// - 写成 `\k` 标签：跟着字走，导出的 ASS 里就有卡拉 OK 效果（没唱到的字用样式的次要颜色）。
//   从 ASS 打开的 K 轴稿就是这样；译文的 K 轴只能这样存。
// - 存在句子旁边（seg.k，只有原文）：只给逐字特效用，不写进字幕。转写读出来的 K 轴是这样。

export type KaraokeState = "ok" | "stale" | "none";

/** How a lane's K axis is kept: as which `\k` tags, or beside the words (null) */
export type KMode = KTag | null;

/** 这句 K 轴的状态：有且对得上 / 有但字已改（会被忽略）/ 没有 */
export function karaokeStateOf(seg: Seg, lang: Lang = "ja"): KaraokeState {
  const units = laneK(seg, lang);
  if (!units?.length) return "none";
  return karaokeMatches(units, seg[lang]) ? "ok" : "stale";
}

/** The `\k` kind a lane's K axis is written as, or null when it is kept beside the words */
export const kModeOf = (seg: Seg, lang: Lang): KMode => kTagOf(laneAssOf(seg, lang)?.inline);

/**
 * A lane's K axis replaced (no undo step: callers push one). Kept the way it is kept now
 * unless `mode` says otherwise; a translation lane is always written as tags (`\k` by default).
 */
export function writeK(seg: Seg, lang: Lang, units: KaraokeUnit[] | null, mode: KMode = kModeOf(seg, lang)) {
  const kind: KMode = lang === "zh" && units ? (mode ?? "k") : mode;
  const lane = laneAssOf(seg, lang);
  const plain = seg[lang];
  const stripped = normalizeOps((lane?.inline ?? []).map(op => ({
    ...op, tags: op.tags.filter(t => !(t.k === "tag" && ["k", "K", "kf", "ko", "kt"].includes(t.n))),
  })));
  if (units && kind) {
    writeLaneAss(seg, lang, { ...lane, inline: withKOps(plain, lane?.inline, units, seg.t0, seg.t1, kind) });
    if (lang === "ja") delete seg.k;
    return;
  }
  if (hasKTags(lane?.inline)) writeLaneAss(seg, lang, { ...lane, inline: stripped });
  if (lang === "ja") {
    if (units) seg.k = units;
    else delete seg.k;
  }
}

export interface KaraokeSummary {
  ti: Ti;
  name: string;
  /** 有字、能参与逐字的句子 */
  total: number;
  ok: number;
  stale: number;
  /** 还能从中间产物读出 K 轴的句子（含要覆盖掉的失效 K 轴）；只有原文有 */
  readable: number;
  /** 写成 `\k` 标签的句子 */
  tagged: number;
}

export function karaokeSummary(ti: Ti, lang: Lang = "ja"): KaraokeSummary {
  const summary: KaraokeSummary = { ti, name: trackName(ti), total: 0, ok: 0, stale: 0, readable: 0, tagged: 0 };
  for (const seg of segsOf(ti)) {
    if (!karaokeGlyphs(seg[lang]).length) continue;
    summary.total++;
    const state = karaokeStateOf(seg, lang);
    if (state === "ok") summary.ok++;
    else if (state === "stale") summary.stale++;
    if (kModeOf(seg, lang)) summary.tagged++;
    if (lang === "ja" && state !== "ok" && canReadKaraoke(seg)) summary.readable++;
  }
  return summary;
}

/** 编辑器里能挂 K 轴的轨：默认轨 + 每条自定义轨 */
export const karaokeTracks = (): Ti[] => [-1, ...docStore.get().tracks.map((_, index) => index)];

const commit = () => { bumpDoc(); syncSubs(); markDirty(); };

interface ApplyResult { applied: number; skipped: number }

function applyAll(next: Map<Seg, KaraokeUnit[] | null>, lang: Lang, mode?: KMode) {
  pushHistory();
  for (const [seg, units] of next) writeK(seg, lang, units, mode === undefined ? kModeOf(seg, lang) : mode);
  commit();
}

/**
 * 从中间产物（stable.json 的词级时间戳，投影时已挂在句上）读逐字时间，只有原文有。
 * overwrite=false 时只补没有 K 轴的句子，已经手动调过的那些不动。
 */
export function readKaraokeFromWords(ti: Ti, overwrite: boolean): ApplyResult {
  const next = new Map<Seg, KaraokeUnit[]>();
  let skipped = 0;                       // 想读但读不出来的句子；已经就绪的不算在内
  for (const seg of segsOf(ti)) {
    if (!karaokeGlyphs(seg.ja).length) continue;
    if (!overwrite && karaokeStateOf(seg) === "ok") continue;
    const units = karaokeFromWords(seg.ja, seg.t0, seg.t1, normalizeWords(seg.words));
    if (units) next.set(seg, units);
    else skipped++;
  }
  if (!next.size) return { applied: 0, skipped };
  applyAll(next, "ja");
  return { applied: next.size, skipped };
}

/** 按字数均分整句：没有词级时间戳的句子的兜底，也是「重置这条轨」的入口 */
export function spreadKaraokeEvenly(ti: Ti, onlyMissing: boolean, lang: Lang = "ja"): ApplyResult {
  const next = new Map<Seg, KaraokeUnit[]>();
  for (const seg of segsOf(ti)) {
    if (!karaokeGlyphs(seg[lang]).length) continue;
    if (onlyMissing && karaokeStateOf(seg, lang) === "ok") continue;
    next.set(seg, karaokeFromDuration(seg[lang], seg.t0, seg.t1));
  }
  if (!next.size) return { applied: 0, skipped: 0 };
  applyAll(next, lang);
  return { applied: next.size, skipped: 0 };
}

export function clearKaraoke(ti: Ti, lang: Lang = "ja"): number {
  const segs = segsOf(ti).filter(seg => laneK(seg, lang)?.length);
  if (!segs.length) return 0;
  applyAll(new Map(segs.map(seg => [seg, null])), lang);
  return segs.length;
}

/**
 * 整条轨的 K 轴改成写成 `\k` 标签（哪一种），或者不写进字幕（只给逐字特效用，原文才有）。
 * 返回改了几句。
 */
export function setKaraokeMode(ti: Ti, lang: Lang, mode: KMode): number {
  const next = new Map<Seg, KaraokeUnit[]>();
  for (const seg of segsOf(ti)) {
    const units = laneK(seg, lang);
    if (!units?.length || kModeOf(seg, lang) === mode) continue;
    next.set(seg, units);
  }
  if (!next.size) return 0;
  applyAll(next, lang, mode);
  return next.size;
}

/** 单句：原文重新从中间产物读，读不到（或是译文）就按字数均分 */
export function resetKaraokeOf(seg: Seg, lang: Lang = "ja"): boolean {
  const text = seg[lang];
  if (!karaokeGlyphs(text).length) return false;
  const units = (lang === "ja" ? karaokeFromWords(text, seg.t0, seg.t1, normalizeWords(seg.words)) : null)
    ?? karaokeFromDuration(text, seg.t0, seg.t1);
  pushHistory();
  writeK(seg, lang, units);
  commit();
  return true;
}

/** 单句的 K 轴换成 `units`（拖音节边界、拆音节）。history=false 用在拖动中途：起拖时已经推过一步 */
export function setKaraokeOf(seg: Seg, lang: Lang, units: KaraokeUnit[], history = true) {
  if (history) pushHistory();
  writeK(seg, lang, units);
  commit();
}
