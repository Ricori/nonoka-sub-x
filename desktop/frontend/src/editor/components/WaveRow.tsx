import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { shallowEqual } from '../../home/lib/createStore';
import { bindScrub } from '../lib/laneDrag';
import {
  paintSpectrum, SPECTRUM_H, SPECTRUM_LEVELS, spectrumLevel, spectrumLut, spectrumTiles, tileStart,
} from '../lib/spectrum';
import { effGain, effSpectrumGain, waveAmp } from '../lib/wave';
import { docStore } from '../store/docStore';
import { layoutStore } from '../store/layoutStore';
import { videoStore } from '../store/videoStore';
import { tOf, viewDur, viewStore } from '../store/viewStore';
import { getVid } from '../session';
import { errText } from '../utils';
import { mediaLibrary } from '../../bridge/library.ts';

/** 频谱：和波形一样只画可视窗口，每个设备像素列去图块里取对应时间的那一列 */
function SpectrumRow({ height, left, w }: { height: number; left: number; w: number }) {
  const cvRef = useRef<HTMLCanvasElement>(null);
  const [message, setMessage] = useState("");
  const [loaded, setLoaded] = useState(0);
  const { pps, t0, t1, pieces, focus } = viewStore.use(
    s => ({ pps: s.pps, t0: s.t0, t1: s.t1, pieces: s.pieces, focus: s.focus }), shallowEqual);
  const gain = layoutStore.use(s => s.spectrumGain);
  const peaks = docStore.use(s => s.peaks);
  const src = videoStore.use(s => s.src);
  const dpr = window.devicePixelRatio || 1;
  const level = spectrumLevel(pps * dpr);

  useEffect(() => {
    let disposed = false;
    const timer = window.setTimeout(async () => {
      const cache = spectrumTiles(`${getVid()}|${src}`);
      const end = Math.min(viewDur() * pps, left + w * 1.25);
      const starts = new Set<number>();
      for (let x = Math.max(0, left - w * .25); x < end; x++) starts.add(tileStart(level, tOf(x)));
      // 先算画面中间的
      const mid = tOf(left + w / 2) - SPECTRUM_LEVELS[level] / 2;
      const missing = cache.missing(level, [...starts]).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid));
      setMessage(missing.length ? "正在本地计算频谱…" : "");
      try {
        for (const at of missing) {
          await cache.load(level, at, () => mediaLibrary.spectrogramTile(getVid(), at, SPECTRUM_LEVELS[level]));
          if (disposed) return;
          setLoaded(n => n + 1);
        }
        setMessage("");
      } catch (error) {
        if (!disposed) setMessage(errText(error));
      }
    }, 100);
    return () => { disposed = true; clearTimeout(timer); };
  }, [left, w, pps, t0, t1, pieces, focus, src, level]);

  useLayoutEffect(() => {
    const cv = cvRef.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    const W = Math.min(w, Math.round(viewDur() * pps));
    const x0 = Math.max(0, Math.min(left, viewDur() * pps - W));
    const cols = Math.max(1, Math.round(W * dpr));
    if (cv.width !== cols) cv.width = cols;
    cv.style.left = x0 + "px";
    cv.style.width = W + "px";
    const image = ctx.createImageData(cols, SPECTRUM_H);
    paintSpectrum(new Uint32Array(image.data.buffer), cols, {
      at: x => tOf(x0 + x * W / cols),
      step: W / cols / pps,
      tile: t => spectrumTiles(`${getVid()}|${src}`).find(level, t),
      lut: spectrumLut(effSpectrumGain()),
    });
    ctx.putImageData(image, 0, 0);
  }, [left, w, pps, t0, t1, pieces, focus, src, level, dpr, gain, peaks, loaded]);

  return <>
    <canvas className="spectrum-canvas" ref={cvRef} height={SPECTRUM_H} style={{ height }} />
    <div className="spectrum-grid" style={{ left, width: w }} />
    {message && <span className="spectrum-message">{message}</span>}
  </>;
}

/**
 * 波形：只画可视窗口。60 分钟 × 140px/s 的整条时间轴远超 canvas 尺寸上限，
 * 波形 canvas 只做视口宽，随滚动平移重画。
 */
export function WaveRow({ height, left, w }: { height: number; left: number; w: number }) {
  const cvRef = useRef<HTMLCanvasElement>(null);
  const { pps, t0, t1, pieces, focus } = viewStore.use(
    s => ({ pps: s.pps, t0: s.t0, t1: s.t1, pieces: s.pieces, focus: s.focus }), shallowEqual);
  const gain = layoutStore.use(s => s.waveGain);
  const audioView = layoutStore.use(s => s.audioView);
  const peaks = docStore.use(s => s.peaks);

  useEffect(() => {
    const cv = cvRef.current;
    if (!cv || audioView !== "wave") return;
    const g = effGain();
    const W = Math.min(w, Math.round(viewDur() * pps));
    const H = height || 56;
    const x0 = Math.max(0, Math.min(left, viewDur() * pps - W));
    cv.width = W * 2; cv.height = H * 2;
    cv.style.width = W + "px"; cv.style.height = H + "px";
    cv.style.left = x0 + "px";
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.scale(2, 2);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "rgba(139,147,165,0.55)";
    const mid = H / 2;
    for (let x = 0; x < W; x++) {
      // 放大后超过满格的直接削平（顶满而不是画出行外）
      const a = Math.min(1, waveAmp(tOf(x0 + x)) * g) * (H / 2 - 3);
      ctx.fillRect(x, mid - Math.max(a, 0.6), 1, Math.max(a * 2, 1.2));
    }
    ctx.fillStyle = "rgba(139,147,165,0.18)";
    ctx.fillRect(0, mid - 0.5, W, 1);
    // 视图窗口或剪辑变了但缩放没变时也得重画：画布宽度、起点和每一列对应的原片时间都跟着变
  }, [height, left, w, pps, t0, t1, pieces, focus, gain, peaks, audioView]);

  return (
    <div className={"waverow" + (audioView === "spectrum" ? " spectrum" : "")} id="waverow" style={{ height: height + "px" }}
      onPointerDown={e => bindScrub(e, true)}>{/* 点音频行同时取消句子选定 */}
      {audioView === "wave"
        ? <canvas id="wave" ref={cvRef} />
        : <SpectrumRow height={height} left={left} w={w} />}
    </div>
  );
}
