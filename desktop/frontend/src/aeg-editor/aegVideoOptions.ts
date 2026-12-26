import { createStore } from "../common/createStore.ts";

export interface AegVideoOptions {
  subtitleSyncEnabled: boolean;
}

export const DEFAULT_AEG_VIDEO_OPTIONS: AegVideoOptions = {
  subtitleSyncEnabled: true,
};

const STORAGE_KEY = "nonoka-aeg-video-options-v1";

export function parseAegVideoOptions(value: unknown): AegVideoOptions {
  const options = value && typeof value === "object" ? value as Partial<AegVideoOptions> : {};
  return {
    subtitleSyncEnabled: typeof options.subtitleSyncEnabled === "boolean"
      ? options.subtitleSyncEnabled : DEFAULT_AEG_VIDEO_OPTIONS.subtitleSyncEnabled,
  };
}

function load(): AegVideoOptions {
  try { return parseAegVideoOptions(JSON.parse(localStorage.getItem(STORAGE_KEY) || "null")); }
  catch { return { ...DEFAULT_AEG_VIDEO_OPTIONS }; }
}

function persist(options: AegVideoOptions): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(options)); } catch { /* 保留本次会话设置。 */ }
}

export const aegVideoOptionsStore = createStore<AegVideoOptions>(load());

export function setAegVideoOptions(options: AegVideoOptions): void {
  const next = parseAegVideoOptions(options);
  persist(next);
  aegVideoOptionsStore.set(next);
}
