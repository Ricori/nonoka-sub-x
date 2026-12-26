import { createStore } from "../common/createStore.ts";

export interface AegStyleEditorPreferences {
  previewText: string;
  previewBackground: string;
}

export const DEFAULT_AEG_STYLE_EDITOR_PREFERENCES: AegStyleEditorPreferences = {
  previewText: "Aegisub\\N0123 日本語",
  previewBackground: "#303238",
};

const STORAGE_KEY = "nonoka-aeg-style-editor-v1";

export function parseAegStyleEditorPreferences(value: unknown): AegStyleEditorPreferences {
  const candidate = value && typeof value === "object" ? value as Partial<AegStyleEditorPreferences> : {};
  return {
    previewText: typeof candidate.previewText === "string"
      ? candidate.previewText : DEFAULT_AEG_STYLE_EDITOR_PREFERENCES.previewText,
    previewBackground: typeof candidate.previewBackground === "string" && /^#[\da-f]{6}$/i.test(candidate.previewBackground)
      ? candidate.previewBackground : DEFAULT_AEG_STYLE_EDITOR_PREFERENCES.previewBackground,
  };
}

function loadPreferences(): AegStyleEditorPreferences {
  try {
    if (typeof localStorage === "undefined") return { ...DEFAULT_AEG_STYLE_EDITOR_PREFERENCES };
    return parseAegStyleEditorPreferences(JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"));
  } catch { return { ...DEFAULT_AEG_STYLE_EDITOR_PREFERENCES }; }
}

export const aegStyleEditorPreferencesStore = createStore<AegStyleEditorPreferences>(loadPreferences());

/** Preview background changes persist immediately; preview text is saved when the editor closes. */
export function saveAegStyleEditorPreferences(patch: Partial<AegStyleEditorPreferences>) {
  const next = parseAegStyleEditorPreferences({ ...aegStyleEditorPreferencesStore.get(), ...patch });
  aegStyleEditorPreferencesStore.set(next);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* Keep the choice for this session. */ }
  return next;
}
