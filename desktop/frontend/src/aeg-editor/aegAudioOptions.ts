import { createStore } from "../common/createStore.ts";
import { DEFAULT_AEG_AUDIO_LEAD_IN_MS, DEFAULT_AEG_AUDIO_LEAD_OUT_MS } from "./aegAudioDefaults.ts";

export const MIN_AEG_AUDIO_LEAD_MS = 0;
export const MAX_AEG_AUDIO_LEAD_MS = 36000;

export function parseAegAudioLeadMilliseconds(value: unknown): number | undefined {
  const milliseconds = typeof value === "number" ? value
    : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isInteger(milliseconds) && milliseconds >= MIN_AEG_AUDIO_LEAD_MS
    && milliseconds <= MAX_AEG_AUDIO_LEAD_MS ? milliseconds : undefined;
}

export interface AegAudioOptions {
  snapEnabled: boolean;
  snapDistancePixels: number;
  showVideoPosition: boolean;
  autoFocus: boolean;
  leadInMs: number;
  leadOutMs: number;
  /** Shared setting read by the explicit audio/commit command. */
  nextLineOnCommit: boolean;
  autoScroll: boolean;
  autoCommit: boolean;
  horizontalZoom: number;
  verticalZoom: number;
  volume: number;
}

export const DEFAULT_AEG_AUDIO_OPTIONS: AegAudioOptions = {
  snapEnabled: true,
  snapDistancePixels: 8,
  showVideoPosition: true,
  autoFocus: false,
  leadInMs: DEFAULT_AEG_AUDIO_LEAD_IN_MS,
  leadOutMs: DEFAULT_AEG_AUDIO_LEAD_OUT_MS,
  nextLineOnCommit: true,
  autoScroll: true,
  autoCommit: false,
  horizontalZoom: 0,
  verticalZoom: 50,
  volume: 50,
};

const STORAGE_KEY = "nonoka-aeg-audio-options-v1";

export function parseAegAudioOptions(value: unknown): AegAudioOptions {
  const options = value && typeof value === "object" ? value as Partial<AegAudioOptions> : {};
  return {
    snapEnabled: typeof options.snapEnabled === "boolean"
      ? options.snapEnabled : DEFAULT_AEG_AUDIO_OPTIONS.snapEnabled,
    snapDistancePixels: typeof options.snapDistancePixels === "number"
      && Number.isInteger(options.snapDistancePixels) && options.snapDistancePixels >= 0 && options.snapDistancePixels <= 25
      ? options.snapDistancePixels : DEFAULT_AEG_AUDIO_OPTIONS.snapDistancePixels,
    showVideoPosition: typeof options.showVideoPosition === "boolean"
      ? options.showVideoPosition : DEFAULT_AEG_AUDIO_OPTIONS.showVideoPosition,
    autoFocus: typeof options.autoFocus === "boolean"
      ? options.autoFocus : DEFAULT_AEG_AUDIO_OPTIONS.autoFocus,
    leadInMs: parseAegAudioLeadMilliseconds(options.leadInMs) ?? DEFAULT_AEG_AUDIO_OPTIONS.leadInMs,
    leadOutMs: parseAegAudioLeadMilliseconds(options.leadOutMs) ?? DEFAULT_AEG_AUDIO_OPTIONS.leadOutMs,
    nextLineOnCommit: typeof options.nextLineOnCommit === "boolean"
      ? options.nextLineOnCommit : DEFAULT_AEG_AUDIO_OPTIONS.nextLineOnCommit,
    autoScroll: typeof options.autoScroll === "boolean"
      ? options.autoScroll : DEFAULT_AEG_AUDIO_OPTIONS.autoScroll,
    autoCommit: typeof options.autoCommit === "boolean"
      ? options.autoCommit : DEFAULT_AEG_AUDIO_OPTIONS.autoCommit,
    horizontalZoom: typeof options.horizontalZoom === "number" && Number.isInteger(options.horizontalZoom)
      && options.horizontalZoom >= -50 && options.horizontalZoom <= 30
      ? options.horizontalZoom : DEFAULT_AEG_AUDIO_OPTIONS.horizontalZoom,
    verticalZoom: typeof options.verticalZoom === "number" && Number.isInteger(options.verticalZoom)
      && options.verticalZoom >= 0 && options.verticalZoom <= 100
      ? options.verticalZoom : DEFAULT_AEG_AUDIO_OPTIONS.verticalZoom,
    volume: typeof options.volume === "number" && Number.isInteger(options.volume)
      && options.volume >= 0 && options.volume <= 100
      ? options.volume : DEFAULT_AEG_AUDIO_OPTIONS.volume,
  };
}

function load(): AegAudioOptions {
  try { return parseAegAudioOptions(JSON.parse(localStorage.getItem(STORAGE_KEY) || "null")); }
  catch { return { ...DEFAULT_AEG_AUDIO_OPTIONS }; }
}

function persist(options: AegAudioOptions): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(options)); } catch { /* 保留本次会话设置。 */ }
}

export const aegAudioOptionsStore = createStore<AegAudioOptions>(load());

export function setAegAudioOptions(options: AegAudioOptions): void {
  const next = parseAegAudioOptions(options);
  persist(next);
  aegAudioOptionsStore.set(next);
}
