import { createStore } from "../common/createStore.ts";

export interface AegAssTextOptions {
  syntaxHighlightEnabled: boolean;
  callTipsEnabled: boolean;
}

export const DEFAULT_AEG_ASS_TEXT_OPTIONS: AegAssTextOptions = {
  syntaxHighlightEnabled: true,
  callTipsEnabled: false,
};

const STORAGE_KEY = "nonoka-aeg-ass-text-options-v1";
const LEGACY_SYNTAX_KEY = "nonoka.aeg.syntaxHighlightEnabled";
const LEGACY_CALL_TIPS_KEY = "nonoka.aeg.callTipsEnabled";

export function parseAegAssTextOptions(value: unknown): AegAssTextOptions {
  const options = value && typeof value === "object" ? value as Partial<AegAssTextOptions> : {};
  return {
    syntaxHighlightEnabled: typeof options.syntaxHighlightEnabled === "boolean"
      ? options.syntaxHighlightEnabled : DEFAULT_AEG_ASS_TEXT_OPTIONS.syntaxHighlightEnabled,
    callTipsEnabled: typeof options.callTipsEnabled === "boolean"
      ? options.callTipsEnabled : DEFAULT_AEG_ASS_TEXT_OPTIONS.callTipsEnabled,
  };
}

function persist(options: AegAssTextOptions) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(options)); } catch { /* 本次会话内仍保留设置。 */ }
}

function load(): AegAssTextOptions {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored !== null) return parseAegAssTextOptions(JSON.parse(stored));

    const legacySyntax = localStorage.getItem(LEGACY_SYNTAX_KEY);
    const legacyCallTips = localStorage.getItem(LEGACY_CALL_TIPS_KEY);
    if (legacySyntax === null && legacyCallTips === null) return { ...DEFAULT_AEG_ASS_TEXT_OPTIONS };

    const migrated = {
      syntaxHighlightEnabled: legacySyntax === null
        ? DEFAULT_AEG_ASS_TEXT_OPTIONS.syntaxHighlightEnabled : legacySyntax !== "false",
      callTipsEnabled: legacyCallTips === null
        ? DEFAULT_AEG_ASS_TEXT_OPTIONS.callTipsEnabled : legacyCallTips === "true",
    };
    persist(migrated);
    return migrated;
  } catch {
    return { ...DEFAULT_AEG_ASS_TEXT_OPTIONS };
  }
}

export const aegAssTextOptionsStore = createStore<AegAssTextOptions>(load());

export function setAegAssTextOptions(options: AegAssTextOptions) {
  const next = parseAegAssTextOptions(options);
  persist(next);
  aegAssTextOptionsStore.set(next);
}
