import { useEffect } from 'react';
import { renameTarget } from '../lib/edits';
import { trackIdOf } from '../lib/lineEdit';
import { docStore, laneNames } from '../store/docStore';
import { openLaneStyle } from '../store/stageStore';
import { closeTrackPop, modalStore } from '../store/uiStore';

/** 轨道设置弹层：改轨道名，或者去样式页调这一行的样子 */
export function TrackPopover() {
  const pop = modalStore.use(s => s.trkPop);
  docStore.use(s => s.version);   // 改名/换绑后要跟着刷新
  const { tracks, trackMeta } = docStore.get();

  // 点弹层外关闭
  useEffect(() => {
    if (!pop) return;
    const onDown = (e: PointerEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest("#trk-pop") || el?.closest(".lbtn.gear")) return;
      closeTrackPop();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [pop]);

  if (!pop) return <div className="trk-pop" id="trk-pop" hidden />;

  const { target, rect } = pop;
  const isTrack = target.kind === "track";
  const tr = isTrack ? tracks[target.ti] : null;
  if (isTrack && !tr) return <div className="trk-pop" id="trk-pop" hidden />;

  const { lang } = target;
  const name = isTrack ? (tr!.name || "") : (trackMeta?.name || "默认轨");
  const styleTarget = isTrack ? { kind: "track" as const, ti: target.ti } : { kind: "default" as const };

  return (
    <div className="trk-pop" id="trk-pop" style={{
      left: Math.min(rect.left, window.innerWidth - 236) + "px",
      bottom: (window.innerHeight - rect.top + 6) + "px",
      top: "auto",
    }}>
      <div id="tp-name-wrap">
        <label>轨道名称</label>
        {/* 不能在 onChange 里 trim：受控输入会把刚敲下的空格立刻吃掉，名字里就打不出空格 */}
        <input id="tp-name" spellCheck={false} value={name}
          onChange={e => renameTarget(e.target.value, styleTarget)}
          onBlur={e => renameTarget(e.target.value.trim(), styleTarget)} />
      </div>
      <div className="tp-lane">
        <button type="button" className="side-text-btn" onClick={() => {
          closeTrackPop();
          openLaneStyle(trackIdOf(isTrack ? target.ti : -1), lang);
        }}>调整{laneNames()[lang]}样式…</button>
      </div>
    </div>
  );
}
