import { MIN_DUR } from '../constants';
import { bumpDoc, docStore, laneNames, locateSeg, orderedTis, segsOf, trackName } from '../store/docStore';
import { playStore } from '../store/playStore';
import { markDirty } from '../store/saveStore';
import {
  curSegs, deselect, primaryInTrack, select, selStore, setActiveTrack,
} from '../store/selectionStore';
import { askModal, toast } from '../store/uiStore';
import { listedIdx, viewStore } from '../store/viewStore';
import { pushHistory } from './history';
import { seek } from './playback';
import { withKey } from './shortcuts';
import { syncSubs, syncSubsSoon } from './subtitles';
import { removeEffectsForTrack } from './effects';
import type { Lang, Seg } from '../types';
import { CN_STYLE, ORIGIN_STYLE } from '../../subtitles/styles';
import { cloneCover, clonePos, unionCover } from '../../subtitles/position';
import { carryExtras } from '../../subtitles/segment';
import { mergeLaneAss, setLaneText, splitLaneAss } from '../../subtitles/richText';
import { writeLaneAss } from './lineEdit';
import { dropTrackCopies } from './styleEdit';

/**
 * 改了句子就必须带上 syncSubs：预览是 libass 按整份 ASS 渲染的，只重画当前帧
 * 画的还是旧 track，时间/文本的改动一个都看不见。
 */
export function refreshAll() {
  bumpDoc();
  syncSubs();
}

/** 原文 lane 是否整体折叠（默认轨 + 所有自定义轨都隐藏） */
export function foldJa(): boolean {
  const { trackMeta, tracks } = docStore.get();
  return !!trackMeta?.ja.hidden && tracks.every(tr => tr.ja.hidden);
}

// ── 新建字幕（落在激活轨）───────────────
export function addSegmentAt(tc: number) {
  const arr = curSegs();
  if (arr.some(s => tc >= s.t0 && tc < s.t1)) { toast("此处已有字幕，请在空白处新建"); return; }
  // 新字幕只能落在本轨前后字幕之间的空隙里
  const v = viewStore.get();
  if (v.t1 - tc < MIN_DUR) { toast("已到视频结尾，放不下新字幕"); return; }
  let lo = v.t0, hi = v.t1;
  arr.forEach(s => {
    if (s.t1 <= tc) lo = Math.max(lo, s.t1);
    if (s.t0 >= tc) hi = Math.min(hi, s.t0);
  });
  if (hi - lo < MIN_DUR) { toast("空隙太小，放不下新字幕"); return; }
  const t0 = Math.min(Math.max(tc, lo), hi - MIN_DUR);
  const t1 = Math.min(t0 + 2.0, hi);
  pushHistory();
  const seg: Seg = { t0, t1, ja: "", zh: "" };
  arr.push(seg);
  arr.sort((a, b) => a.t0 - b.t0);
  refreshAll();
  select(arr.indexOf(seg));
  seek(t0 + 0.01);
  markDirty();
  toast("已新建字幕，双击块可编辑文本");
}

// ── 删除字幕（批量、可跨轨）───────────────────────────
export function deleteSegment() {
  const { selSet, sel } = selStore.get();
  if (!selSet.size) return;
  // 每句各自定位所在轨再摘除（用句引用，删一句不影响其余定位）
  const victims = [...selSet];
  const oldSel = sel;
  pushHistory();
  let n = 0;
  victims.forEach(s => {
    const loc = locateSeg(s);
    if (loc) { segsOf(loc.ti).splice(loc.i, 1); n++; }
  });
  if (!n) return;
  // 删完把主选中落回 curTrack 原位附近（列表往上顶）
  const arr = curSegs();
  const next = arr.length ? Math.min(Math.max(oldSel, 0), arr.length - 1) : -1;
  refreshAll();
  if (next >= 0) select(next);
  else deselect();
  markDirty();
  toast(n > 1 ? ("已删除 " + n + " 句") : "已删除 1 句");
}

const SPLIT_PUNCT = "、。，,．.！!？?；;：:…‥";
/** 断句标点后面顺带吃进前半句的收尾字符（后引号、括号、空白） */
const SPLIT_TRAIL = "」』）)】〕”’\"' 　";

/**
 * 在最接近 ratio（0..1，按字数比例）的标点处把文本切成两半；句末标点不算。
 * 一处都切不开就返回 null，调用方两侧都保留整句。
 */
export function splitTextAtPunct(text: string, ratio: number): [string, string] | null {
  const len = text.length;
  let best = -1, bestDist = Infinity;
  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (!SPLIT_PUNCT.includes(ch)) continue;
    // 3.5 / 1,000 之类数字里的点和逗号不是断句
    if ((ch === "." || ch === ",") && /\d/.test(text[i - 1] ?? "") && /\d/.test(text[i + 1] ?? "")) continue;
    let cut = i + 1;
    while (cut < len && (SPLIT_PUNCT.includes(text[cut]) || SPLIT_TRAIL.includes(text[cut]))) cut++;
    if (cut >= len || !text.slice(0, cut).trim() || !text.slice(cut).trim()) continue;
    const dist = Math.abs(cut / len - ratio);
    if (dist < bestDist) { best = cut; bestDist = dist; }
  }
  return best < 0 ? null : [text.slice(0, best).trimEnd(), text.slice(best).trimStart()];
}

/** 原文被切开后 K 轴跟着按字切；切点不落在单元边界上就对不齐，只能丢掉 */
function splitKAt(k: NonNullable<Seg["k"]>, ja: string, head: string, t: number) {
  if (k.map(u => u.text).join("") !== ja) return null;
  let n = 0, i = 0;
  while (i < k.length && n + k[i].text.length <= head.length) n += k[i++].text.length;
  if (n !== head.length) return null;
  const a = k.slice(0, i).map(u => ({ ...u, t1: Math.min(u.t1, t) }));
  const b = k.slice(i).map(u => ({ ...u, t0: Math.max(u.t0, t) }));
  return a.length && b.length ? [a, b] : null;
}

// ── 拆分：原文、译文各自在标点处断开；没有可断的标点就两侧保留整句 ──
export function splitAtPlayhead() {
  const arr = curSegs();
  const { sel } = selStore.get();
  const s = arr[sel];
  if (!s) return;
  const t = playStore.get().t;
  if (t <= s.t0 + MIN_DUR || t >= s.t1 - MIN_DUR) { toast("请把当前位置移到本句中间再拆分"); return; }
  pushHistory();
  const ratio = (t - s.t0) / (s.t1 - s.t0);
  const jaBefore = s.ja;
  const ja = splitTextAtPunct(jaBefore, ratio);
  const zh = splitTextAtPunct(s.zh, ratio);
  const b: Seg = { t0: t, t1: s.t1, ja: ja ? ja[1] : s.ja, zh: zh ? zh[1] : s.zh };
  if (ja) {
    // 原文变了，词级时间戳对不上了；K 轴能按字切开就切，切不开就丢
    const k = s.k && splitKAt(s.k, s.ja, ja[0], t);
    if (k) { s.k = k[0]; b.k = k[1]; } else delete s.k;
    delete s.words;
    s.ja = ja[0];
  } else {
    if (s.words) b.words = s.words.map(w => ({ ...(w as object) }));
    // 两侧都留同一句原文，K 轴也跟着整份留下：字数没变，逐字特效照旧对得上
    if (s.k) b.k = s.k.map(u => ({ ...u }));
  }
  // 拆开的两半都还是这一句：样式、位置和原字框一起带走；后半句是一条新事件，写在原事件后面
  carryExtras(s, b, "copy");
  // 文字被切开的那条 lane，行内标签跟着切：后半句开头补上切点处生效的标签
  const cutText = { ja: ja && [jaBefore, ja] as const, zh: zh && [s.zh, zh] as const };
  for (const lang of ["ja", "zh"] as Lang[]) {
    const lane = s.ass?.[lang];
    const cut = cutText[lang];
    if (!lane || !cut) continue;
    const [whole, [head, tail]] = cut;
    const [h, rest] = splitLaneAss(lane, head.length, whole.length - tail.length);
    writeLaneAss(s, lang, h);
    writeLaneAss(b, lang, rest);
  }
  if (zh) s.zh = zh[0];
  s.t1 = t;
  arr.splice(sel + 1, 0, b);
  refreshAll(); markDirty();
  toast(ja || zh ? "已在当前位置按标点拆分" : "已在当前位置拆分（两侧保留同一句）");
}

// ── 合并：words 双方都有才拼接，否则丢掉 ──
export function mergeNext() {
  const arr = curSegs();
  const { sel } = selStore.get();
  if (sel < 0 || sel >= arr.length - 1) { toast("已是最后一句"); return; }
  pushHistory();
  const a = arr[sel], b = arr[sel + 1];
  // 后一句的行内标签挪到接缝之后；前一句改过字形的话，接缝处先恢复样式。b 那条事件并进 a，不再单独写出
  if (a.ass || b.ass) {
    const merged: NonNullable<Seg["ass"]> = {};
    for (const lang of ["ja", "zh"] as Lang[]) {
      const own = b.style?.[lang];
      const lane = mergeLaneAss(a.ass?.[lang], a[lang], b.ass?.[lang], own && own !== a.style?.[lang] ? own : undefined);
      if (lane) merged[lang] = lane;
    }
    if (merged.ja || merged.zh) a.ass = merged; else delete a.ass;
  }
  a.t1 = b.t1; a.ja += b.ja; a.zh += b.zh;
  if (a.words && b.words) a.words = a.words.concat(b.words);
  else delete a.words;
  // K 轴同理：只有两句都有才拼得出覆盖整句的逐字时间
  if (a.k && b.k) a.k = a.k.concat(b.k);
  else delete a.k;
  if (b.low_conf) a.low_conf = true;
  // Merged on-screen text covers both boxes; the first line keeps its placement
  if (a.cover && b.cover) a.cover = unionCover(a.cover, b.cover);
  else if (b.cover) a.cover = cloneCover(b.cover);
  if (!a.pos && b.pos) a.pos = clonePos(b.pos);
  arr.splice(sel + 1, 1);
  refreshAll(); markDirty();
  toast("已与下一句合并");
}

/** 检查器上的 ±0.1s */
export function nudge(which: "in" | "out", d: number) {
  const arr = curSegs();
  const { sel } = selStore.get();
  const s = arr[sel];
  if (!s) return;
  const v = viewStore.get();
  pushHistory();
  const lo = sel > 0 ? arr[sel - 1].t1 : v.t0;
  const hi = sel < arr.length - 1 ? arr[sel + 1].t0 : v.t1;
  if (which === "in") s.t0 = Math.min(Math.max(s.t0 + d, lo), s.t1 - MIN_DUR);
  else s.t1 = Math.max(Math.min(s.t1 + d, hi), s.t0 + MIN_DUR);
  refreshAll(); markDirty();
}

/** I / O：把入点或出点设到当前位置 */
export function nudgeToPlayhead(which: "in" | "out") {
  const arr = curSegs();
  const { sel } = selStore.get();
  const s = arr[sel];
  if (!s) return;
  const v = viewStore.get();
  const t = playStore.get().t;
  const lo = sel > 0 ? arr[sel - 1].t1 : v.t0;
  const hi = sel < arr.length - 1 ? arr[sel + 1].t0 : v.t1;
  const canIn = which === "in" && t < s.t1 - MIN_DUR && t >= lo;
  const canOut = which === "out" && t > s.t0 + MIN_DUR && t <= hi;
  if (!canIn && !canOut) return;   // 无实际改动就不入撤销栈
  pushHistory();
  if (canIn) s.t0 = t;
  if (canOut) s.t1 = t;
  refreshAll(); markDirty();
}

/** V：选中的每句出点延长 300ms（可跨轨），各自最多到同轨下一句入点（末句到视频结尾） */
export function extendSelected() {
  const { sel, selSet } = selStore.get();
  // 撤销后只剩主选中、selSet 是空的，这时延长主选中那句
  const cur = curSegs()[sel];
  const picked = selSet.size ? selSet : new Set(cur ? [cur] : []);
  if (!picked.size) return;
  const end = viewStore.get().t1;
  const todo: [Seg, number][] = [];
  orderedTis().forEach(ti => segsOf(ti).forEach((s, i, arr) => {
    if (!picked.has(s)) return;
    const t1 = Math.min(s.t1 + 0.3, arr[i + 1]?.t0 ?? end);
    if (t1 > s.t1 + 1e-9) todo.push([s, t1]);
  }));
  const many = picked.size > 1;
  if (!todo.length) { toast(many ? "选中的字幕都无法再延长" : "已顶到下一句，无法再延长"); return; }
  pushHistory();
  todo.forEach(([s, t1]) => { s.t1 = t1; });
  refreshAll(); markDirty();
  if (many) {
    const stuck = picked.size - todo.length;
    toast(`已延长 ${todo.length} 句` + (stuck ? `，${stuck} 句无法再延长` : ""));
  }
}

/**
 * 编辑原文即视为人已审过：低置信标记清除；文本与 words 不再对齐时
 * 拆分逻辑会自动退回按时间比例切，无需在这里丢 words
 */
export function setSegText(lang: Lang, value: string) {
  const { sel } = selStore.get();
  const s = curSegs()[sel];
  if (!s) return;
  setLaneText(s, lang, value);
  if (lang === "ja") delete s.low_conf;
  bumpDoc();
  select(sel, { scroll: false });
  syncSubsSoon();
  markDirty();
}

// 上一句/下一句：聚焦成片时只在成片里还有的句之间走（sel 未定时从头尾起步）
export function gotoPrev() {
  const a = curSegs(), list = listedIdx(a);
  if (!list.length) return;
  const { sel } = selStore.get();
  const before = list.filter(i => i < sel);
  const i = sel < 0 ? list[list.length - 1] : (before.length ? before[before.length - 1] : list[0]);
  select(i); seek(a[i].t0 + 0.01);
}

export function gotoNext() {
  const a = curSegs(), list = listedIdx(a);
  if (!list.length) return;
  const { sel } = selStore.get();
  const i = sel < 0 ? list[0] : (list.find(k => k > sel) ?? list[list.length - 1]);
  select(i); seek(a[i].t0 + 0.01);
}

// ── 轨道显隐 ──────────────────────────────────────────────
export function toggleDefaultHidden(lang: Lang) {
  const tm = docStore.get().trackMeta;
  if (!tm) return;
  tm[lang].hidden = !tm[lang].hidden;
  refreshAll(); markDirty();
}

export function toggleTrackHidden(ti: number, lang: Lang) {
  const tr = docStore.get().tracks[ti];
  if (!tr) return;
  tr[lang].hidden = !tr[lang].hidden;
  refreshAll(); markDirty();
}

/**
 * 一键隐藏所有原文轨
 */
export function toggleFoldJa() {
  const { trackMeta, tracks } = docStore.get();
  if (!trackMeta) return;
  const hide = !foldJa();
  trackMeta.ja.hidden = hide;
  tracks.forEach(tr => { tr.ja.hidden = hide; });
  refreshAll(); markDirty();
  toast(`${hide ? "已隐藏" : "已显示"}所有${laneNames().ja}轨`);
}

// ── 轨道增删（换轨靠时间轴上下拖字幕块，见 useLaneDrag）──────
export async function newTrack() {
  const { tracks } = docStore.get();
  const name = await askModal({
    title: "新建轨道",
    hint: "轨道名称（说话人 / 注释等）",
    value: "轨道 " + (tracks.length + 1),
  });
  if (name == null || !String(name).trim()) return;
  pushHistory();
  // 新轨默认只出译文，原文 lane 先藏着；这样也不会破坏「所有原文 lane 都 hidden」
  // 推导出来的「隐藏原文轨」
  tracks.push({
    id: "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: String(name).trim(),
    ja: { hidden: true, style: ORIGIN_STYLE },
    zh: { hidden: false, style: CN_STYLE },
    hja: 44, hzh: 44, segs: [],
  });
  refreshAll();
  setActiveTrack(tracks.length - 1, { silent: true });
  markDirty();
  toast("已新建轨道「" + String(name).trim() + "」");
}

export async function deleteTrack(ti: number) {
  const tracks = docStore.get().tracks;
  const tr = tracks[ti];
  if (!tr) return;
  const name = trackName(ti);
  const okDel = await askModal({
    title: `删除轨道「${name}」？`,
    hint: `连同它的 ${tr.segs.length} 句字幕一起删除，${withKey("可以撤销", "undo")}。`,
    okLabel: "删除轨道", danger: true,
  });
  if (!okDel || docStore.get().tracks[ti] !== tr) return;   // 取消，或等待期间轨道已变动
  pushHistory();
  removeEffectsForTrack(tr.id);
  tracks.splice(ti, 1);
  dropTrackCopies(tr);
  const { curTrack } = selStore.get();
  if (curTrack === ti) selStore.set({ curTrack: -1, sel: -1 });
  else if (curTrack > ti) selStore.set({ curTrack: curTrack - 1 });
  refreshAll();
  selStore.set({ sel: primaryInTrack() });
  markDirty();
  toast("已删除轨道「" + name + "」");
}

/** 给轨道改名 */
export function renameTarget(name: string, target: { kind: "track"; ti: number } | { kind: "default" }) {
  const d = docStore.get();
  if (target.kind === "track") { if (d.tracks[target.ti]) d.tracks[target.ti].name = name; }
  else if (d.trackMeta) d.trackMeta.name = name;
  bumpDoc(); markDirty();
}
