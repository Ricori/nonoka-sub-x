import { SPECTRUM_GAIN_MAX } from '../constants.ts';

/** 每档一张图块盖多少秒。每张最多 4096 列，缩得越小用越长的图块 */
export const SPECTRUM_LEVELS = [10, 40, 160, 640, 2560];
export const SPECTRUM_H = 256;
const TILE_COLS = 4096;
const TILES_PER_LEVEL = 16;

/** 一张图块：gray 按行存，值是强度的平方根 */
export interface SpectrumTile { start: number; duration: number; cols: number; gray: Uint8Array }

/** 够当前缩放用的最粗一档：每个设备像素至少分到一列 */
export function spectrumLevel(pxPerSec: number): number {
  for (let i = SPECTRUM_LEVELS.length - 1; i > 0; i--) {
    if (TILE_COLS / SPECTRUM_LEVELS[i] >= pxPerSec) return i;
  }
  return 0;
}

export const tileStart = (level: number, t: number) =>
  Math.floor(t / SPECTRUM_LEVELS[level]) * SPECTRUM_LEVELS[level];

/** 自动亮度：按偏响处（75 分位）的音量定，轻声素材调亮，满格的音乐基本不动 */
export function spectrumAutoGain(peaks: readonly number[]): number {
  if (!peaks.length) return 2;
  const loud = [...peaks].sort((a, b) => a - b)[Math.floor(peaks.length * .75)];
  return Math.min(Math.max(1.1 / Math.sqrt(Math.max(loud, 1e-4)), 1), SPECTRUM_GAIN_MAX / 2);
}

/** Aegisub 的 Icy Blue 配色：黑 → 蓝 → 青 → 白。返回灰度值 → RGBA 像素（小端） */
export function spectrumLut(gain: number): Uint32Array {
  const lut = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const l = Math.min(1, (i / 255) ** 2 * gain);
    const h = (191 - 128 * l) / 255, a = (127 + 128 * l) / 255 * Math.min(l, 1 - l);
    const ch = (n: number) => {
      const k = (n + h * 12) % 12;
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    lut[i] = (255 << 24 | ch(4) << 16 | ch(8) << 8 | ch(0)) >>> 0;
  }
  return lut;
}

/** 画满 out（cols × SPECTRUM_H）。at 给出每列的原片时间，step 是一列多少秒；没有图块的列留透明 */
export function paintSpectrum(out: Uint32Array, cols: number, o: {
  at: (x: number) => number; step: number; tile: (t: number) => SpectrumTile | undefined; lut: Uint32Array;
}) {
  const from = new Int32Array(cols), count = new Int32Array(cols);
  const runs: { tile: SpectrumTile; a: number; b: number }[] = [];
  for (let x = 0; x < cols; x++) {
    const t = o.at(x), tile = o.tile(t);
    if (!tile) continue;
    const perSec = tile.cols / tile.duration;
    from[x] = Math.min(tile.cols - 1, Math.max(0, Math.floor((t - tile.start) * perSec)));
    count[x] = Math.min(tile.cols - from[x], Math.max(1, Math.round(o.step * perSec)));
    const last = runs[runs.length - 1];
    if (last?.tile === tile && last.b === x) last.b++; else runs.push({ tile, a: x, b: x + 1 });
  }
  for (const { tile, a, b } of runs) {
    for (let y = 0; y < SPECTRUM_H; y++) {
      const row = y * tile.cols, to = y * cols;
      for (let x = a; x < b; x++) {
        let sum = 0;
        const n = count[x], p = row + from[x];
        for (let i = 0; i < n; i++) sum += tile.gray[p + i];
        out[to + x] = o.lut[Math.round(sum / n)];
      }
    }
  }
}

type RawTile = { url: string; start: number; duration: number };

async function decodeTile(raw: RawTile): Promise<SpectrumTile> {
  const img = new Image();
  // 不用 img.decode()：窗口不重绘时它可能一直不返回
  await new Promise<void>((ok, fail) => {
    img.onload = () => ok();
    img.onerror = () => fail(new Error("频谱图读取失败"));
    img.src = raw.url;
  });
  const cols = img.naturalWidth;
  const cv = new OffscreenCanvas(cols, SPECTRUM_H);
  const ctx = cv.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);
  const rgba = ctx.getImageData(0, 0, cols, SPECTRUM_H).data;
  const gray = new Uint8Array(cols * SPECTRUM_H);
  for (let i = 0; i < gray.length; i++) gray[i] = rgba[i * 4];
  return { start: raw.start, duration: raw.duration, cols, gray };
}

/** 一个素材的图块缓存：每档只留最近用过的一批 */
export class SpectrumTiles {
  private levels = SPECTRUM_LEVELS.map(() => new Map<number, SpectrumTile>());
  private loads = new Map<string, Promise<void>>();

  /** 还没有的图块；已有的顺便记为刚用过 */
  missing(level: number, starts: number[]): number[] {
    const tiles = this.levels[level];
    const out = starts.filter(at => {
      const tile = tiles.get(at);
      if (tile) { tiles.delete(at); tiles.set(at, tile); }
      return !tile;
    });
    const keep = Math.max(TILES_PER_LEVEL, starts.length) - out.length;
    for (const at of tiles.keys()) {
      if (tiles.size <= keep) break;
      tiles.delete(at);
    }
    return out;
  }

  load(level: number, at: number, fetch: () => Promise<RawTile>, decode = decodeTile): Promise<void> {
    const key = `${level}|${at}`;
    let pending = this.loads.get(key);
    if (!pending) {
      pending = fetch().then(decode)
        .then(tile => { this.levels[level].set(at, tile); })
        .finally(() => this.loads.delete(key));
      this.loads.set(key, pending);
    }
    return pending;
  }

  /** t 处的图块：这一档还没算好时，先拿别的档顶上 */
  find(level: number, t: number): SpectrumTile | undefined {
    const own = this.levels[level].get(tileStart(level, t));
    if (own) return own;
    for (let d = 1; d < SPECTRUM_LEVELS.length; d++) {
      const tile = this.levels[level + d]?.get(tileStart(level + d, t))
        ?? this.levels[level - d]?.get(tileStart(level - d, t));
      if (tile) return tile;
    }
    return undefined;
  }
}

let current = { source: "", tiles: new SpectrumTiles() };

/** 换了素材就整份丢掉重来 */
export function spectrumTiles(source: string): SpectrumTiles {
  if (current.source !== source) current = { source, tiles: new SpectrumTiles() };
  return current.tiles;
}
