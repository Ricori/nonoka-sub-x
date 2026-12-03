import { useEffect, useMemo, useState } from 'react';
import { DEFAULT_EFFECT_TRACK_ID } from '../../subtitles/effects';
import { lintDocument, type LintIssue, type LintKind } from '../../subtitles/lint';
import { fontsMissing, getStyleSheet } from '../ass';
import { docSource, usedFonts } from '../lib/assBuild';
import { seek } from '../lib/playback';
import { docStore, laneNames, segsOf, trackName } from '../store/docStore';
import { select, setActiveTrack } from '../store/selectionStore';
import { fmtView } from '../store/viewStore';

const KIND_LABEL: Record<LintKind, string> = {
  "time": "时间",
  "k-text": "K 轴",
  "k-long": "K 轴",
  "style": "样式",
  "off-canvas": "位置",
  "raw-tag": "标签",
  "no-fx": "特效",
};

/** Rows shown at once: a long list is a sign to fix the cause, not to scroll */
const MAX_ROWS = 300;

const tiOf = (trackId: string): number => trackId === DEFAULT_EFFECT_TRACK_ID ? -1
  : docStore.get().tracks.findIndex((track, index) => (track.id || `track-${index + 1}`) === trackId);

function jump(issue: LintIssue) {
  const ti = tiOf(issue.trackId);
  if (ti < -1) return;
  setActiveTrack(ti, { silent: true });
  const i = segsOf(ti).indexOf(issue.seg);
  if (i >= 0) select(i, { scroll: true });
  seek(issue.seg.t0 + 0.01);
}

/** 右栏「检查」页：会显示得不对、或者只能原样保留的地方，点一条跳过去 */
export function SideCheckPanel() {
  const version = docStore.use(state => state.version);
  const [showInfo, setShowInfo] = useState(true);
  const [missing, setMissing] = useState<string[]>([]);

  const issues = useMemo(() => lintDocument(docSource(), getStyleSheet())
    .sort((a, b) => a.seg.t0 - b.seg.t0), [version]);
  useEffect(() => {
    let live = true;
    void fontsMissing([...usedFonts()]).then(list => { if (live) setMissing(list); });
    return () => { live = false; };
  }, [version]);

  const warns = issues.filter(issue => issue.level === "warn").length;
  const shown = showInfo ? issues : issues.filter(issue => issue.level === "warn");
  const names = laneNames();
  return <div className="side-page side-check-page">
    <div className="side-head">
      <span className="chk-sum">{warns || missing.length
        ? `${warns + missing.length} 处要改` : "没有要改的"}{issues.length - warns ? `，${issues.length - warns} 条提示` : ""}</span>
      <label className="side-head-meta chk-toggle">
        <input type="checkbox" checked={showInfo} onChange={event => setShowInfo(event.target.checked)} />显示提示
      </label>
    </div>
    <div className="side-panel chk-list">
      {missing.length > 0 && <div className="chk-row warn static">
        <span className="chk-kind">字体</span>
        <span className="chk-msg">系统里没装：{missing.join("、")}。预览和导出会用别的字体</span>
      </div>}
      {shown.slice(0, MAX_ROWS).map((issue, index) => (
        <button type="button" key={index} className={"chk-row " + issue.level} onClick={() => jump(issue)}
          title="跳到这一句">
          <span className="chk-kind">{KIND_LABEL[issue.kind]}</span>
          <span className="chk-where">{fmtView(issue.seg.t0)} · {trackName(tiOf(issue.trackId))} · {names[issue.lang]}</span>
          <span className="chk-msg">{issue.message}</span>
        </button>
      ))}
      {shown.length > MAX_ROWS && <div className="chk-more">还有 {shown.length - MAX_ROWS} 条没列出</div>}
      {!shown.length && !missing.length && <div className="chk-empty">都没问题</div>}
    </div>
  </div>;
}
