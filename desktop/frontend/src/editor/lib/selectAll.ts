import { orderedTis, segsOf } from '../store/docStore';
import { curSegs, selStore, setActiveTrack } from '../store/selectionStore';
import { listedIdx } from '../store/viewStore';
import type { CtxItem, Seg, Ti } from '../types';
import { buildRows } from './rows';
import { withKey } from './shortcuts';

/** 一条轨里能选的句：成片视图里被整句剪掉的不算 */
function selectable(ti: Ti): Seg[] {
  const arr = segsOf(ti);
  return listedIdx(arr).map(i => arr[i]);
}

/** 所有轨里能选的句；整条隐藏的轨跳过，与框选一致 */
function allSelectable(): Seg[] {
  const shown = new Set(buildRows().filter(r => r.kind === "lane" && r.vis && !r.fold).map(r => r.ti));
  return orderedTis().filter(ti => shown.has(ti)).flatMap(selectable);
}

/** 主选中还在选区里就不动，列表不会跳走 */
function pick(segs: Seg[]) {
  if (!segs.length) return;
  const selSet = new Set(segs);
  const arr = curSegs();
  const cur = arr[selStore.get().sel];
  const sel = cur && selSet.has(cur) ? selStore.get().sel : arr.findIndex(s => selSet.has(s));
  selStore.set({ selSet, preview: null, sel });
}

/** 全选所有轨道的字幕 */
export const selectAllSegs = () => pick(allSelectable());

/** 全选一条轨的字幕，并切到这条轨 */
export function selectTrackSegs(ti: Ti) {
  setActiveTrack(ti, { silent: true });
  pick(selectable(ti));
}

export const selectAllItem = (): CtxItem =>
  ({ label: withKey("全选", "selectAll"), disabled: !allSelectable().length, onClick: selectAllSegs });

/** 字幕轨右键菜单里的两项全选 */
export const selectMenuItems = (ti: Ti): CtxItem[] => [
  selectAllItem(),
  { label: "全选该轨道字幕", disabled: !selectable(ti).length, onClick: () => selectTrackSegs(ti) },
];
