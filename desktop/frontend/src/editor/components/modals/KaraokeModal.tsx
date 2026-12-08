import { useEffect, useMemo, useRef, useState } from 'react';
import { karaokeFromDuration, karaokeGlyphs, unitGlyphs } from '../../../subtitles/karaoke.ts';
import { laneK } from '../../../subtitles/ass/karaokeTags.ts';
import {
  clearKaraoke, karaokeStateOf, karaokeSummary, karaokeTracks, kModeOf,
  readKaraokeFromWords, resetKaraokeOf, setKaraokeMode, setKaraokeOf, spreadKaraokeEvenly, type KMode,
} from '../../lib/karaoke';
import { redo, undo } from '../../lib/history';
import { seek } from '../../lib/playback';
import { commandOf } from '../../lib/shortcuts';
import { effGain, waveAmp } from '../../lib/wave';
import { docStore, laneNames, segsOf } from '../../store/docStore';
import { modalStore, toast } from '../../store/uiStore';
import type { KaraokeUnit, Lang, Seg, Ti } from '../../types';

// K 轴面板：逐字特效（「K轴逐字粒子」）按它决定每个字什么时候唱到；写成 \k 标签时，
// 导出的字幕里也有卡拉 OK 效果。原文和译文各有一条 K 轴。

const ms = (seconds: number) => Math.round(seconds * 1000);

const STATE_LABEL = { ok: "已有", stale: "字已改", none: "无" } as const;

const MODES: { value: KMode; label: string; title: string }[] = [
  { value: null, label: "不写进字幕", title: "K 轴只给逐字特效用，字幕里没有卡拉 OK 效果" },
  { value: "k", label: "\\k", title: "唱到的字一下子变成主要颜色；没唱到的是次要颜色" },
  { value: "kf", label: "\\kf", title: "唱到的字从左到右填上主要颜色" },
  { value: "K", label: "\\K", title: "同 \\kf（大写写法）：从左到右填上主要颜色" },
  { value: "ko", label: "\\ko", title: "唱到时描边出现" },
];

/** The line's waveform, drawn once at a fixed resolution and stretched to the strip */
function Wave({ t0, t1 }: { t0: number; t1: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const peaks = docStore.use(state => state.peaks);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const W = 600, H = 48;
    canvas.width = W; canvas.height = H;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "rgba(139,147,165,0.5)";
    const gain = effGain();
    for (let x = 0; x < W; x++) {
      const a = Math.min(1, waveAmp(t0 + (t1 - t0) * x / W) * gain) * (H / 2 - 2);
      ctx.fillRect(x, H / 2 - Math.max(a, 0.5), 1, Math.max(a * 2, 1));
    }
  }, [t0, t1, peaks]);
  return <canvas ref={ref} className="kx-wave" />;
}

/**
 * One line's K axis on its waveform: a box per syllable. Drag a syllable's right edge to move
 * the boundary (the next syllable starts there too); double-click a syllable of several glyphs
 * to split it into single glyphs, a single glyph to merge it with the next one.
 */
function KaraokeStrip({ seg, lang, units }: { seg: Seg; lang: Lang; units: KaraokeUnit[] }) {
  const strip = useRef<HTMLDivElement>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { cleanupRef.current?.(); }, []);
  const span = Math.max(0.01, seg.t1 - seg.t0);
  const pct = (t: number) => ((t - seg.t0) / span) * 100;

  const drag = (index: number, event: React.PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
    cleanupRef.current?.();
    const box = strip.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return;
    const base = units.map(u => ({ ...u }));
    const joined = index + 1 < base.length && Math.abs(base[index + 1].t0 - base[index].t1) < 0.005;
    const lo = base[index].t0;
    const hi = Math.max(lo, index + 1 < base.length ? base[index + 1].t1 : seg.t1);
    let first = true;
    const move = (e: PointerEvent) => {
      const t = Math.min(hi, Math.max(lo, seg.t0 + ((e.clientX - box.left) / box.width) * span));
      const next = base.map(u => ({ ...u }));
      next[index].t1 = t;
      if (joined) next[index + 1].t0 = t;
      else if (index + 1 < next.length && next[index + 1].t0 < t) next[index + 1].t0 = t;
      setKaraokeOf(seg, lang, next, first);
      first = false;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      cleanupRef.current = null;
    };
    cleanupRef.current = up;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const splitOrMerge = (index: number) => {
    const unit = units[index];
    if (unitGlyphs(unit) > 1) {
      const parts = karaokeFromDuration(unit.text, unit.t0, unit.t1);
      setKaraokeOf(seg, lang, [...units.slice(0, index), ...parts, ...units.slice(index + 1)]);
    } else if (index + 1 < units.length) {
      const next = units[index + 1];
      const merged = { t0: unit.t0, t1: next.t1, text: unit.text + next.text };
      setKaraokeOf(seg, lang, [...units.slice(0, index), merged, ...units.slice(index + 2)]);
    }
  };

  return <div className="kx-strip" ref={strip}>
    <Wave t0={seg.t0} t1={seg.t1} />
    {units.map((unit, index) => (
      <div key={index} className={"kx-syl" + (unitGlyphs(unit) ? "" : " gap")}
        style={{ left: pct(unit.t0) + "%", width: Math.max(0, pct(unit.t1) - pct(unit.t0)) + "%" }}
        title={`${unit.t0.toFixed(2)}s → ${unit.t1.toFixed(2)}s · ${ms(unit.t1 - unit.t0)}ms`
          + (unitGlyphs(unit) > 1 ? "\n双击拆成单字" : index + 1 < units.length ? "\n双击和后一个合并" : "")}
        onClick={() => seek(unit.t0)}
        onDoubleClick={() => splitOrMerge(index)}>
        <b>{unit.text.trim() || "·"}</b>
        <i>{ms(unit.t1 - unit.t0)}</i>
        <span className="kx-edge" title="拖动改这个音节的结束时间"
          onClick={event => event.stopPropagation()}
          onDoubleClick={event => event.stopPropagation()}
          onPointerDown={event => drag(index, event)} />
      </div>
    ))}
  </div>;
}

function KaraokeRow({ seg, lang, index }: { seg: Seg; lang: Lang; index: number }) {
  const [open, setOpen] = useState(false);
  const state = karaokeStateOf(seg, lang);
  const units = laneK(seg, lang);
  const glyphs = karaokeGlyphs(seg[lang]);
  return <div className={`kx-row kx-${state}`}>
    <button className="kx-row-head" onClick={() => setOpen(value => !value)}>
      <span className="kx-no">{index + 1}</span>
      <span className="kx-time">{seg.t0.toFixed(2)}</span>
      <span className="kx-text">{seg[lang]}</span>
      <span className="kx-state">
        {STATE_LABEL[state]}{state === "ok" ? ` · ${units!.length} 段 / ${glyphs.length} 字` : ""}
        {state === "ok" && kModeOf(seg, lang) ? ` · \\${kModeOf(seg, lang)}` : ""}
      </span>
    </button>
    {open && <div className="kx-detail">
      {state === "ok" ? <KaraokeStrip seg={seg} lang={lang} units={units!} /> : <p className="kx-detail-hint">
        {state === "stale"
          ? "这句的 K 轴是按改动前的字切的，字数对不上，逐字特效会忽略它。"
          : "这句还没有 K 轴，逐字特效会按字数均分整句时长。"}
      </p>}
      <button className="btn kx-reset" onClick={() => {
        if (resetKaraokeOf(seg, lang)) toast("已重新生成这句的 K 轴");
      }}>重新生成这句</button>
    </div>}
  </div>;
}

export function KaraokeModal() {
  const open = modalStore.use(state => state.karaokeOpen);
  const version = docStore.use(state => state.version);
  const [ti, setTi] = useState<Ti>(-1);
  const [lang, setLang] = useState<Lang>("ja");
  const [onlyMissing, setOnlyMissing] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  // 焦点进弹窗，Esc 和撤销才收得到
  useEffect(() => { if (open) box.current?.focus(); }, [open]);

  // 统计要扫全部句子，别放在渲染里按需算：轨道下拉每次重绘都会把整份文档过一遍
  const summaries = useMemo(() => karaokeTracks().map(item => karaokeSummary(item, lang)), [version, lang]);
  const active = summaries.some(item => item.ti === ti) ? ti : -1;
  const summary = summaries.find(item => item.ti === active) ?? summaries[0];
  const segs = useMemo(() => segsOf(active).filter(seg => karaokeGlyphs(seg[lang]).length), [active, version, lang]);
  // The way this track's K axes are written: one mode, or "" when the lines differ
  const mode = useMemo(() => {
    const modes = new Set(segs.filter(seg => laneK(seg, lang)?.length).map(seg => kModeOf(seg, lang)));
    return modes.size === 1 ? [...modes][0] : modes.size ? "" : (lang === "zh" ? "k" : null);
  }, [segs, lang, version]);

  if (!open) return <div className="modal" hidden />;
  const close = () => modalStore.set({ karaokeOpen: false });
  const names = laneNames();

  const read = () => {
    const { applied, skipped } = readKaraokeFromWords(active, !onlyMissing);
    if (!applied) toast(skipped ? "这条轨的句子都没有可用的词级时间戳" : "没有需要更新的句子");
    else toast(`已从中间产物读出 ${applied} 句的逐字时间` + (skipped ? `，另有 ${skipped} 句没有词级时间戳` : ""),
      false, null, undefined, true);
  };
  const spread = () => {
    const { applied } = spreadKaraokeEvenly(active, onlyMissing, lang);
    toast(applied ? `已按字数均分 ${applied} 句` : "没有需要更新的句子");
  };
  const clear = () => {
    const cleared = clearKaraoke(active, lang);
    toast(cleared ? `已清除 ${cleared} 句的 K 轴` : "这条轨没有 K 轴");
  };
  const pickMode = (value: string) => {
    const next: KMode = value === "none" ? null : value as KMode;
    const changed = setKaraokeMode(active, lang, next);
    toast(changed ? `已改 ${changed} 句` : "没有需要改的句子");
  };

  return <div className="modal kx-modal" onMouseDown={event => {
    if (event.target === event.currentTarget) close();
  }} onKeyDown={event => {
    const command = commandOf(event);
    if (event.key === "Escape") { event.preventDefault(); close(); }
    else if (command === "undo") { event.preventDefault(); undo(); }
    else if (command === "redo") { event.preventDefault(); redo(); }
    if (command !== "save") event.stopPropagation();
  }}>
    <div className="box kx-box" ref={box} tabIndex={-1}>
      <button className="x-close" title="关闭" onClick={close}>✕</button>
      <div className="fx-heading">
        <div><h3>K 轴（逐字时间）</h3>
          <p>逐字特效按 K 轴决定每个字什么时候唱到。写成 \k 标签时，导出的字幕里也有卡拉 OK 效果。</p></div>
      </div>

      <div className="kx-bar">
        <label>轨道
          <select value={active} onChange={event => setTi(Number(event.target.value))}>
            {summaries.map(item => <option key={item.ti} value={item.ti}>{item.name}</option>)}
          </select>
        </label>
        <label>行
          <select value={lang} onChange={event => setLang(event.target.value as Lang)}>
            <option value="ja">{names.ja}</option>
            <option value="zh">{names.zh}</option>
          </select>
        </label>
        <label title="K 轴怎样写进字幕；改了会作用到这条轨所有有 K 轴的句子">写进字幕
          <select value={mode === null ? "none" : mode} onChange={event => pickMode(event.target.value)}>
            {mode === "" && <option value="">（各句不同）</option>}
            {MODES.filter(m => lang === "ja" || m.value !== null).map(m => (
              <option key={m.label} value={m.value ?? "none"} title={m.title}>{m.label}</option>
            ))}
          </select>
        </label>
        <label className="kx-check">
          <input type="checkbox" checked={onlyMissing}
            onChange={event => setOnlyMissing(event.target.checked)} />
          只处理还没有 K 轴的句子
        </label>
        <span className="kx-spacer" />
        {lang === "ja" && <button className="btn primary" onClick={read}>自动 K 轴</button>}
        <button className="btn" onClick={spread}>按字数均分</button>
        <button className="btn danger" onClick={clear}>清除本轨 K 轴</button>
      </div>

      <div className="kx-stats">
        <b>{summary.ok}</b> / {summary.total} 句已有可用 K 轴
        {summary.stale > 0 && <em> · {summary.stale} 句字改过已失效</em>}
        {summary.readable > 0 && <em> · {summary.readable} 句可从中间产物读取</em>}
        {lang === "ja" && summary.readable === 0 && summary.ok < summary.total
          && <em> · 其余句子没有词级时间戳，只能按字数均分</em>}
        {lang === "zh" && <em> · 译文的 K 轴写成 \k 标签，没唱到的字用样式的次要颜色</em>}
      </div>

      <div className="kx-list">
        {segs.length
          ? segs.map((seg, index) => <KaraokeRow key={index} seg={seg} lang={lang} index={index} />)
          : <p className="kx-empty">这条轨的这一行没有字。</p>}
      </div>

      <div className="fx-foot">
        <span>点音节跳到那里；拖音节右边缘改时间；双击拆开或合并。</span>
        <button className="btn primary" onClick={close}>完成</button>
      </div>
    </div>
  </div>;
}
