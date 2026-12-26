import { shallowEqual } from "../../common/createStore.ts";
import { setUserRate } from "../lib/playback.ts";
import { aegCommandState, aegCommandStore, executeAegCommand } from "../aegCommands.ts";
import { playStore } from "../store/playStore.ts";
import { viewStore } from "../store/viewStore.ts";

const RATES = [0.5, 0.75, 1, 1.5];

function formatTime(seconds: number) {
  const centiseconds = Math.max(0, Math.floor(seconds * 100));
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor(centiseconds % 360000 / 6000);
  const wholeSeconds = Math.floor(centiseconds % 6000 / 100);
  const fraction = String(centiseconds % 100).padStart(2, "0");
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(wholeSeconds).padStart(2, "0")}.${fraction}`;
}

function PlayPauseIcon({ playing }: { playing: boolean }) {
  return <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
    {playing ? <path d="M3 2h3v10H3zM8 2h3v10H8z" /> : <path d="M3.5 2l9 5-9 5z" />}
  </svg>;
}

function PlayCurrentLineIcon() {
  return <svg width="20" height="16" viewBox="0 0 20 16" fill="none" aria-hidden="true">
    <path d="M3 3.75v8.5M17 3.75v8.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    <path d="M6 3.75l8.5 4.25L6 12.25z" fill="currentColor" />
  </svg>;
}

function AutoScrollIcon() {
  return <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M10.8 4.1A4.5 4.5 0 0 0 3.4 5.3" />
    <path d="M3.4 3.1v2.6H6" />
    <path d="M3.2 9.9a4.5 4.5 0 0 0 7.4-1.2" />
    <path d="M10.6 10.9V8.3H8" />
  </svg>;
}

export function Transport() {
  const { t, playing, rate } = playStore.use(state => state, shallowEqual);
  const { t0, t1 } = viewStore.use(state => ({ t0: state.t0, t1: state.t1 }), shallowEqual);
  aegCommandStore.use(state => state.revision);
  const playEnabled = aegCommandState("video/play").enabled;
  const lineEnabled = aegCommandState("video/play/line").enabled;
  const stopEnabled = aegCommandState("video/stop").enabled;
  const subtitleSync = aegCommandState("video/opt/autoscroll");

  return <div className="transport aeg-transport" role="group" aria-label="视频播放与时间控制">
    <button className="tbtn play" id="aeg-btn-play" type="button" disabled={!playEnabled}
      aria-label={playing ? "暂停视频" : "播放视频"} title={playing ? "暂停视频" : "播放视频"}
      onClick={() => executeAegCommand("video/play")}><PlayPauseIcon playing={playing} /></button>
    <button className="tbtn play" id="aeg-btn-play-line" type="button" disabled={!lineEnabled}
      aria-label="播放当前行" title="播放当前行" onClick={() => executeAegCommand("video/play/line")}>
      <PlayCurrentLineIcon />
    </button>
    <button className="tbtn" id="aeg-btn-stop" type="button" disabled={!stopEnabled}
      aria-label="停止视频" title="停止视频" onClick={() => executeAegCommand("video/stop")}>
      <PlayPauseIcon playing />
    </button>
    <button className={`tbtn${subtitleSync.checked ? " on" : ""}`} id="aeg-btn-subtitle-sync" type="button"
      aria-label="选择行时定位视频到字幕开始时间" title="选择行时定位视频到字幕开始时间"
      aria-pressed={subtitleSync.checked} disabled={!subtitleSync.enabled}
      onClick={() => executeAegCommand("video/opt/autoscroll")}>
      <AutoScrollIcon />
    </button>
    <div className="timecode">
      <span id="tc-cur">{formatTime(t - t0)}</span><span className="total"> / <span id="tc-total">{formatTime(t1 - t0)}</span></span>
    </div>
    <div className="spacer" />
    <div className="rate" id="rate">{RATES.map(value => <button key={value} data-r={value}
      className={value === rate ? "on" : undefined} onClick={() => setUserRate(value)}>{value}×</button>)}</div>
  </div>;
}
