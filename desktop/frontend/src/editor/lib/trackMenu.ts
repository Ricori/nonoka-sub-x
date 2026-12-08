import { docStore, laneNames, trackName } from '../store/docStore';
import { openLaneStyle } from '../store/stageStore';
import { askModal } from '../store/uiStore';
import type { CtxItem, RowSpec, Ti } from '../types';
import { deleteTrack, renameTarget } from './edits';
import { trackIdOf } from './lineEdit';
import { buildRows, resetRowHeights, resizedRows } from './rows';
import { laneLangsOf } from './screenTextDoc';
import { selectMenuItems } from './selectAll';

async function renameTrack(ti: Ti) {
  const tr = docStore.get().tracks[ti];
  const name = await askModal({ title: "重命名轨道", value: trackName(ti) });
  // 取消，或等待期间轨道已变动
  if (typeof name !== "string" || docStore.get().tracks[ti] !== tr) return;
  renameTarget(name.trim(), ti < 0 ? { kind: "default" } : { kind: "track", ti });
}

/** 恢复高度的两项：`own` 挑出右键的这条轨道占的行 */
export function heightMenuItems(own: (r: RowSpec) => boolean): CtxItem[] {
  const all = buildRows();
  const mine = all.filter(own);
  return [
    { label: "恢复默认高度", disabled: !resizedRows(mine).length, onClick: () => resetRowHeights(mine) },
    { label: "所有轨道恢复默认高度", disabled: !resizedRows(all).length, onClick: () => resetRowHeights(all) },
  ];
}

/** 字幕轨的右键菜单项：轨道名栏和时间轴空白处共用 */
export function trackMenuItems(ti: Ti): CtxItem[] {
  const items: CtxItem[] = [
    ...selectMenuItems(ti),
    "-",
    { label: "重命名轨道", onClick: () => void renameTrack(ti) },
    ...laneLangsOf(ti < 0 ? null : docStore.get().tracks[ti]).map(lang => ({
      label: `调整${laneNames()[lang]}样式`,
      onClick: () => openLaneStyle(trackIdOf(ti), lang),
    })),
    "-",
    ...heightMenuItems(r => r.kind === "lane" && r.ti === ti),
  ];
  // 默认轨不能删
  if (ti >= 0) items.push("-", { label: "删除轨道", danger: true, onClick: () => void deleteTrack(ti) });
  return items;
}
