import type { Rgba } from "../../../subtitles/color";

export type ScreenColorSample = {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Go serializes []byte event fields as base64. */
  pixels: string;
};

export type AegScreenColorPickerEvent =
  | { sessionId: string; type: "move" | "confirm"; sample: ScreenColorSample | null }
  | { sessionId: string; type: "cancel" }
  | { sessionId: string; type: "error"; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readScreenColorSample(value: Record<string, unknown>): ScreenColorSample | null {
  if (typeof value.x !== "number" || !Number.isFinite(value.x)
    || typeof value.y !== "number" || !Number.isFinite(value.y)
    || typeof value.width !== "number" || !Number.isInteger(value.width) || value.width <= 0
    || typeof value.height !== "number" || !Number.isInteger(value.height) || value.height <= 0
    || typeof value.pixels !== "string") return null;
  return { x: value.x, y: value.y, width: value.width, height: value.height, pixels: value.pixels };
}

export function readAegScreenColorPickerEvent(value: unknown): AegScreenColorPickerEvent | null {
  if (!isRecord(value) || typeof value.sessionId !== "string" || !value.sessionId) return null;
  if (value.type === "cancel") return { sessionId: value.sessionId, type: "cancel" };
  if (value.type === "error") return {
    sessionId: value.sessionId, type: "error", error: typeof value.error === "string" ? value.error : "",
  };
  if (value.type === "move" || value.type === "confirm") return {
    sessionId: value.sessionId, type: value.type, sample: readScreenColorSample(value),
  };
  return null;
}

export function decodeScreenColorPixels(sample: ScreenColorSample): Uint8ClampedArray | null {
  if (!Number.isInteger(sample.width) || !Number.isInteger(sample.height)
    || sample.width <= 0 || sample.height <= 0 || sample.width * sample.height > 4096) return null;
  try {
    const binary = atob(sample.pixels);
    if (binary.length !== sample.width * sample.height * 4) return null;
    const bytes = new Uint8ClampedArray(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function centerScreenColor(sample: ScreenColorSample, pixels: Uint8ClampedArray, opacity: number): Rgba | null {
  if (pixels.length !== sample.width * sample.height * 4) return null;
  const x = Math.floor(sample.width / 2);
  const y = Math.floor(sample.height / 2);
  const offset = (y * sample.width + x) * 4;
  return { r: pixels[offset], g: pixels[offset + 1], b: pixels[offset + 2], a: opacity };
}
