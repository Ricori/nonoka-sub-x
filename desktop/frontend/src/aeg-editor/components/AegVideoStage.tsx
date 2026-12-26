import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Events } from '@wailsio/runtime';
import { shallowEqual } from '../../common/createStore.ts';
import { mediaLibrary } from '../../bridge/library.ts';
import {
  clearAegVideoFrameTimes, clearStalePresentedAegVideoFrame, resetPresentedAegVideoFrameTime,
  setAegVideoFrameIndex,
  restoreAegVideoTimeAfterMetadata, setPresentedAegVideoFrameTime, setSubCanvasEl, setVideoEl,
} from '../lib/media';
import {
  ensureKaraokeTemplaterVideoSizeBaseline, type KaraokeTemplaterVideoSize, type SharedSubtitleDocument,
} from '../../subtitles/sharedDocument.ts';
import { markSubtitlePreviewCanvasMounted, markSubtitlePreviewCanvasUnmounted } from '../lib/subtitlePreviewStartup.ts';
import { disposeAegPlayback, onPauseUI, onPlayUI, resetScrubWarned, setPlaying, isScrubbing } from '../lib/playback.ts';
import { disposeAegAudioOutput } from '../lib/aegAudioOutput.ts';
import {
  attachChosen, cancelTranscode, pickVideoFile, showPlaybackError, showVideoFallback, transcodeToH264,
} from '../lib/videoSource.ts';
import { getVid } from '../session.ts';
import { bumpDoc, docStore } from '../store/docStore.ts';
import { markDirty } from '../store/saveStore.ts';
import { playStore } from '../store/playStore.ts';
import { setDuration } from '../store/viewStore.ts';
import { videoStore } from '../store/videoStore.ts';
import { registerAegCommandHandler } from '../aegCommands.ts';
import { AegVideoSlider } from './AegVideoSlider.tsx';
import {
  aegFrameIndexAtTime, aegFrameTimeAtIndex, aegKeyframeIndices,
  aegLinePlaybackRange, aegStepFrameIndex, aegStepKeyframeIndex, aegVideoFrameWindow, aegVideoLineJumpCommandHandlers,
  aegVideoTransportCommandHandlers,
  type AegLinePlaybackRange, type AegVideoSliderGridKeyEvent,
} from '../aegVideoTransport.ts';
import { seek } from '../lib/playback.ts';
import {
  aegInitialVideoZoom, aegVideoPointToPlayRes, aegVideoSizeAtZoom, aegVideoWheelSteps, aegVideoZoomBySteps,
  type AegPlayRes,
} from '../aegVideoLayout.ts';
import { aegCrossCoordinateText } from '../aegCrossPosition.ts';

interface VideoStageProps {
  onPositionDoubleClick?: (point: AegVideoStagePoint) => void;
  aegPlayRes: AegPlayRes;
  /** Active Aeg ASS Event interval, expressed as absolute seconds. */
  aegPlaybackRange?: { start: number; end: number } | null;
  /** Original-media frame-navigation bounds, expressed as absolute seconds. */
  aegEditingRange?: { start: number; end: number };
  /** Actual active Aeg ASS Event interval for the fixed jump-to-start/end commands. */
  aegJumpRange?: { start: number; end: number } | null;
  /** Forwards VideoSlider navigation keys to the subtitle grid. */
  onForwardGridKey?: (event: AegVideoSliderGridKeyEvent) => void;
  /** Aeg 视图额外展示缩放控制；普通 NNK 舞台保持原有简洁布局。 */
}

type AegFrameData = {
  status: 'idle' | 'loading' | 'cancelling' | 'cancelled' | 'ready' | 'error';
  frameTimes: number[];
  keyframeTimes: number[];
  progress?: { phase: string; done: number };
};

type AegVideoStagePoint = { x: number; y: number; displayWidth: number; displayHeight: number };
type AegCrossPointer = AegVideoStagePoint & { coordinates: string };

const NO_FRAME_TIMES: number[] = [];
const DEFAULT_VIDEO_SIZE = { width: 320, height: 180 };

function videoStagePoint(
  stage: HTMLDivElement,
  video: HTMLVideoElement | null,
  clientX: number,
  clientY: number,
): AegVideoStagePoint | null {
  if (!video?.videoWidth || !video.videoHeight) return null;
  const bounds = stage.getBoundingClientRect();
  const style = window.getComputedStyle(stage);
  const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0;
  const borderRight = Number.parseFloat(style.borderRightWidth) || 0;
  const borderTop = Number.parseFloat(style.borderTopWidth) || 0;
  const borderBottom = Number.parseFloat(style.borderBottomWidth) || 0;
  const displayWidth = bounds.width - borderLeft - borderRight;
  const displayHeight = bounds.height - borderTop - borderBottom;
  const x = clientX - bounds.left - borderLeft;
  const y = clientY - bounds.top - borderTop;
  if (!(displayWidth > 0) || !(displayHeight > 0)
    || x < 0 || x > displayWidth || y < 0 || y > displayHeight) return null;
  return { x, y, displayWidth, displayHeight };
}

function crossPointerAtStage(
  stage: HTMLDivElement | null,
  video: HTMLVideoElement | null,
  clientX: number,
  clientY: number,
  playRes: AegPlayRes,
): AegCrossPointer | null {
  if (!stage) return null;
  const point = videoStagePoint(stage, video, clientX, clientY);
  if (!point) return null;
  const scriptPoint = aegVideoPointToPlayRes(point, {
    width: point.displayWidth, height: point.displayHeight,
  }, playRes);
  return { ...point, coordinates: aegCrossCoordinateText(scriptPoint, point.displayWidth, playRes.x) };
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export function AegVideoStage({ onPositionDoubleClick, aegPlayRes, aegPlaybackRange = null, aegJumpRange = null,
  aegEditingRange = { start: 0, end: Number.MAX_VALUE },
  onForwardGridKey }: VideoStageProps) {
  const aegControls = true;
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const lastPointerClientRef = useRef<{ x: number; y: number } | null>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  const previousSeekFocus = useRef<HTMLElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [crossPointer, setCrossPointer] = useState<AegCrossPointer | null>(null);
  const [sourceSize, setSourceSize] = useState(DEFAULT_VIDEO_SIZE);
  const [mediaReady, setMediaReady] = useState(false);
  const [aegFrameData, setAegFrameData] = useState<AegFrameData>({ status: 'idle', frameTimes: [], keyframeTimes: [] });
  const [frameIndexAttempt, setFrameIndexAttempt] = useState(0);
  const frameIndexDialogRef = useRef<HTMLDialogElement>(null);
  const frameIndexCancelRequestedRef = useRef(false);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const wheelRemainderRef = useRef(0);
  const initialZoomSourceRef = useRef("");
  const vs = videoStore.use(s => s, shallowEqual);
  const hasVideoSource = Boolean(vs.src) && !vs.audioOnly;
  const playing = playStore.use(s => s.playing);
  const { title, peaks } = docStore.use(s => ({ title: s.title, peaks: s.peaks }), shallowEqual);
  const linePlaybackBoundary = useRef<AegLinePlaybackRange | null>(null);
  const linePauseAt = useRef<number | null>(null);
  const [linePlaybackRevision, setLinePlaybackRevision] = useState(0);
  const frameTimes = aegFrameData.status === 'ready' && hasVideoSource ? aegFrameData.frameTimes : NO_FRAME_TIMES;
  const frameWindow = useMemo(() => aegVideoFrameWindow(frameTimes, aegEditingRange),
    [frameTimes, aegEditingRange.start, aegEditingRange.end]);
  const scopedFrameTimes = useMemo(() => frameWindow
    ? frameTimes.slice(frameWindow.startIndex, frameWindow.endIndexExclusive) : NO_FRAME_TIMES,
  [frameTimes, frameWindow]);
  const keyframeIndices = useMemo(() => aegKeyframeIndices(scopedFrameTimes, aegFrameData.keyframeTimes),
    [scopedFrameTimes, aegFrameData.keyframeTimes]);
  const frameIndexDialogOpen = hasVideoSource
    && (aegFrameData.status === 'loading' || aegFrameData.status === 'cancelling');

  useLayoutEffect(() => {
    const dialog = frameIndexDialogRef.current;
    if (!dialog) return;
    if (frameIndexDialogOpen && !dialog.open) dialog.showModal();
    else if (!frameIndexDialogOpen && dialog.open) dialog.close();
  }, [frameIndexDialogOpen]);

  useEffect(() => {
    if (vs.src) return;
    initialZoomSourceRef.current = "";
    setZoom(1);
    setSourceSize(current => current.width === DEFAULT_VIDEO_SIZE.width && current.height === DEFAULT_VIDEO_SIZE.height
      ? current : DEFAULT_VIDEO_SIZE);
  }, [vs.src, vs.sourceRevision]);

  const seekFrame = (index: number) => {
    if (aegControls && (!frameWindow || index < frameWindow.startIndex || index >= frameWindow.endIndexExclusive)) return;
    const time = aegFrameTimeAtIndex(frameTimes, index);
    if (time === null) return;
    const wasPlaying = playStore.get().playing;
    linePlaybackBoundary.current = null;
    linePauseAt.current = null;
    setLinePlaybackRevision(revision => revision + 1);
    seek(time);
    if (wasPlaying) setPlaying(true);
  };
  const seekScopedFrame = (index: number) => {
    if (!frameWindow || index < 0 || index >= scopedFrameTimes.length) return;
    seekFrame(frameWindow.startIndex + index);
  };

  const stepFrame = (direction: -1 | 1) => {
    if (playStore.get().playing || !frameWindow) return;
    const index = aegStepFrameIndex(scopedFrameTimes, playStore.get().t, direction);
    if (index !== null) seekScopedFrame(index);
  };

  const stepKeyframe = (direction: -1 | 1) => {
    if (!frameWindow) return;
    const currentIndex = aegFrameIndexAtTime(scopedFrameTimes, playStore.get().t);
    if (currentIndex === null) return;
    const index = aegStepKeyframeIndex(currentIndex, keyframeIndices, direction, scopedFrameTimes.length);
    if (index !== null) seekScopedFrame(index);
  };

  useEffect(() => {
    if (!aegControls) return;
    const rememberFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || target === sliderRef.current || target.closest('.aeg-video-slider')) return;
      if (target !== document.body && target !== document.documentElement) previousSeekFocus.current = target;
    };
    document.addEventListener('focusin', rememberFocus);
    return () => document.removeEventListener('focusin', rememberFocus);
  }, [aegControls]);

  useEffect(() => {
    if (!aegControls) return;
    const frameTimesReady = hasVideoSource && aegFrameData.status === 'ready' && !!frameWindow;
    const transportHandlers = aegVideoTransportCommandHandlers(
      { mediaReady, frameTimesReady },
      {
        play: () => {
          if (playStore.get().playing) {
            linePlaybackBoundary.current = null;
            linePauseAt.current = null;
            setLinePlaybackRevision(revision => revision + 1);
            setPlaying(false);
            return;
          }
          linePlaybackBoundary.current = null;
          linePauseAt.current = null;
          setLinePlaybackRevision(revision => revision + 1);
          const time = playStore.get().t;
          if (!frameWindow) return;
          const frameIndex = aegFrameIndexAtTime(scopedFrameTimes, time);
          const frameTime = aegFrameTimeAtIndex(scopedFrameTimes, frameIndex);
          seek(frameTime ?? frameWindow.startTime);
          setPlaying(true);
        },
        playLine: () => {
          const wasPlaying = playStore.get().playing;
          linePlaybackBoundary.current = null;
          linePauseAt.current = null;
          if (wasPlaying) setPlaying(false);
          const video = videoRef.current;
          if (!video || !aegPlaybackRange || aegFrameData.status !== 'ready') {
            setLinePlaybackRevision(revision => revision + 1);
            return;
          }
          const range = aegLinePlaybackRange(frameTimes, aegPlaybackRange.start, aegPlaybackRange.end,
            video.duration, aegEditingRange);
          if (!range) {
            setLinePlaybackRevision(revision => revision + 1);
            return;
          }
          linePlaybackBoundary.current = range;
          setLinePlaybackRevision(revision => revision + 1);
          seek(range.startTime);
          setPlaying(true);
        },
        stop: () => {
          linePlaybackBoundary.current = null;
          linePauseAt.current = null;
          setLinePlaybackRevision(revision => revision + 1);
          setPlaying(false);
        },
        focusSeek: () => {
          const slider = sliderRef.current;
          if (!slider) return;
          if (document.activeElement === slider) {
            if (previousSeekFocus.current?.isConnected) previousSeekFocus.current.focus();
            return;
          }
          const active = document.activeElement;
          if (active instanceof HTMLElement && active !== document.body && active !== document.documentElement) {
            previousSeekFocus.current = active;
          }
          slider.focus();
        },
        previousFrame: () => stepFrame(-1),
        nextFrame: () => stepFrame(1),
        previousKeyframe: () => stepKeyframe(-1),
        nextKeyframe: () => stepKeyframe(1),
      },
    );
    const lineJumpHandlers = aegVideoLineJumpCommandHandlers(
      { mediaReady, frameTimesReady },
      aegJumpRange,
      frameTimes,
      seekFrame,
      aegEditingRange,
    );
    const runZoomCommand = (update: Parameters<typeof setZoom>[0]) => {
      wheelRemainderRef.current = 0;
      setZoom(update);
    };
    const dispose = [
      registerAegCommandHandler("video/zoom/in", { execute: () => runZoomCommand(value => aegVideoZoomBySteps(value, 1)), enabled: () => hasVideoSource }),
      registerAegCommandHandler("video/zoom/out", { execute: () => runZoomCommand(value => aegVideoZoomBySteps(value, -1)), enabled: () => hasVideoSource && zoom > .125 }),
      registerAegCommandHandler("video/zoom/50", { execute: () => runZoomCommand(.5), enabled: () => hasVideoSource && zoom !== .5 }),
      registerAegCommandHandler("video/zoom/100", { execute: () => runZoomCommand(1), enabled: () => hasVideoSource && zoom !== 1 }),
      registerAegCommandHandler("video/zoom/200", { execute: () => runZoomCommand(2), enabled: () => hasVideoSource && zoom !== 2 }),
      ...(Object.keys(transportHandlers) as (keyof typeof transportHandlers)[])
        .map(id => registerAegCommandHandler(id, transportHandlers[id])),
      ...(Object.keys(lineJumpHandlers) as (keyof typeof lineJumpHandlers)[])
        .map(id => registerAegCommandHandler(id, lineJumpHandlers[id])),
    ];
    return () => dispose.forEach(stop => stop());
  }, [aegControls, aegFrameData.status, aegFrameData.frameTimes, aegFrameData.keyframeTimes,
    aegPlaybackRange?.start, aegPlaybackRange?.end, aegJumpRange?.start, aegJumpRange?.end,
    aegEditingRange.start, aegEditingRange.end, frameWindow, frameTimes, scopedFrameTimes, keyframeIndices, mediaReady, hasVideoSource, zoom]);

  useLayoutEffect(() => {
    setVideoEl(videoRef.current, () => playStore.get().t);
    setSubCanvasEl(canvasRef.current);
    const canvas = canvasRef.current;
    if (canvas) markSubtitlePreviewCanvasMounted(canvas);
    return () => {
      const video = videoRef.current;
      disposeAegPlayback();
      if (video) {
        void disposeAegAudioOutput(video);
        video.removeAttribute('src');
        video.load();
      }
      if (canvas) markSubtitlePreviewCanvasUnmounted(canvas);
      setVideoEl(null);
      setSubCanvasEl(null);
    };
  }, []);

  useEffect(() => {
    const v = videoRef.current as (HTMLVideoElement & {
      requestVideoFrameCallback?: (callback: (now: number, metadata: { mediaTime: number }) => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    }) | null;
    resetPresentedAegVideoFrameTime();
    if (!aegControls || !v?.requestVideoFrameCallback) return;
    let callbackID = 0;
    const onSeek = () => clearStalePresentedAegVideoFrame(v.currentTime);
    const onPresentedFrame = (_now: number, metadata: { mediaTime: number }) => {
      setPresentedAegVideoFrameTime(metadata.mediaTime);
      callbackID = v.requestVideoFrameCallback?.(onPresentedFrame) ?? 0;
    };
    v.addEventListener("seeking", onSeek);
    callbackID = v.requestVideoFrameCallback(onPresentedFrame);
    return () => {
      if (callbackID) v.cancelVideoFrameCallback?.(callbackID);
      v.removeEventListener("seeking", onSeek);
      resetPresentedAegVideoFrameTime();
    };
  }, [aegControls, vs.src]);

  useEffect(() => {
    clearAegVideoFrameTimes();
    linePlaybackBoundary.current = null;
    if (!aegControls || !vs.src || vs.audioOnly) {
      setAegFrameData({ status: 'idle', frameTimes: [], keyframeTimes: [] });
      return;
    }
    const mediaID = getVid();
    if (!mediaID) {
      setAegFrameData({ status: 'error', frameTimes: [], keyframeTimes: [] });
      return;
    }
    setAegFrameData({ status: 'loading', frameTimes: [], keyframeTimes: [] });
    frameIndexCancelRequestedRef.current = false;
    let cancelled = false;
    let frameIndexPending = true;
    const stopProgress = Events.On('media:progress', event => {
      const progress = event.data as { id?: string; stage?: string; phase?: string; done?: number };
      if (cancelled || progress.id !== mediaID || progress.stage !== 'frame-index') return;
      setAegFrameData(current => current.status === 'loading'
        ? { ...current, progress: { phase: progress.phase || 'frames', done: Math.max(0, progress.done || 0) } }
        : current);
    });
    void (async () => {
      try {
        const index = await mediaLibrary.videoFrameIndex(mediaID);
        frameIndexPending = false;
        const times = index.frameTimes;
        const keyframeTimes = index.keyframeFrameTimes;
        const audioKeyframeMarkers = index.audioKeyframeMarkers;
        if (!Array.isArray(times) || !times.length || times.some((time, index) => !Number.isFinite(time)
          || (index > 0 && time < times[index - 1]))
          || !Array.isArray(keyframeTimes) || keyframeTimes.some((time, index) => !Number.isFinite(time)
            || (index > 0 && time < keyframeTimes[index - 1]))
          || !Array.isArray(audioKeyframeMarkers) || audioKeyframeMarkers.some((time, index) => !Number.isFinite(time)
            || (index > 0 && time < audioKeyframeMarkers[index - 1]))) throw new Error('视频帧索引无效');
        if (cancelled) return;
        if (frameIndexCancelRequestedRef.current) {
          clearAegVideoFrameTimes();
          setAegFrameData({ status: 'cancelled', frameTimes: [], keyframeTimes: [] });
          return;
        }
        setAegVideoFrameIndex({ frameTimes: times, audioKeyframeMarkers }, mediaID, vs.sourceRevision);
        setAegFrameData({ status: 'ready', frameTimes: times, keyframeTimes });
      } catch {
        if (!cancelled) {
          clearAegVideoFrameTimes();
          setAegFrameData(current => ({
            status: frameIndexCancelRequestedRef.current || current.status === 'cancelling' ? 'cancelled' : 'error',
            frameTimes: [], keyframeTimes: [],
          }));
        }
      }
    })();
    return () => {
      cancelled = true;
      stopProgress();
      if (frameIndexPending) void mediaLibrary.cancelVideoFrameIndex(mediaID);
      clearAegVideoFrameTimes();
    };
  }, [aegControls, vs.audioOnly, vs.sourceRevision, frameIndexAttempt]);

  useEffect(() => {
    setMediaReady(false);
    linePlaybackBoundary.current = null;
    linePauseAt.current = null;
    setLinePlaybackRevision(revision => revision + 1);
    const video = videoRef.current;
    if (video && aegControls && video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0) {
      setMediaReady(true);
    }
  }, [aegControls, vs.src]);

  useEffect(() => {
    if (!aegControls || !playing) return;
    let animationFrame = 0;
    const checkLineEnd = () => {
      const video = videoRef.current;
      const range = linePlaybackBoundary.current;
      if (!video || !range) return;
      if (video.currentTime + 0.0005 >= range.stopTime) {
        linePlaybackBoundary.current = null;
        linePauseAt.current = range.finalTime;
        setPlaying(false);
        seek(range.finalTime);
        return;
      }
      animationFrame = requestAnimationFrame(checkLineEnd);
    };
    animationFrame = requestAnimationFrame(checkLineEnd);
    return () => cancelAnimationFrame(animationFrame);
  }, [aegControls, linePlaybackRevision, playing]);

  // ── <video> 事件 ─────────────────────────────────────────────
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onPlay = () => {
      if (isScrubbing()) return;   // 擦洗音起播：不进播放态，播放头由 seek 说了算
      onPlayUI();
    };
    const onPause = () => {
      // 擦洗中的暂停是跟随逻辑自己的节奏（等播放头追上来），别当成停止播放，
      // 更不能把 t 改成 video.currentTime——播放头是跟着鼠标走的
      if (isScrubbing()) return;
      onPauseUI();
      const pauseAt = linePauseAt.current;
      if (pauseAt !== null) {
        linePauseAt.current = null;
        seek(pauseAt);
      }
    };
    const updateTemplaterVideoSize = () => {
      const assDocument = docStore.get().assDocument;
      if (!assDocument || v.videoWidth <= 0 || v.videoHeight <= 0) return;
      seedTemplaterVideoSizeBaseline(assDocument, { width: v.videoWidth, height: v.videoHeight });
      bumpDoc();
    };
    const seedTemplaterVideoSizeBaseline = (
      assDocument: SharedSubtitleDocument,
      size: KaraokeTemplaterVideoSize,
    ) => {
      if (!ensureKaraokeTemplaterVideoSizeBaseline(assDocument, size)) return false;
      markDirty();
      return true;
    };
    const onMeta = () => {
      resetScrubWarned();   // 换了视频，擦洗音的提示重新算
      if (v.videoWidth > 0 && v.videoHeight > 0) {
        const nextSourceSize = { width: v.videoWidth, height: v.videoHeight };
        setSourceSize(nextSourceSize);
        const videoState = videoStore.get();
        const sourceKey = `${videoState.sourceRevision}:${videoState.src}`;
        if (initialZoomSourceRef.current !== sourceKey) {
          initialZoomSourceRef.current = sourceKey;
          setZoom(aegInitialVideoZoom(nextSourceSize, zoomRef.current,
            { width: window.innerWidth, height: window.innerHeight }));
        }
      }
      const ready = isFinite(v.duration) && v.duration > 0;
      setMediaReady(ready);
      updateTemplaterVideoSize();
      if (!ready) return;
      restoreAegVideoTimeAfterMetadata(playStore.get().t);
      setDuration(v.duration);
      // The Aeg workspace owns its view bounds; metadata only updates media duration.
    };
    const onSeeked = () => {
    };
    const onError = () => {
      setMediaReady(false);
      if (!v.src) return;   // 还没挂视频，占位卡已经在管了
      // 本机文件播不出来多半不是文件缺失而是编码问题：Chromium 的 HEVC/H.265 依赖系统
      // 解码器，Win11 要装 HEVC 视频扩展才行。此时缩略图正常（ffmpeg 截的）但 video 报错。
      showPlaybackError("视频无法播放——若是 HEVC/H.265 编码，需要系统解码器支持"
        + "（Win11 可装「HEVC 视频扩展」）。也可以一键转码成 H.264，或改选其它文件：");
    };

    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    v.addEventListener("loadedmetadata", onMeta);
    v.addEventListener("seeked", onSeeked);
    v.addEventListener("error", onError);
    let observedAssDocument = docStore.get().assDocument;
    const unsubscribeDocument = docStore.subscribe(() => {
      const assDocument = docStore.get().assDocument;
      if (!assDocument || assDocument === observedAssDocument) return;
      observedAssDocument = assDocument;
      if (v.videoWidth <= 0 || v.videoHeight <= 0) return;
      if (seedTemplaterVideoSizeBaseline(assDocument, { width: v.videoWidth, height: v.videoHeight })) bumpDoc();
    });
    if (v.readyState >= 1) onMeta();
    return () => {
      unsubscribeDocument();
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("loadedmetadata", onMeta);
      v.removeEventListener("seeked", onSeeked);
      v.removeEventListener("error", onError);
    };
  }, []);

  const durHint = peaks?.duration ? `（时长约 ${formatDuration(peaks.duration)}）` : "";
  const busyMsg = (pct: string, done: string) =>
    (pct ? `${done} ${pct}，` : "") + "完成后自动开始播放。期间可以照常编辑字幕。";
  const msg = vs.transcoding
    ? busyMsg(vs.transcodePct, "已转码") + "转好的 H.264 副本存入缓存目录。"
    : vs.retrieving
      ? busyMsg(vs.retrievePct, "已取回")
      : (vs.fbMsg || "本地没有该视频，云端也未保留原视频。请选择本地原视频文件：");
  const cardTitle = vs.transcoding ? "正在转码成 H.264"
    : vs.retrieving ? "正在从云端取回视频" : "未加载视频";
  const stageSize = aegVideoSizeAtZoom(sourceSize, zoom);
  const crosshairDevicePixelRatio = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  const crosshairPixelSize = 1 / crosshairDevicePixelRatio;
  const refreshCrossPointer = () => {
    const last = lastPointerClientRef.current;
    if (!last) return;
    const next = crossPointerAtStage(stageRef.current, videoRef.current, last.x, last.y, aegPlayRes);
    if (!next) lastPointerClientRef.current = null;
    setCrossPointer(next);
  };
  useLayoutEffect(() => {
    const refresh = () => refreshCrossPointer();
    const stage = stageRef.current;
    const observer = typeof ResizeObserver === "undefined" || !stage ? null : new ResizeObserver(refresh);
    if (observer && stage) observer.observe(stage);
    window.addEventListener("resize", refresh);
    window.addEventListener("scroll", refresh, true);
    refresh();
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", refresh);
      window.removeEventListener("scroll", refresh, true);
    };
  }, [zoom, sourceSize.width, sourceSize.height, aegPlayRes.x, aegPlayRes.y, vs.src]);

  return (
    <>
    <dialog className="aeg-video-frame-dialog" ref={frameIndexDialogRef}
      aria-labelledby="aeg-video-frame-dialog-title" onCancel={event => event.preventDefault()}
      onKeyDown={event => event.stopPropagation()}>
      <h2 id="aeg-video-frame-dialog-title">读取视频帧索引</h2>
      <p className="aeg-video-frame-status" role="status" aria-live="polite">
        {aegFrameData.status === 'cancelling' ? '正在取消视频帧索引…'
          : aegFrameData.progress
            ? `正在建立视频帧索引，已读取 ${Math.floor(aegFrameData.progress.done)} 个${aegFrameData.progress.phase === 'packets' ? '数据包' : '视频帧'}…`
            : '正在建立视频帧索引…'}
      </p>
      <button type="button" className="aeg-video-frame-cancel" aria-label="取消读取视频帧索引"
        disabled={aegFrameData.status === 'cancelling'}
        onClick={() => {
          const mediaID = getVid();
          if (!mediaID) return;
          frameIndexCancelRequestedRef.current = true;
          setAegFrameData(current => ({ ...current, status: 'cancelling' }));
          void mediaLibrary.cancelVideoFrameIndex(mediaID);
        }}>{aegFrameData.status === 'cancelling' ? '正在取消…' : '取消'}</button>
    </dialog>
    <div className="stage-wrap" style={stageSize}>
      <div className="stage" ref={stageRef} tabIndex={-1}
        style={{ ...stageSize, cursor: crossPointer ? "none" : undefined }}
        onMouseDown={event => {
          if (event.button === 0 && (event.target === event.currentTarget || event.target === videoRef.current))
            event.currentTarget.focus();
        }}
        onMouseMove={event => {
          if (!hasVideoSource || (event.target !== videoRef.current && event.target !== event.currentTarget)) {
            lastPointerClientRef.current = null;
            setCrossPointer(null);
            return;
          }
          const point = crossPointerAtStage(event.currentTarget, videoRef.current, event.clientX, event.clientY, aegPlayRes);
          if (!point) {
            lastPointerClientRef.current = null;
            setCrossPointer(null);
            return;
          }
          lastPointerClientRef.current = { x: event.clientX, y: event.clientY };
          setCrossPointer(point);
        }}
        onMouseLeave={() => { lastPointerClientRef.current = null; setCrossPointer(null); }}
        onWheel={event => {
          if (!hasVideoSource) return;
          event.preventDefault();
          const transition = aegVideoWheelSteps(event.deltaY, event.deltaMode, wheelRemainderRef.current,
            (event.nativeEvent as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY, window.devicePixelRatio);
          wheelRemainderRef.current = transition.remainder;
          if (transition.steps) setZoom(value => aegVideoZoomBySteps(value, -transition.steps));
        }}
        onDoubleClick={event => {
          if (!onPositionDoubleClick || !hasVideoSource
            || (event.target !== videoRef.current && event.target !== event.currentTarget)) return;
          const point = videoStagePoint(event.currentTarget, videoRef.current, event.clientX, event.clientY);
          if (point) onPositionDoubleClick(point);
        }}>
        <video id="video" ref={videoRef} playsInline preload="auto"
          crossOrigin="anonymous" src={vs.src || undefined} />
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
              {vs.retrieving ? "正在从云端取回视频…" : "未加载视频 · 点击选择文件"}
            </div>
          </div>
        </div>
        <div className="sub-overlay" id="sub-overlay"><canvas id="sub-canvas" ref={canvasRef} /></div>
        <div className="sub-busy" id="sub-busy" hidden={!vs.subBusy}>{vs.subBusy}</div>
        {crossPointer && hasVideoSource && !vs.fallbackOpen && <div className="aeg-crosshair" aria-hidden="true">
          <svg className="aeg-crosshair-lines" viewBox={`0 0 ${crossPointer.displayWidth} ${crossPointer.displayHeight}`}
            preserveAspectRatio="none">
            <line className="aeg-crosshair-h" x1="0" y1={crossPointer.y} x2={crossPointer.displayWidth}
              y2={crossPointer.y} strokeWidth={crosshairPixelSize} />
          </svg>
          <svg className="aeg-crosshair-lines" viewBox={`0 0 ${crossPointer.displayWidth} ${crossPointer.displayHeight}`}
            preserveAspectRatio="none">
            <line className="aeg-crosshair-v" x1={crossPointer.x} y1="0" x2={crossPointer.x}
              y2={crossPointer.displayHeight} strokeWidth={crosshairPixelSize} />
          </svg>
          <span className="aeg-crosshair-text" style={{
            left: crossPointer.x + (crossPointer.x > crossPointer.displayWidth / 2 ? -4 : 4),
            top: crossPointer.y > crossPointer.displayHeight / 2 ? crossPointer.y - 17 : crossPointer.y + 3,
            transform: crossPointer.x > crossPointer.displayWidth / 2 ? "translateX(-100%)" : undefined,
          }}>{crossPointer.coordinates}</span>
        </div>}
      </div>
    </div>
    {aegControls && hasVideoSource && aegFrameData.status === 'ready' && frameWindow && scopedFrameTimes.length > 0
      ? <AegVideoSlider ref={sliderRef} frameTimes={scopedFrameTimes} keyframeIndices={keyframeIndices}
        onSeekFrame={seekScopedFrame} onForwardGridKey={onForwardGridKey ?? (() => {})} />
      : aegControls && hasVideoSource && aegFrameData.status === 'cancelled'
            ? <div className="aeg-video-frame-status" role="status">
              <span>视频帧索引已取消</span>
              <button type="button" className="aeg-video-frame-cancel"
                onClick={() => setFrameIndexAttempt(attempt => attempt + 1)}>重新读取</button>
            </div>
        : aegControls && hasVideoSource && aegFrameData.status === 'error'
          ? <div className="aeg-video-frame-status" role="status">
            <span>视频逐帧定位不可用</span>
            <button type="button" className="aeg-video-frame-cancel"
              onClick={() => setFrameIndexAttempt(attempt => attempt + 1)}>重试</button>
          </div>
          : null}
    </>
  );
}
