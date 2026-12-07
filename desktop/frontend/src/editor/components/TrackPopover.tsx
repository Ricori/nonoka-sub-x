import { useEffect } from 'react';
import { renameTarget } from '../lib/edits';
import { trackIdOf } from '../lib/lineEdit';
import { laneLangsOf } from '../lib/screenTextDoc';
import { docStore, laneNames, trackName } from '../store/docStore';
import { openLaneStyle } from '../store/stageStore';
import { closeTrackPop, modalStore } from '../store/uiStore';

/** 轨道设置弹层：改轨道名，或者去样式页调原文 / 译文的样子 */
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

  const { ti, rect } = pop;
  const tr = ti < 0 ? null : tracks[ti];
  if (ti >= 0 && !tr) return <div className="trk-pop" id="trk-pop" hidden />;

  const name = tr ? (tr.name || "") : (trackMeta?.name || "默认轨");
  const target = tr ? { kind: "track" as const, ti } : { kind: "default" as const };

  return (
    <div className="trk-pop" id="trk-pop" style={{
      left: Math.min(rect.left, window.innerWidth - 236) + "px",
      bottom: (window.innerHeight - rect.top + 6) + "px",
      top: "auto",
    }}>
      <div id="tp-name-wrap">
        <label>轨道名称</label>
        {/* 不能在 onChange 里 trim：受控输入会把刚敲下的空格立刻吃掉，名字里就打不出空格 */}
        <input id="tp-name" spellCheck={false} value={name} placeholder={trackName(ti)}
          onChange={e => renameTarget(e.target.value, target)}
          onBlur={e => renameTarget(e.target.value.trim(), target)} />
      </div>
      <div className="tp-lane">
        {laneLangsOf(tr).map(lang => (
          <button key={lang} type="button" className="side-text-btn" onClick={() => {
            closeTrackPop();
            openLaneStyle(trackIdOf(ti), lang);
          }}>调整{laneNames()[lang]}样式…</button>
        ))}
      </div>
    </div>
  );
}
