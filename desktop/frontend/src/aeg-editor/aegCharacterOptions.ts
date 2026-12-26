import { createStore } from "../common/createStore.ts";
import { AEG_CHARACTER_LIMIT, DEFAULT_AEG_CHARACTER_COUNT_OPTIONS, type AegCharacterCountOptions } from "./aegEventFields.ts";

export interface AegCharacterOptions extends AegCharacterCountOptions {
  limit: number;
}

export const DEFAULT_AEG_CHARACTER_OPTIONS: AegCharacterOptions = {
  limit: AEG_CHARACTER_LIMIT,
  ...DEFAULT_AEG_CHARACTER_COUNT_OPTIONS,
};

const STORAGE_KEY = "nonoka-aeg-character-options-v1";

/** Aeg 3.4.2 Preferences::OptionAdd 的字符上限范围是 0–1000；0 关闭阈值提示。 */
export function parseAegCharacterOptions(value: unknown): AegCharacterOptions {
  const options = value && typeof value === "object" ? value as Partial<AegCharacterOptions> : {};
  return {
    limit: typeof options.limit === "number" && Number.isInteger(options.limit) && options.limit >= 0 && options.limit <= 1000
      ? options.limit : DEFAULT_AEG_CHARACTER_OPTIONS.limit,
    ignoreWhitespace: typeof options.ignoreWhitespace === "boolean"
      ? options.ignoreWhitespace : DEFAULT_AEG_CHARACTER_OPTIONS.ignoreWhitespace,
    ignorePunctuation: typeof options.ignorePunctuation === "boolean"
      ? options.ignorePunctuation : DEFAULT_AEG_CHARACTER_OPTIONS.ignorePunctuation,
  };
}

function load(): AegCharacterOptions {
  try { return parseAegCharacterOptions(JSON.parse(localStorage.getItem(STORAGE_KEY) || "null")); }
  catch { return { ...DEFAULT_AEG_CHARACTER_OPTIONS }; }
}

export const aegCharacterOptionsStore = createStore<AegCharacterOptions>(load());

export function setAegCharacterOptions(patch: Partial<AegCharacterOptions>) {
  aegCharacterOptionsStore.set(current => {
    const next = parseAegCharacterOptions({ ...current, ...patch });
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* 本次会话内仍保留设置。 */ }
    return next;
  });
}
