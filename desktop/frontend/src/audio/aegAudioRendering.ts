import type { AudioSpectrumResult, AudioWaveformResult } from "../bridge/library.ts";
import { aegSpectrumPixelSample } from "./aegSpectrum.ts";
import type { AudioVisualState } from "./types.ts";

export type AegAudioVisualState = AudioVisualState;

export type AegWaveformStyle = "peak" | "peak-average";
export type AudioVisualSkin = "aeg" | "nnk";

const waveformColoursCache = new Map<AegAudioVisualState, ReturnType<typeof aegWaveformColourValues>>();

function aegWaveformColourValues(state: AegAudioVisualState) {
  return {
    background: waveformPaletteColour(0, state),
    peak: waveformPaletteColour(0.4, state),
    average: waveformPaletteColour(0.7, state),
    zero: waveformPaletteColour(0.4, state),
  };
}

export function aegWaveformColours(state: AegAudioVisualState) {
  let colours = waveformColoursCache.get(state);
  if (!colours) {
    colours = aegWaveformColourValues(state);
    waveformColoursCache.set(state, colours);
  }
  return colours;
}

const nnkWaveformPalette = {
  background: "transparent",
  peak: "rgba(139,147,165,0.55)",
  average: "rgba(139,147,165,0.55)",
  zero: "rgba(139,147,165,0.18)",
};

/** NNK v0.4.0 waveform skin, painted over the shared signed PCM geometry. */
export function nnkWaveformColours() { return nnkWaveformPalette; }

export interface AegWaveformColumnPixels {
  peakTop: number;
  peakBottom: number;
  averageTop: number;
  averageBottom: number;
}

function waveformAmplitude(sample: number, midpoint: number, gain: number): number {
  // audio_renderer_waveform.cpp converts the scaled sample to int before
  // dividing by S16's full scale, then clips at half the bitmap height.
  const amplitude = Math.trunc(Math.trunc(sample * gain * midpoint) / 32768);
  return Math.max(-midpoint, Math.min(midpoint, amplitude));
}

/** Return the pixel geometry produced by the fixed Aeg waveform formula. */
export function aegWaveformColumns(
  data: AudioWaveformResult | null,
  width: number,
  height: number,
  gain: number,
  viewport?: AegAudioTimeViewport,
): AegWaveformColumnPixels[] {
  const sourceColumns = data?.columns;
  if (!data || !sourceColumns?.length || width < 1 || height < 1) return [];
  const midpoint = Math.floor(height / 2);
  const viewportDuration = viewport ? viewport.end - viewport.start : 0;
  const hasTimedViewport = !!viewport && Number.isFinite(viewport.start) && Number.isFinite(viewport.end)
    && viewportDuration > 0 && Number.isFinite(data.start) && Number.isFinite(data.duration) && data.duration > 0;
  return Array.from({ length: width }, (_, x) => {
    const time = hasTimedViewport ? viewport!.start + (x + 0.5) * viewportDuration / width : 0;
    const sourceColumn = hasTimedViewport
      ? time < data.start! || time >= data.start! + data.duration! ? -1
        : Math.min(sourceColumns.length - 1, Math.floor((time - data.start!) / data.duration! * sourceColumns.length))
      : Math.min(sourceColumns.length - 1, Math.floor(x * sourceColumns.length / width));
    const column = sourceColumn < 0
      ? { peakMin: 0, peakMax: 0, averageMin: 0, averageMax: 0 }
      : sourceColumns[sourceColumn];
    return {
      peakTop: midpoint - waveformAmplitude(column.peakMax, midpoint, gain),
      peakBottom: midpoint - waveformAmplitude(column.peakMin, midpoint, gain),
      averageTop: midpoint - waveformAmplitude(column.averageMax, midpoint, gain),
      averageBottom: midpoint - waveformAmplitude(column.averageMin, midpoint, gain),
    };
  });
}

/** Draw one signed waveform over the requested view; styling never changes its PCM statistics. */
export function drawAegWaveform(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  data: AudioWaveformResult | null,
  gain: number,
  style: AegWaveformStyle = "peak",
  stateAtColumn: (column: number) => AegAudioVisualState = () => "normal",
  skin: AudioVisualSkin = "aeg",
  viewport?: AegAudioTimeViewport,
) {
  canvas.width = width * 2;
  canvas.height = height * 2;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const context = canvas.getContext("2d");
  if (!context) return;
  context.scale(2, 2);
  context.clearRect(0, 0, width, height);
  if (skin === "aeg") {
    context.fillStyle = aegWaveformColours("normal").background;
    context.fillRect(0, 0, width, height);
  }
  const columns = aegWaveformColumns(data, width, height, gain, viewport);
  const midpoint = Math.floor(height / 2);
  for (let x = 0; x < columns.length; x++) {
    const column = columns[x];
    const colours = skin === "nnk" ? nnkWaveformColours() : aegWaveformColours(stateAtColumn(x));
    if (skin === "aeg") {
      context.fillStyle = colours.background;
      context.fillRect(x, 0, 1, height);
    }

    context.strokeStyle = colours.peak;
    context.beginPath();
    context.moveTo(x + 0.5, column.peakTop);
    context.lineTo(x + 0.5, column.peakBottom);
    context.stroke();

    if (style === "peak-average") {
      context.strokeStyle = colours.average;
      context.beginPath();
      context.moveTo(x + 0.5, column.averageTop);
      context.lineTo(x + 0.5, column.averageBottom);
      context.stroke();
    }

    // NNK keeps its muted center line; Aeg uses the selected waveform color.
    context.strokeStyle = skin === "nnk"
      ? colours.zero
      : style === "peak-average" ? colours.average : colours.peak;
    context.beginPath();
    context.moveTo(x, midpoint);
    context.lineTo(x + 1, midpoint);
    context.stroke();
  }
}

interface AudioPaletteParameters { hue: number; hueScale: number; saturation: number; saturationScale: number; lightness: number; lightnessScale: number; }

const icyBlue: Record<AegAudioVisualState, AudioPaletteParameters> = {
  normal: { hue: 191, hueScale: -128, saturation: 127, saturationScale: 128, lightness: 0, lightnessScale: 255 },
  inactive: { hue: 191, hueScale: -128, saturation: 63, saturationScale: 192, lightness: 32, lightnessScale: 192 },
  selected: { hue: 191, hueScale: -128, saturation: 127, saturationScale: 128, lightness: 32, lightnessScale: 192 },
  primary: { hue: 191, hueScale: -128, saturation: 127, saturationScale: 128, lightness: 64, lightnessScale: 192 },
};

const greenWaveform: Record<AegAudioVisualState, AudioPaletteParameters> = {
  normal: { hue: 85, hueScale: 0, saturation: 255, saturationScale: 0, lightness: 0, lightnessScale: 200 },
  inactive: { hue: 85, hueScale: 0, saturation: 255, saturationScale: 0, lightness: 0, lightnessScale: 100 },
  selected: { hue: 80, hueScale: 0, saturation: 255, saturationScale: 0, lightness: 10, lightnessScale: 175 },
  primary: { hue: 85, hueScale: 0, saturation: 128, saturationScale: 0, lightness: 25, lightnessScale: 300 },
};

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  if (saturation === 0) return [lightness, lightness, lightness];
  if (lightness === 128 && saturation === 255) {
    const primaries: Record<number, [number, number, number]> = {
      0: [255, 0, 0], 255: [255, 0, 0], 43: [255, 255, 0],
      85: [0, 255, 0], 128: [0, 255, 255], 171: [0, 0, 255], 213: [255, 0, 255],
    };
    if (primaries[hue]) return primaries[hue];
  }

  const h = Math.fround(hue / 255);
  const s = Math.fround(saturation / 255);
  const l = Math.fround(lightness / 255);
  const temp2 = l < 0.5 ? Math.fround(l * (1 + s)) : Math.fround(l + s - l * s);
  const temp1 = Math.fround(2 * l - temp2);
  const t = [h + 1 / 3, h, h - 1 / 3].map(value => {
    let result = value;
    if (result > 1) result -= 1;
    if (result < 0) result += 1;
    return Math.fround(result);
  });
  const channel = (position: number) => {
    if (6 * position < 1) return temp1 + (temp2 - temp1) * 6 * position;
    if (2 * position < 1) return temp2;
    if (3 * position < 2) return temp1 + (temp2 - temp1) * (2 / 3 - position) * 6;
    return temp1;
  };
  return t.map(position => Math.max(0, Math.min(255, Math.trunc(channel(position) * 255)))) as [number, number, number];
}

function spectrumColourChannels(value: number, state: AegAudioVisualState): [number, number, number] {
  const intensity = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  const scheme = icyBlue[state];
  const hue = Math.max(0, Math.min(255, Math.trunc(scheme.hue + scheme.hueScale * intensity)));
  const saturation = Math.max(0, Math.min(255, Math.trunc(scheme.saturation + scheme.saturationScale * intensity)));
  const lightness = Math.max(0, Math.min(255, Math.trunc(scheme.lightness + scheme.lightnessScale * intensity)));
  return hslToRgb(hue, saturation, lightness);
}

/** The fixed Aeg default uses Green for waveforms and six bits of palette precision. */
function waveformPaletteColour(value: number, state: AegAudioVisualState): string {
  const index = Math.max(0, Math.min(64, Math.trunc(value * 64)));
  const intensity = index / 64;
  const scheme = greenWaveform[state];
  const hue = Math.max(0, Math.min(255, Math.trunc(scheme.hue + scheme.hueScale * intensity)));
  const saturation = Math.max(0, Math.min(255, Math.trunc(scheme.saturation + scheme.saturationScale * intensity)));
  const lightness = Math.max(0, Math.min(255, Math.trunc(scheme.lightness + scheme.lightnessScale * intensity)));
  const [red, green, blue] = hslToRgb(hue, saturation, lightness);
  return `rgb(${red},${green},${blue})`;
}

/** Icy Blue's four Aeg rendering styles, from default_config.json at f437ba4. */
export function aegSpectrumColour(value: number, state: AegAudioVisualState = "normal"): string {
  const [red, green, blue] = spectrumColourChannels(value, state);
  return `rgb(${red},${green},${blue})`;
}

const nnkSpectrumPalette = (() => {
  const palette = new Uint8Array(256 * 3);
  const clipByte = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
  for (let index = 0; index < 256; index++) {
    const offset = index * 3;
    // Interpolate FFmpeg's Green YUV ramp first. Clipping RGB before the
    // interpolation would make red rise too early above the 75% green stop.
    const intensity = index / 255;
    const ramp = intensity <= 0.75
      ? intensity / 0.75
      : (intensity - 0.75) / 0.25;
    const y = intensity <= 0.75 ? 0.5 * ramp : 0.5 + 0.5 * ramp;
    const u = 0;
    const v = intensity <= 0.75 ? -0.5 * ramp : -0.5 + 0.5 * ramp;

    // showspectrum writes rounded 8-bit YUV; lutrgb receives RGB after the
    // full-range YUV conversion, then truncates its positive expressions.
    const yCode = clipByte(y * 256);
    const uCode = clipByte(128 + u * 256);
    const vCode = clipByte(128 + v * 256);
    const ySample = yCode / 255;
    const uSample = (uCode - 128) / 255;
    const vSample = (vCode - 128) / 255;
    const sourceRed = clipByte((ySample + 1.402 * vSample) * 255);
    const sourceGreen = clipByte((ySample - 0.344136 * uSample - 0.714136 * vSample) * 255);
    const sourceBlue = clipByte((ySample + 1.772 * uSample) * 255);

    palette[offset] = Math.trunc(33 + 0.870588 * sourceRed);
    palette[offset + 1] = Math.trunc(19 + 0.92549 * sourceGreen);
    palette[offset + 2] = Math.trunc(63 + 0.752941 * sourceBlue);
  }
  return palette;
})();

/** NNK v0.4.0's purple-base/Green-to-white palette for shared FFT magnitudes. */
export function nnkSpectrumColour(value: number): string {
  const intensity = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  const index = Math.floor(intensity * 255);
  const offset = index * 3;
  return `rgb(${nnkSpectrumPalette[offset]},${nnkSpectrumPalette[offset + 1]},${nnkSpectrumPalette[offset + 2]})`;
}

const spectrumPalettePrecision = 12;
const spectrumPaletteFactor = 1 << spectrumPalettePrecision;
const spectrumPalettes = new Map<AegAudioVisualState, Uint8Array>();
const decodedMagnitudesByResult = new WeakMap<AudioSpectrumResult, { encoded: string; values: Float32Array }>();

/** Match AudioColorScheme's 12-bit lookup table used by the fixed Aeg spectrum renderer. */
function spectrumPalette(state: AegAudioVisualState): Uint8Array {
  const cached = spectrumPalettes.get(state);
  if (cached) return cached;
  const palette = new Uint8Array((spectrumPaletteFactor + 1) * 3);
  for (let index = 0; index <= spectrumPaletteFactor; index++) {
    const [red, green, blue] = spectrumColourChannels(index / spectrumPaletteFactor, state);
    palette[index * 3] = red;
    palette[index * 3 + 1] = green;
    palette[index * 3 + 2] = blue;
  }
  spectrumPalettes.set(state, palette);
  return palette;
}

function decodeMagnitudes(value: string): Float32Array {
  try {
    const raw = atob(value);
    const buffer = new ArrayBuffer(raw.length);
    const bytes = new Uint8Array(buffer);
    for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
    return new Float32Array(buffer, 0, Math.floor(buffer.byteLength / Float32Array.BYTES_PER_ELEMENT));
  } catch {
    return new Float32Array();
  }
}

export interface AegAudioTimeViewport {
  start: number;
  end: number;
}

export interface AegAudioSpectrumRequest extends AegAudioTimeViewport {
  duration: number;
  columns: number;
}

/** Plan a bounded FFT range, optionally using its overscan in the scroll direction. */
export function aegSpectrumRequestForViewport(
  viewport: AegAudioTimeViewport,
  mediaDuration: number,
  width: number,
  scrollDirection: -1 | 1 | null = null,
  bounds?: AegAudioTimeViewport,
): AegAudioSpectrumRequest | null {
  const visibleDuration = viewport.end - viewport.start;
  if (!Number.isFinite(viewport.start) || !Number.isFinite(viewport.end) || viewport.start < 0
    || visibleDuration <= 0 || !Number.isFinite(width) || width < 1) return null;

  const maximumColumns = 4096;
  const requiredColumns = Math.min(maximumColumns, Math.ceil(width));
  const maximumRequestDuration = Math.max(visibleDuration,
    visibleDuration * maximumColumns / requiredColumns - 0.002);
  const overscan = Math.min(visibleDuration, Math.max(0, (maximumRequestDuration - visibleDuration) / 2));
  const before = scrollDirection === -1 ? overscan * 2 : scrollDirection === 1 ? 0 : overscan;
  const after = scrollDirection === 1 ? overscan * 2 : scrollDirection === -1 ? 0 : overscan;
  const maximumMediaDuration = Number.isFinite(mediaDuration) && mediaDuration > 0 ? mediaDuration : Infinity;
  const minimumTime = Math.max(0, bounds && Number.isFinite(bounds.start) ? bounds.start : 0);
  const maximumTime = Math.min(maximumMediaDuration,
    bounds && Number.isFinite(bounds.end) ? bounds.end : maximumMediaDuration);
  if (viewport.start < minimumTime || viewport.end > maximumTime || maximumTime <= minimumTime) return null;
  const start = Math.max(minimumTime, viewport.start - before);
  const end = Math.min(maximumTime, viewport.end + after);
  const duration = end - start;
  if (!(duration > 0)) return null;

  const columns = Math.max(requiredColumns, Math.ceil(width * duration / visibleDuration));
  return { start, end, duration, columns: Math.min(maximumColumns, columns) };
}

/** Resolve a visible audio time to its absolute source column in a buffered FFT result. */
export function aegSpectrumSourceColumnAtTime(data: AudioSpectrumResult | null, time: number): number {
  if (!data || !Number.isFinite(data.start) || !Number.isFinite(data.duration) || data.duration <= 0
    || !Number.isInteger(data.columns) || data.columns < 1 || !Number.isFinite(time)
    || time < data.start || time >= data.start + data.duration) return -1;
  return Math.min(data.columns - 1, Math.floor((time - data.start) / data.duration * data.columns));
}

/** Buffered spectrum can be reused while a viewport moves inside its absolute time range. */
export function aegSpectrumCoversViewport(
  data: AudioSpectrumResult | null,
  viewport: AegAudioTimeViewport,
  minimumColumns = 0,
): boolean {
  const viewportDuration = viewport.end - viewport.start;
  // AudioSpectrum normalizes the requested start/duration to millisecond precision.
  const timeTolerance = 0.001 + 1e-9;
  const densityDuration = Math.max(viewportDuration, data?.duration ? data.duration - timeTolerance : viewportDuration);
  return !!data && Number.isFinite(data.start) && Number.isFinite(data.duration) && data.duration > 0
    && Number.isFinite(viewport.start) && Number.isFinite(viewport.end) && viewportDuration > 0
    && data.start <= viewport.start + timeTolerance && data.start + data.duration + timeTolerance >= viewport.end
    && data.columns * viewportDuration / densityDuration + 1e-9 >= minimumColumns;
}

export function aegSpectrumIntersectsViewport(data: AudioSpectrumResult | null, viewport: AegAudioTimeViewport): boolean {
  return !!data && Number.isFinite(data.start) && Number.isFinite(data.duration) && data.duration > 0
    && Number.isFinite(viewport.start) && Number.isFinite(viewport.end) && viewport.end > viewport.start
    && data.start < viewport.end && data.start + data.duration > viewport.start;
}

/** Draw raw cached spectrum magnitudes; parameters and state colors are applied only at paint time. */
export function drawAegSpectrum(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  data: AudioSpectrumResult | null,
  gain: number,
  stateAtColumn: (column: number) => AegAudioVisualState = () => "normal",
  skin: AudioVisualSkin = "aeg",
  viewport?: AegAudioTimeViewport,
) {
  canvas.width = width;
  canvas.height = height;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const bitmapWidth = canvas.width;
  const bitmapHeight = canvas.height;
  const context = canvas.getContext("2d");
  if (!context) return;
  let magnitudes: Float32Array;
  if (data) {
    const encoded = data.magnitudes ?? "";
    const cached = decodedMagnitudesByResult.get(data);
    if (cached && cached.encoded === encoded) {
      magnitudes = cached.values;
    } else {
      magnitudes = encoded ? decodeMagnitudes(encoded) : new Float32Array();
      decodedMagnitudesByResult.set(data, { encoded, values: magnitudes });
    }
  } else {
    magnitudes = new Float32Array();
  }
  const bins = Math.max(0, data?.bins ?? 0);
  const columnCount = Math.max(0, data?.columns ?? 0);
  const samples = Array.from({ length: bitmapHeight }, (_, y) => data && bins > 0
    ? aegSpectrumPixelSample(data.sampleRate, bins, bitmapHeight, y)
    : null);
  const pixels = context.createImageData(bitmapWidth, bitmapHeight);
  for (let x = 0; x < bitmapWidth; x++) {
    const state = stateAtColumn(x);
    const viewportTime = viewport && Number.isFinite(viewport.start) && Number.isFinite(viewport.end)
      ? viewport.start + (x + 0.5) * (viewport.end - viewport.start) / Math.max(1, bitmapWidth)
      : null;
    const column = viewportTime === null
      ? Math.min(columnCount - 1, Math.floor(x * columnCount / Math.max(1, bitmapWidth)))
      : aegSpectrumSourceColumnAtTime(data, viewportTime);
    const palette = skin === "nnk" ? nnkSpectrumPalette : spectrumPalette(state);
    for (let y = 0; y < bitmapHeight; y++) {
      const sample = column >= 0 ? samples[y] : null;
      let magnitude = 0;
      if (sample?.kind === "interpolate") {
        const lower = magnitudes[column * bins + sample.lowerBin] ?? 0;
        const upper = magnitudes[column * bins + sample.upperBin] ?? 0;
        magnitude = lower + sample.mix * (upper - lower);
      } else if (sample?.kind === "maximum") {
        for (let bin = sample.firstBin; bin < sample.endBin; bin++) {
          magnitude = Math.max(magnitude, magnitudes[column * bins + bin] ?? 0);
        }
      }
      const intensity = Math.max(0, Math.min(1, Number.isFinite(magnitude * gain) ? magnitude * gain : 0));
      const paletteIndex = skin === "nnk"
        ? Math.floor(intensity * 255)
        : Math.min(spectrumPaletteFactor, Math.floor(intensity * spectrumPaletteFactor));
      const paletteOffset = paletteIndex * 3;
      const pixelOffset = (y * bitmapWidth + x) * 4;
      pixels.data[pixelOffset] = palette[paletteOffset];
      pixels.data[pixelOffset + 1] = palette[paletteOffset + 1];
      pixels.data[pixelOffset + 2] = palette[paletteOffset + 2];
      pixels.data[pixelOffset + 3] = 255;
    }
  }
  context.putImageData(pixels, 0, 0);
}

/** Aeg's vertical zoom slider is 0..100; its live gain position clamps to 1..100. */
export function aegVerticalGain(position: number): number {
  return Math.pow(Math.max(1, Math.min(100, Number.isFinite(position) ? position : 50)) / 50, 3);
}

/** HTML media playback uses Aeg's cubic volume curve until the browser's 1× ceiling. */
export function aegMediaElementVolume(position: number): number {
  const boundedPosition = Math.max(0, Math.min(100, Number.isFinite(position) ? position : 50));
  return Math.min(1, Math.pow(boundedPosition / 50, 3));
}
