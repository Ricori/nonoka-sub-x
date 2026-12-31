import { useEffect, useLayoutEffect, useRef } from 'react';
import { shallowEqual } from '../../home/lib/createStore';
import { isActiveVideo, setSubCanvasEl, setVideoEls } from '../lib/media';
import { onStageDoubleClick, onStagePointerDown, shouldSwallowStageClick } from '../lib/stageDrag';
import { fitCanvasToVideo } from '../lib/playRes';
import { StageOverlay } from './StageOverlay';
import { onPauseUI, onPlayUI, resetScrubWarned, setPlaying, isScrubbing } from '../lib/playback';
import {
  attachChosen, cancelTranscode, pickVideoFile, showPlaybackError, showVideoFallback, transcodeToH264, warnNoPicture,
} from '../lib/videoSource';
import { isSmokeMode } from '../session';
import { docStore } from '../store/docStore';
import { saveLayout } from '../store/layoutStore';
import { playStore } from '../store/playStore';
import { relayout, setDuration, syncZoomRange } from '../store/viewStore';
import { videoStore } from '../store/videoStore';
import { fmt } from '../utils';

/** HTMLMediaElement 的 MediaError.code → 给人看的原因 */
const MEDIA_ERRORS: Record<number, string> = {
  1: "读取被中止", 2: "读取视频出错", 3: "解码失败", 4: "格式不受支持",
};
/** 读取、解码出错多半是一时的（显卡被识别任务占满、连接断了一下）：一分钟内先自己重载这么多次 */
const RECOVER_TRIES = 2;
const RECOVER_WINDOW_MS = 60_000;

export function VideoStage() {
  const wrapRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  // 待命的第二个 <video>：成片播放跨拼接点时接力用（见 lib/media.ts）
  const video2Ref = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const vs = videoStore.use(s => s, shallowEqual);
  const { title, peaks } = docStore.use(s => ({ title: s.title, peaks: s.peaks }), shallowEqual);

  useLayoutEffect(() => {
    setVideoEls(videoRef.current, video2Ref.current);
    setSubCanvasEl(canvasRef.current);
    return () => { setVideoEls(null, null); setSubCanvasEl(null); };
  }, []);

  /** 视频舞台按视频真实宽高比适配（metadata 前默认 16:9） */
  const fitStage = () => {
    const wrap = wrapRef.current, stage = stageRef.current, v = videoRef.current;
    if (!wrap || !stage) return;
    const ar = (v?.videoWidth && v?.videoHeight) ? v.videoWidth / v.videoHeight : 16 / 9;
    const W = wrap.clientWidth, H = wrap.clientHeight;
    const w = Math.min(W, H * ar);
    stage.style.width = w + "px";
    stage.style.height = (w / ar) + "px";
  };

  useEffect(() => {
    fitStage();
    const ro = new ResizeObserver(fitStage);
    if (wrapRef.current) ro.observe(wrapRef.current);
    return () => ro.disconnect();
  }, []);

  // ── <video> 事件 ─────────────────────────────────────────────
  // 两个 <video> 都挂同一套监听，但只认前台那个的：待命的那个被 seek、被暂停都是接力的
  // 内部动作，当成播放/暂停的话一对调播放态就乱了
  useEffect(() => {
    const els = [videoRef.current, video2Ref.current].filter((el): el is HTMLVideoElement => !!el);
    const offs = els.map(v => bindVideoEvents(v));
    return () => offs.forEach(off => off());
  }, []);

  function bindVideoEvents(v: HTMLVideoElement) {
    const smoke = isSmokeMode();
    const mine = (fn: () => void) => () => { if (isActiveVideo(v)) fn(); };
    // 出错后正在重载：重载期间的暂停不是用户停的，加载好后回到这里接着放
    let recovering: { t: number; play: boolean } | null = null;
    let tries: number[] = [];

    const onPlay = () => {
      if (isScrubbing()) return;   // 擦洗音起播：不进播放态，播放头由 seek 说了算
      onPlayUI();
    };
    const onPause = () => {
      if (recovering) return;
      // 擦洗中的暂停是跟随逻辑自己的节奏（等播放头追上来），别当成停止播放，
      // 更不能把 t 改成 video.currentTime——播放头是跟着鼠标走的
      if (isScrubbing()) return;
      onPauseUI();
    };
    const onMeta = () => {
      resetScrubWarned();   // 换了视频，擦洗音的提示重新算
      if (!(isFinite(v.duration) && v.duration > 0)) return;
      setDuration(v.duration);
      fitStage();
      fitCanvasToVideo();
      relayout();
      if (syncZoomRange()) saveLayout();   // 时长变了，缩放下限跟着变
      // 画面解不了但声音能解时不会触发 error，只是宽度为 0
      if (!v.videoWidth) void warnNoPicture();
      if (recovering) {
        const { t, play } = recovering;
        recovering = null;
        v.currentTime = Math.min(t, v.duration);
        v.playbackRate = playStore.get().rate;
        if (play) v.play().catch(() => undefined);
      }
      else if (smoke) v.currentTime = Math.min(v.duration * .75, v.duration - .25);
      // 换了源（原片 → 预览代理、转码副本）新 video 从 0 开始：对回播放头，别让画面和播放头错开
      else if (playStore.get().t > 0) v.currentTime = Math.min(playStore.get().t, v.duration);
    };
    const onSeeked = () => {
      if (!smoke) return;
    };
    /** 同一个地址重新拉一遍；一分钟内次数用完了返回 false */
    const reload = (resume: { t: number; play: boolean } | null) => {
      const now = Date.now();
      tries = tries.filter(at => now - at < RECOVER_WINDOW_MS);
      if (tries.length >= RECOVER_TRIES) return false;
      tries.push(now);
      recovering = resume;
      v.load();
      return true;
    };
    const onError = () => {
      if (!v.src) return;   // 还没挂视频，占位卡已经在管了
      const error = v.error;
      const code = error?.code ?? 0;
      console.warn("[video] playback error", code, error?.message || "", isActiveVideo(v) ? "active" : "standby");
      // 待命的那个出错没人看得见：悄悄重载，别等接力时才发现它是坏的
      if (!isActiveVideo(v)) { reload(null); return; }
      if ((code === 2 || code === 3) && reload({ t: playStore.get().t, play: playStore.get().playing })) {
        playStore.set({ playing: false });   // 先停住播放头，别让它跟着重载中的 0 秒跑
        return;
      }
      recovering = null;
      const reason = MEDIA_ERRORS[code] || "未知错误";
      const detail = `（${reason}${error?.message ? "：" + error.message : ""}）`;
      // 纯音频转 H.264 无从谈起，只给改选文件
      if (videoStore.get().audioOnly) {
        showVideoFallback(false, `音频无法播放${detail}，文件可能已损坏或编码不受支持。可以改选其它文件：`);
        videoStore.set({ playError: true });
        return;
      }
      // 本机文件播不出来多半不是文件缺失而是编码问题：Chromium 的 HEVC/H.265 依赖系统
      // 解码器，Win11 要装 HEVC 视频扩展才行。此时缩略图正常（ffmpeg 截的）但 video 报错。
      showPlaybackError(`视频播放出错${detail}，重试后仍不行。若是 HEVC/H.265 编码，需要系统解码器`
        + "（Win11 可装「HEVC 视频扩展」）。也可以转码成 H.264，或改选其它文件：");
    };

    const handlers: [string, () => void][] = [
      ["play", mine(onPlay)], ["pause", mine(onPause)], ["loadedmetadata", mine(onMeta)],
      ["seeked", mine(onSeeked)], ["error", onError],
    ];
    for (const [type, fn] of handlers) v.addEventListener(type, fn);
    return () => { for (const [type, fn] of handlers) v.removeEventListener(type, fn); };
  }

  const durHint = peaks?.duration ? `（时长约 ${fmt(peaks.duration)}）` : "";
  const busyMsg = (pct: string, done: string) =>
    (pct ? `${done} ${pct}，` : "") + "完成后自动开始播放。期间可以照常编辑字幕。";
  const msg = vs.transcoding
    ? busyMsg(vs.transcodePct, "已转码") + "转好的 H.264 副本存入缓存目录。"
    : vs.retrieving
      ? busyMsg(vs.retrievePct, "已取回")
      : (vs.fbMsg || "本地没有该视频，云端也未保留原视频。请选择本地原视频文件：");
  const cardTitle = vs.transcoding ? "正在转码成 H.264"
    : vs.retrieving ? "正在从云端取回视频"
      : vs.playError ? "视频播放出错" : "未加载视频";

  return (
    <div className="stage-wrap" ref={wrapRef}>
      {/* 点中字幕就选中并起拖，点空白处照常播放/暂停。pointerdown 和 click 是两个事件，
          所以用一个标志位吞掉命中后那次 click，stopPropagation 在这里不管用 */}
      <div className="stage" ref={stageRef}
        onPointerDown={event => {
          if (stageRef.current) onStagePointerDown(event, stageRef.current);
        }}
        onClick={event => {
          if (shouldSwallowStageClick(event)) return;
          setPlaying(!playStore.get().playing);
        }}
        onDoubleClick={event => {
          if (stageRef.current) onStageDoubleClick(event, stageRef.current);
        }}>
        <video id="video" ref={videoRef} playsInline preload="auto" src={vs.src || undefined} />
        {/* 待命的只在成片接力时才被 seek：平时别让它跟前台抢着缓冲、解码同一个源 */}
        <video id="video-b" ref={video2Ref} playsInline preload="metadata" muted src={vs.src || undefined} />
        <div className="vid-cache" id="vid-cache" hidden={!vs.badge}>{vs.badge}</div>
        <div className="vid-fallback" id="vid-fallback" hidden={!vs.fallbackOpen}>
          <div className={"vf-card" + (vs.collapsed && !vs.retrieving && !vs.transcoding ? " collapsed" : "")} id="vf-card">
            <div className="vf-full">
              <div className="vf-title" id="vf-title">{cardTitle}</div>
              <div className="vf-msg" id="vf-msg">
                {msg}<br /><span className="vf-name">{title + durHint}</span>
              </div>
              <div className="vf-warn" id="vf-warn" hidden={vs.retrieving || vs.transcoding || !vs.warn}>{vs.warn}</div>
              {/* 取回中没什么可选的，别给按钮；转码中只留取消 */}
              <div className="vf-actions" id="vf-actions" hidden={vs.retrieving}>
                {vs.transcoding ? (
                  <button className="vf-btn" id="vf-tc-cancel" type="button"
                    onClick={cancelTranscode}>取消转码</button>
                ) : (<>
                  <button className="vf-btn primary" id="vf-transcode" type="button" hidden={!vs.canTranscode}
                    onClick={() => void transcodeToH264()}>转码成 H.264</button>
                  <button className={"vf-btn" + (vs.canTranscode ? "" : " primary")} id="vf-pick" type="button"
                    onClick={() => void pickVideoFile()}>选择视频文件</button>
                  <button className="vf-btn" id="vf-use" type="button" hidden={!vs.usePath}
                    onClick={() => { if (vs.usePath) void attachChosen(); }}>仍然使用</button>
                  <button className="vf-btn" id="vf-close" type="button"
                    onClick={() => showVideoFallback(true)}>暂不加载</button>
                </>)}
              </div>
            </div>
            <div className="vf-mini" id="vf-mini" onClick={() => showVideoFallback(false)}>
              {vs.retrieving ? "正在从云端取回视频…"
                : vs.playError ? "视频播放出错 · 点击查看" : "未加载视频 · 点击选择文件"}
            </div>
          </div>
        </div>
        <div className="sub-overlay" id="sub-overlay"><canvas id="sub-canvas" ref={canvasRef} /></div>
        <StageOverlay stageRef={stageRef} />
        <div className="sub-busy" id="sub-busy" hidden={!vs.subBusy}>{vs.subBusy}</div>
      </div>
    </div>
  );
}
