import { segsOf } from '../store/docStore';
import { layoutStore } from '../store/layoutStore';
import { playStore } from '../store/playStore';
import { isFocused, viewStore, xOf } from '../store/viewStore';
import { buildRows } from './rows';
import type { Seg, Ti } from '../types';

/** 离吸附点多少像素以内会被吸过去 */
export const SNAP_PX = 8;

/** 拖结束边时画面停在这一刻：正好在出点上这句已经消失，得往里退一点 */
export const OUT_EDGE_EPS = 0.001;

/** 拖字幕/片段时要不要吸附：工具栏开着，且没按住 Alt（按住 Alt 临时不吸） */
export const snapOn = (ev?: { altKey?: boolean }) => layoutStore.get().snap && !ev?.altKey;

/** 拖播放头时要不要吸附：有自己的开关，同样按住 Alt 临时不吸 */
export const playheadSnapOn = (ev?: { altKey?: boolean }) => layoutStore.get().snapPlayhead && !ev?.altKey;

/** 时间轴上画出来的轨。整条隐藏或折叠的轨不算：吸到看不见的边上只会让人困惑 */
function shownTis(): Ti[] {
  const tis = new Set<Ti>();
  for (const r of buildRows()) if (r.kind === "lane" && r.vis && !r.fold) tis.add(r.ti);
  return [...tis];
}

export interface SnapTargetOpts {
  /** 不当吸附点的句（正在拖的那些） */
  skip?: (s: Seg) => boolean;
  /** 带上播放头。拖播放头自己时得关掉，不然它会被自己吸住拖不动 */
  playhead?: boolean;
  /** 不当吸附点的视频片段（正在拖边的那段） */
  skipPiece?: number;
}

/**
 * 吸附点：时间轴起点、播放头、所有显示中的轨上的字幕入/出点、视频切点。
 * 拖动开始时取一次：拖动中句子在原地改，播放头也可能跟着走（修剪跟随），
 * 每帧重取的话会吸到自己身上。
 */
export function snapTargets(opt: SnapTargetOpts = {}): number[] {
  const v = viewStore.get();
  const out = [v.t0];
  if (opt.playhead !== false) out.push(playStore.get().t);
  for (const ti of shownTis()) {
    for (const s of segsOf(ti)) if (!opt.skip?.(s)) out.push(s.t0, s.t1);
  }
  v.pieces?.forEach((p, i) => { if (i !== opt.skipPiece) out.push(p.t0, p.t1); });
  // 成片视图里删掉的部分宽度为 0：那里的点全叠在拼接处，吸过去就掉进看不见的地方了
  if (isFocused()) {
    const kept = v.pieces!;
    return out.filter(t => kept.some(p => t >= p.t0 - 1e-6 && t <= p.t1 + 1e-6));
  }
  return out;
}

export interface Snapper {
  /** t 附近有吸附点就落到那儿，没有就原样返回 */
  pull(t: number): number;
  /** 一组边（整体平移后的位置）里离吸附点最近的那条要再挪多少才能对上；都够不着就是 0 */
  shift(edges: number[]): number;
}

/**
 * 按屏幕像素比距离：聚焦成片时时间和像素不成比例，按秒比会吸到很远的点上。
 * 吸附点按像素排好序，每次二分找最近的，整组拖几百句也不卡。
 */
export function makeSnapper(targets: number[], px = SNAP_PX): Snapper {
  const pts = targets.filter(Number.isFinite).map(t => ({ t, x: xOf(t) })).sort((a, b) => a.x - b.x);
  const near = (x: number) => {
    let lo = 0, hi = pts.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (pts[m].x < x) lo = m + 1; else hi = m;
    }
    let best: { t: number; d: number } | null = null;
    for (const p of [pts[lo - 1], pts[lo]]) {
      if (!p) continue;
      const d = Math.abs(p.x - x);
      if (d < px && (!best || d < best.d)) best = { t: p.t, d };
    }
    return best;
  };
  return {
    pull(t) { return near(xOf(t))?.t ?? t; },
    shift(edges) {
      let best = 0, bestD = Infinity;
      for (const e of edges) {
        const n = near(xOf(e));
        if (n && n.d < bestD) { bestD = n.d; best = n.t - e; }
      }
      return best;
    },
  };
}
