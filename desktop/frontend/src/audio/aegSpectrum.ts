/**
 * Aegisub 3.4.2 的频谱像素采样规则。频谱服务返回的 bins 不含 Nyquist：这里
 * 从 bin 1 开始忽略 DC，并以 Aeg 默认的 Linear 映射将显示上限截到 20 kHz。
 */
export type AegSpectrumPixelSample =
  | { kind: 'interpolate'; lowerBin: number; upperBin: number; mix: number }
  | { kind: 'maximum'; firstBin: number; endBin: number };

const MAX_FREQUENCY_HZ = 20_000;

export function aegSpectrumPixelSample(sampleRate: number, bins: number, height: number, y: number): AegSpectrumPixelSample | null {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || !Number.isInteger(bins) || bins < 2 || !Number.isInteger(height) || height < 1 || y < 0 || y >= height) {
    return null;
  }

  const minBand = 1;
  const maxBand = Math.min(Math.floor(bins * MAX_FREQUENCY_HZ / (sampleRate * .5) + .5), bins);
  if (maxBand <= minBand) return null;

  // Aeg 的循环从位图底部（低频）向上绘制；浏览器 canvas 的 y 方向相反。
  const lowToHigh = height - y - 1;
  const boundary = (position: number) => minBand + position * (maxBand - minBand) / height;
  const current = lowToHigh === 0 ? minBand : boundary(lowToHigh);
  const previous = lowToHigh === 0 ? minBand : boundary(lowToHigh - 1);
  const next = lowToHigh + 1 === height ? maxBand : boundary(lowToHigh + 1);

  if (next - previous < 2) {
    const lowerBin = Math.floor(current);
    return { kind: 'interpolate', lowerBin, upperBin: Math.min(lowerBin + 1, bins - 1), mix: current - lowerBin };
  }

  return {
    kind: 'maximum',
    firstBin: Math.min(Math.floor((previous + current) * .5), bins - 2),
    endBin: Math.min(Math.floor((current + next) * .5), bins - 1),
  };
}
