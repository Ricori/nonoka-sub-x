import { createStore } from "../../home/lib/createStore.ts";
import type { EditorMode } from "../mode.ts";

export type EditorShortcutAction =
  | "save" | "undo" | "redo" | "play" | "seekBack" | "seekForward"
  | "previous" | "next" | "setIn" | "setOut" | "newSegment" | "split" | "extend" | "delete" | "find";

export type EditorShortcutProfile = Record<EditorShortcutAction, string[]>;
export type EditorShortcutProfiles = Record<EditorMode, EditorShortcutProfile>;
type ShortcutEvent = Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "key" | "code">;

/** Canonical event used to check whether a profile already binds native NNK Ctrl+B. */
export const NNK_VIDEO_CUT_EVENT: ShortcutEvent = {
  ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "b", code: "KeyB",
};

/** NNK 方案逐项保留现有键位；Aeg 方案采用 Aegisub 3.4.2 默认快捷键中当前命令已支持的部分。 */
export const DEFAULT_EDITOR_SHORTCUT_PROFILES: EditorShortcutProfiles = {
  nnk: {
    save: ["Ctrl+S"], undo: ["Ctrl+Z"], redo: ["Ctrl+Y", "Ctrl+Shift+Z"], play: ["Space"],
    seekBack: ["ArrowLeft"], seekForward: ["ArrowRight"], previous: ["ArrowUp"], next: ["ArrowDown"],
    setIn: ["I"], setOut: ["O"], newSegment: ["N"], split: ["D"], extend: ["V"], delete: ["Delete"], find: ["Ctrl+F"],
  },
  aeg: {
    save: ["Ctrl+S", "F2"], undo: ["Ctrl+Z"], redo: ["Ctrl+Y"], play: ["R"],
    seekBack: ["ArrowLeft"], seekForward: ["ArrowRight"], previous: ["Z", "KP_0"], next: ["X", "KP_2"],
    setIn: ["KP_4"], setOut: ["KP_6"], newSegment: ["Ctrl+N"], split: ["Ctrl+I"], extend: ["V"], delete: ["Ctrl+Delete"], find: [],
  },
};

const SHORTCUTS_KEY = "nonoka-editor-shortcuts-v1";

function cloneProfiles(profiles: EditorShortcutProfiles): EditorShortcutProfiles {
  return {
    nnk: Object.fromEntries(Object.entries(profiles.nnk).map(([action, keys]) => [action, [...keys]])) as EditorShortcutProfile,
    aeg: Object.fromEntries(Object.entries(profiles.aeg).map(([action, keys]) => [action, [...keys]])) as EditorShortcutProfile,
  };
}

function loadProfiles(): EditorShortcutProfiles {
  try {
    const stored = JSON.parse(localStorage.getItem(SHORTCUTS_KEY) || "null");
    if (!stored || typeof stored !== "object") return cloneProfiles(DEFAULT_EDITOR_SHORTCUT_PROFILES);
    const defaults = cloneProfiles(DEFAULT_EDITOR_SHORTCUT_PROFILES);
    for (const mode of ["nnk", "aeg"] as const) for (const action of Object.keys(defaults[mode]) as EditorShortcutAction[]) {
      if (Array.isArray(stored[mode]?.[action]) && stored[mode][action].every((key: unknown) => typeof key === "string")) {
        defaults[mode][action] = [...stored[mode][action]];
      }
    }
    return defaults;
  } catch {
    return cloneProfiles(DEFAULT_EDITOR_SHORTCUT_PROFILES);
  }
}

function persist(profiles: EditorShortcutProfiles) {
  try { localStorage.setItem(SHORTCUTS_KEY, JSON.stringify(profiles)); } catch { /* 本机存储不可用时保留本次会话设置。 */ }
}

export const editorShortcutStore = createStore<{ profiles: EditorShortcutProfiles }>({ profiles: loadProfiles() });

export function setEditorShortcut(mode: EditorMode, action: EditorShortcutAction, shortcuts: string[]) {
  editorShortcutStore.set(state => {
    const profiles = cloneProfiles(state.profiles);
    profiles[mode][action] = shortcuts.filter(Boolean);
    persist(profiles);
    return { profiles };
  });
}

export function resetEditorShortcutProfile(mode: EditorMode) {
  editorShortcutStore.set(state => {
    const profiles = cloneProfiles(state.profiles);
    profiles[mode] = cloneProfiles(DEFAULT_EDITOR_SHORTCUT_PROFILES)[mode];
    persist(profiles);
    return { profiles };
  });
}

export function shortcutMatches(event: ShortcutEvent, shortcuts: string[]) {
  const modifiers = `${event.ctrlKey || event.metaKey ? "Ctrl+" : ""}${event.shiftKey ? "Shift+" : ""}${event.altKey ? "Alt+" : ""}`;
  const keys = [event.code === "Space" ? "Space" : event.key.length === 1 ? event.key.toUpperCase() : event.key, event.code.replace("Numpad", "KP_")];
  return shortcuts.some(shortcut => keys.some(key => shortcut === modifiers + key));
}

/** True when any action in this profile already owns the canonical shortcut binding. */
export function profileClaimsShortcut(profile: EditorShortcutProfile, event: ShortcutEvent) {
  return Object.values(profile).some(shortcuts => shortcutMatches(event, shortcuts));
}
