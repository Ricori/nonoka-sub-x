import { useState } from 'react';
import { trackIdOf } from '../../lib/lineEdit';
import { isOcrTrack } from '../../lib/screenTextDoc';
import { applyLookTo, trackIndexOf } from '../../lib/styleEdit';
import { docStore, laneNames, orderedTis, trackName } from '../../store/docStore';
import { modalStore, toast } from '../../store/uiStore';
import type { Lang } from '../../types';

/** 「应用到其他轨道」：把一条轨道现在的样子套给勾选的轨道 */
export function ApplyStyleModal() {
  const from = modalStore.use(s => s.applyFrom);
  return from ? <ApplyStyle {...from} /> : null;
}

function ApplyStyle({ trackId, lang }: { trackId: string; lang: Lang }) {
  const { tracks } = docStore.get();
  const others = orderedTis().filter(ti => trackIdOf(ti) !== trackId && !isOcrTrack(tracks[ti]));
  const [ticked, setTicked] = useState(() => new Set(others.map(trackIdOf)));
  const [keepColours, setKeepColours] = useState(false);
  const close = () => modalStore.set({ applyFrom: null });
  const toggle = (id: string) => setTicked(old => {
    const next = new Set(old);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const apply = () => {
    applyLookTo(trackId, lang, [...ticked], keepColours);
    toast(`已应用到 ${ticked.size} 条轨道`);
    close();
  };

  return (
    <div className="modal" id="apply-style-modal" onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
      event.stopPropagation();
    }}>
      <div className="box confirm" role="dialog" aria-modal="true" aria-labelledby="as-title">
        <h3 id="as-title">应用到其他轨道</h3>
        <div className="hint">把「{trackName(trackIndexOf(trackId))}」的{laneNames()[lang]}样式套给：</div>
        {others.length
          ? <div className="as-list">
            {others.map(ti => {
              const id = trackIdOf(ti);
              return <label key={id} className="ask-check">
                <input type="checkbox" checked={ticked.has(id)} onChange={() => toggle(id)} />{trackName(ti)}
              </label>;
            })}
          </div>
          : <div className="hint">没有别的字幕轨道</div>}
        <label className="ask-check as-keep">
          <input type="checkbox" checked={keepColours} onChange={event => setKeepColours(event.target.checked)} />
          保留各自的颜色
        </label>
        <div className="foot">
          <button className="btn" onClick={close}>取消</button>
          <button className="btn primary" autoFocus disabled={!ticked.size} onClick={apply}>应用</button>
        </div>
      </div>
    </div>
  );
}
