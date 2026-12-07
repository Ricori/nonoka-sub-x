import { useEffect, useRef } from 'react';
import { shallowEqual } from '../../home/lib/createStore';
import {
  PAD_Y, ROW_MAX, ROW_MIN, RULER_H0, SB, SPECTRUM_ROW_H0, VIDEO_ROW_MAX, VIDEO_ROW_MIN, WAVE_ROW_MAX,
} from '../constants';
import { toggleDefaultHidden, toggleTrackHidden } from '../lib/edits';
import { applyRowHeight, rowDisplayH } from '../lib/rows';
import { effGain, effSpectrumGain, setAudioGain, stepAudioGain } from '../lib/wave';
import { splitHandler } from '../lib/split';
import { docStore, laneNames, laneTint, trackName } from '../store/docStore';
import { layoutStore, saveLayout, setRowH } from '../store/layoutStore';
import { selStore, setActiveTrack } from '../store/selectionStore';
import { openTrackPop } from '../store/uiStore';
import { viewStore } from '../store/viewStore';
import { vselStore } from '../store/vselStore';
import { toggleFocus } from '../lib/videoEdit';
import type { Lang, RowSpec, Ti } from '../types';

const EyeIcon = ({ off }: { off: boolean }) => (
  <svg width="12" height="12" viewBox="0 0 13 13" fill="none" stroke="currentColor" strokeWidth="1.3">
    <path d="M1 6.5S3 2.5 6.5 2.5 12 6.5 12 6.5 10 10.5 6.5 10.5 1 6.5 1 6.5Z" />
    {off ? <path d="M2 11 11 2" /> : <circle cx="6.5" cy="6.5" r="1.7" />}
  </svg>
);

const GearIcon = () => (
  <svg width="12" height="12" viewBox="0 0 13 13" fill="none" stroke="currentColor" strokeWidth="1.3">
    <circle cx="6.5" cy="6.5" r="2" />
    <path d="M6.5 1v1.8M6.5 10.2V12M1 6.5h1.8M10.2 6.5H12M2.6 2.6l1.3 1.3M9.1 9.1l1.3 1.3M10.4 2.6 9.1 3.9M3.9 9.1l-1.3 1.3" />
  </svg>
);

const FilmIcon = () => (
  <svg className="kind" width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" strokeWidth="1.2">
    <rect x="1" y="2" width="11" height="9" rx="1.5" />
    <path d="M3.8 2v9M9.2 2v9M1 6.5h2.8M9.2 6.5H12" />
  </svg>
);

const SoundIcon = () => (
  <svg className="kind" width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor"
    strokeWidth="1.3" strokeLinecap="round">
    <path d="M1.5 5.5v2M4 3.5v6M6.5 1.5v10M9 4v5M11.5 5.5v2" />
  </svg>
);

const GainIcon = () => (
  <svg width="7" height="10" viewBox="0 0 7 10" fill="none" stroke="currentColor" strokeWidth="1.2"
    strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.5 1v8M1.5 3l2-2 2 2M1.5 7l2 2 2-2" />
  </svg>
);

/**
 * 波形增益按钮：点击在预设倍率间循环（自动 → 1× → … → 24× → 自动）；
 * 滚轮上下一档；右键 / Alt+点击回自动。只影响显示，不改音频。
 */
function GainButton() {
  const spectrum = layoutStore.use(s => s.audioView === "spectrum");
  const gain = layoutStore.use(s => s.audioView === "spectrum" ? s.spectrumGain : s.waveGain);
  docStore.use(s => s.peaks);   // 自动档的实际倍率要等 peaks 到手才算得出
  const ref = useRef<HTMLButtonElement>(null);
  const auto = gain === 0;
  const g = spectrum ? effSpectrumGain() : effGain();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      stepAudioGain(e.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <button ref={ref} className={"lbtn chip gain" + (auto ? "" : " on")} id="wave-gain"
      title={`${spectrum ? "频谱亮度" : "波形显示增益"} ${auto ? "自动（当前约 " + g.toFixed(1) + "×）" : g + "×"}`
        + "：点击切换倍率，滚轮微调，右键回自动（只影响显示，不改音频）"}
      onClick={e => { if (e.altKey) setAudioGain(0); else stepAudioGain(1); }}
      onContextMenu={e => { e.preventDefault(); setAudioGain(0); }}>
      <GainIcon />{auto ? "自动" : (Number.isInteger(g) ? g + "×" : g.toFixed(1) + "×")}
    </button>
  );
}

function AudioViewButton() {
  const mode = layoutStore.use(s => s.audioView);
  const toggle = () => {
    const next = mode === "wave" ? "spectrum" : "wave";
    layoutStore.set({ audioView: next });
    if (next === "spectrum" && layoutStore.get().rowH.wave < SPECTRUM_ROW_H0) setRowH("wave", SPECTRUM_ROW_H0);
    saveLayout();
  };
  return <button className="lbtn chip" title="切换波形 / 频谱图" onClick={toggle}>
    {mode === "wave" ? "波形" : "频谱"}
  </button>;
}

/** 一条轨道一组：左边轨道名和设置（整条轨共用），右边每条 lane 一格，各管自己的显示 */
function TrackGroup({ lanes, cur }: { lanes: RowSpec[]; cur: boolean }) {
  const ti: Ti = lanes[0].ti;
  const name = trackName(ti);
  const h = lanes.reduce((sum, r) => sum + rowDisplayH(r), 0);

  return (
    <div className={"lbl-group" + (cur ? " cur" : "") + (h < ROW_MIN ? " slim" : "")}
      style={{ height: h + "px" }} onClick={() => setActiveTrack(ti)}>
      <div className="lbl-head">
        <span className="tname" title={name + "（点击切换列表到此轨道）"}>{name}</span>
        <button className="lbtn gear" title="轨道设置"
          onClick={e => { e.stopPropagation(); openTrackPop(ti, e.currentTarget); }}>
          <GearIcon />
        </button>
      </div>
      <div className="lbl-lanes">
        {lanes.map(r => <LaneCell key={r.key} r={r} />)}
      </div>
    </div>
  );
}

function LaneCell({ r }: { r: RowSpec }) {
  const lang = r.lang as Lang;
  const name = laneNames()[lang];
  return (
    <div className={"lbl-lane" + (r.vis ? "" : " off")} style={{ height: rowDisplayH(r) + "px" }}>
      <i style={{ background: laneTint(r.ti, lang).solid }} />
      <span>{name}</span>
      <button className={"lbtn eye" + (r.vis ? "" : " off")} title={(r.vis ? "隐藏" : "显示") + name}
        onClick={e => {
          e.stopPropagation();
          if (r.ti < 0) toggleDefaultHidden(lang); else toggleTrackHidden(r.ti, lang);
        }}>
        <EyeIcon off={!r.vis} />
      </button>
    </div>
  );
}

/**
 * 轨道名栏。与轨道区共用同一份 rows，两列高度才对得上；纵向滚动由 Timeline 同步
 * scrollTop（原生纵向条关掉了，见 .tl-labels 的 overflow-y:hidden）。
 * 每条「可见」行的底边各放一个行间手柄，拖动只改这一行的高度。
 */
export function TrackLabels({ rows, labelsRef }: {
  rows: RowSpec[]; labelsRef: React.RefObject<HTMLDivElement | null>;
}) {
  const lblW = layoutStore.use(s => s.lblW);
  const curTrack = selStore.use(s => s.curTrack);
  const { edited, focus } = viewStore.use(s => ({ edited: !!s.pieces, focus: s.focus }), shallowEqual);
  // 当前操作对象高亮：点过视频轨就亮视频轨（工具栏「切分」切的是它），否则亮当前字幕轨
  const videoCur = vselStore.use(s => s.videoActive) && !(focus && edited);

  // 分隔线贴在其上方那条可见行的底边（与下一条可见行之间可能夹着隐藏行）
  let acc = RULER_H0;
  const bottoms = rows.map(r => (acc += rowDisplayH(r)));

  // 同一条轨的 lane 在 rows 里总是挨着的，按 ti 收成组；整行折叠的不占位
  const groups: RowSpec[][] = [];
  for (const r of rows) {
    if (r.kind !== "lane" || r.fold) continue;
    const last = groups[groups.length - 1];
    if (last && last[0].ti === r.ti) last.push(r); else groups.push([r]);
  }
  const groupEnds = new Set(groups.map(g => g[g.length - 1]));

  return (
    <div className="tl-labels" id="tl-labels" ref={labelsRef} style={{ width: lblW + "px" }}>
      <div className="lbl ruler-spacer"></div>
      {rows.map(r => r.kind === "video" ? (
        <div className={"lbl video" + (videoCur ? " cur" : "")} key={r.key} style={{ height: rowDisplayH(r) + "px" }}>
          <FilmIcon />
          <span className="tname" title="视频轨：切分、删掉不要的部分，剩下的按顺序拼成成片">视频</span>
          {edited && (
            <button className={"lbtn chip" + (focus ? " on" : "")} title="查看成片：只看剪好的范围，播放跳过删掉的部分"
              onClick={toggleFocus}>成片</button>
          )}
        </div>
      ) : r.kind === "wave" ? (
        <div className="lbl wave" key={r.key} style={{ height: rowDisplayH(r) + "px" }}>
          <SoundIcon />
          <span className="tname">音频</span>
          <AudioViewButton />
          <GainButton />
        </div>
      ) : null)}
      {groups.map(g => <TrackGroup key={g[g.length - 1].key} lanes={g} cur={!videoCur && g[0].ti === curTrack} />)}
      {/* 底部占位：与轨道区横向滚动条等高，保证标签与轨道对齐 */}
      <div className="sb-gutter" id="sb-gutter" style={{ height: (SB + PAD_Y) + "px" }}></div>
      {rows.map((r, i) => r.vis && !r.fold && (
        <div key={r.key + "-h"} title="拖动改这一行的高度"
          className={"row-resize" + (r.kind === "lane" && !groupEnds.has(r) ? " inner" : "")}
          style={{ top: (bottoms[i] - 3) + "px" }}
          onPointerDown={splitHandler(() => r.height, (v0, _dx, dy) =>
            applyRowHeight(r, r.kind === "video"
              ? Math.min(Math.max(v0 + dy, VIDEO_ROW_MIN), VIDEO_ROW_MAX)
              : Math.min(Math.max(v0 + dy, ROW_MIN), r.kind === "wave" ? WAVE_ROW_MAX : ROW_MAX)))} />
      ))}
    </div>
  );
}
