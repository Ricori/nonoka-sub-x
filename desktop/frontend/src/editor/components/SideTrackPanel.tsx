import { deleteTrack, newTrack, renameTarget, toggleDefaultHidden, toggleTrackHidden } from '../lib/edits';
import { trackIdOf } from '../lib/lineEdit';
import { laneTemplate, templateNames, usedTemplateLabel } from '../lib/styleEdit';
import { docStore, laneNames, segsOf } from '../store/docStore';
import { laneLangsOf } from '../lib/screenTextDoc';
import { selStore, setActiveTrack } from '../store/selectionStore';
import { openLaneStyle } from '../store/stageStore';
import type { Lang } from '../types';
import { PropRow, SideSection } from './ui/fields';

const EyeIcon = ({ off }: { off: boolean }) => <svg viewBox="0 0 16 16" aria-hidden="true">
  <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="2" />
  {off && <path d="m2.5 2.5 11 11" />}
</svg>;

export function SideTrackPanel() {
  docStore.use(state => state.version);
  const curTrack = selStore.use(state => state.curTrack);
  const { tracks, trackMeta } = docStore.get();
  const isDefault = curTrack < 0;
  const track = isDefault ? null : tracks[curTrack];
  const target = isDefault ? { kind: "default" as const } : { kind: "track" as const, ti: curTrack };
  const name = isDefault ? (trackMeta?.name || "默认轨") : (track?.name || `轨道 ${curTrack + 1}`);

  const toggleHidden = (ti: number, lang: Lang) => ti < 0 ? toggleDefaultHidden(lang) : toggleTrackHidden(ti, lang);
  const laneOf = (ti: number, lang: Lang) => ti < 0 ? trackMeta?.[lang] : tracks[ti]?.[lang];
  const names = laneNames();

  return <div className="side-page">
    <div className="side-panel">
      <SideSection title="轨道"
        extra={<button type="button" className="side-text-btn" onClick={() => void newTrack()}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>新建
        </button>}>
        <div className="trk-list" role="listbox" aria-label="轨道列表">
          {[-1, ...tracks.map((_, index) => index)].map(ti => {
            const label = ti < 0 ? (trackMeta?.name || "默认轨") : (tracks[ti]?.name || `轨道 ${ti + 1}`);
            return <div key={ti < 0 ? "default" : tracks[ti].id} role="option" aria-selected={ti === curTrack}
              className={"trk-item" + (ti === curTrack ? " on" : "")}
              onClick={() => setActiveTrack(ti, { silent: true })}>
              <span className="trk-name">{label}</span>
              <span className="trk-count">{segsOf(ti).length} 句</span>
              {laneLangsOf(ti < 0 ? null : tracks[ti]).map(lang => {
                const hidden = !!laneOf(ti, lang)?.hidden;
                return <button key={lang} type="button" className={"trk-eye lang-" + lang + (hidden ? " off" : "")}
                  title={names[lang] + (hidden ? "：已隐藏，点击显示" : "：点击隐藏")}
                  onClick={event => { event.stopPropagation(); toggleHidden(ti, lang); }}>
                  <EyeIcon off={hidden} /><span>{names[lang][0]}</span>
                </button>;
              })}
            </div>;
          })}
        </div>
      </SideSection>

      <SideSection title="基础">
        <PropRow label="名称">
          <input className="sd-input" spellCheck={false} value={name}
            onChange={event => renameTarget(event.target.value, target)}
            onBlur={event => renameTarget(event.target.value.trim(), target)} />
        </PropRow>
        {laneLangsOf(track).map(lang => {
          const { template, adjusted } = laneTemplate(trackIdOf(curTrack), lang);
          return <PropRow key={lang} label={names[lang] + "样式"}>
            <button type="button" className="trk-style" title="去样式页调整"
              onClick={() => openLaneStyle(trackIdOf(curTrack), lang)}>
              <span>{usedTemplateLabel(template)}{adjusted && templateNames().includes(template) ? "（已修改）" : ""}</span>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4" /></svg>
            </button>
          </PropRow>;
        })}
      </SideSection>

      {!isDefault && <div className="sd-foot">
        <button type="button" className="side-text-btn danger wide"
          onClick={() => void deleteTrack(curTrack)}>删除当前轨道</button>
      </div>}
    </div>
  </div>;
}
