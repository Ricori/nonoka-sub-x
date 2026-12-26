import { createStore } from "../common/createStore.ts";
import { AEG_COMMANDS, aegCommandStore, configuredAegShortcutBindings, type AegCommandID, type AegCommandScope, type AegShortcutProfile } from "./aegCommands.ts";

export type AegShortcutMap = Record<AegCommandScope, Partial<Record<string, string[]>>>;
export interface AegShortcutConflict { shortcut: string; commandIDs: AegCommandID[]; }

const scopes: readonly AegCommandScope[] = [
  "always", "default", "audio", "video", "subtitle-grid", "subtitle-edit-box",
  "styling-assistant", "translation-assistant",
];

/** 上游每个焦点域都是独立的键位表，同一命令可以在多个域出现。 */
export const DEFAULT_AEG_SHORTCUTS: AegShortcutMap = Object.fromEntries(scopes.map(scope => [
  scope,
  Object.fromEntries(AEG_COMMANDS.filter(command => command.scopes.includes(scope)).map(command => [
    command.id, command.shortcutBindings.filter(binding => binding.scopes.includes(scope)).map(binding => binding.shortcut),
  ])),
])) as AegShortcutMap;

const STORAGE_KEY = "nonoka-aeg-shortcuts-v2";
const LEGACY_STORAGE_KEY = "nonoka-aeg-shortcuts-v1";
const OPTIONS_KEY = "nonoka-aeg-hotkey-options-v1";
const legacyFlattenedDefaults: Partial<Record<AegCommandID, readonly string[]>> = {
  "video/frame/prev": ["Ctrl+KP_4", "Left"],
  "video/frame/next": ["Ctrl+KP_6", "Right"],
};
const knownCommandIDs = new Set<string>(AEG_COMMANDS.map(command => command.id));

export function cloneAegShortcutMap(shortcuts: AegShortcutMap): AegShortcutMap {
  return Object.fromEntries(scopes.map(scope => [scope,
    Object.fromEntries(Object.entries(shortcuts[scope]).map(([id, keys]) => [id, [...(keys ?? [])]])),
  ])) as AegShortcutMap;
}

/** v1 只有命令 ID；尽量保持用户键位，并把它们归回原始焦点域。 */
export function migrateLegacyAegShortcuts(legacy: unknown): AegShortcutMap {
  const result = cloneAegShortcutMap(DEFAULT_AEG_SHORTCUTS);
  if (!legacy || typeof legacy !== "object") return result;
  const values = legacy as Record<string, unknown>;
  for (const command of AEG_COMMANDS) {
    const keys = values[command.id];
    if (!Array.isArray(keys) || !keys.every((key: unknown) => typeof key === "string")) continue;
    const defaultKeys = legacyFlattenedDefaults[command.id] ?? command.defaultShortcuts;
    if (keys.length === defaultKeys.length && keys.every((key: string, index: number) => key === defaultKeys[index])) continue;
    const fallback = command.scopes.find(scope => scope !== "always" && scope !== "default")
      ?? command.scopes.find(scope => scope !== "always") ?? command.scopes[0];
    const allocated = Object.fromEntries(command.scopes.map(scope => [scope, [] as string[]])) as Partial<Record<AegCommandScope, string[]>>;
    for (const key of keys) {
      const original = command.shortcutBindings.find(binding => binding.shortcut === key);
      allocated[original?.scopes[0] ?? fallback]?.push(key);
    }
    for (const scope of command.scopes) result[scope][command.id] = allocated[scope] ?? [];
  }
  for (const [id, keys] of Object.entries(values)) {
    if (!knownCommandIDs.has(id) && Array.isArray(keys) && keys.every((key: unknown) => typeof key === "string")) {
      result.default[id] = [...keys];
    }
  }
  return result;
}

function load(): AegShortcutMap {
  const result = cloneAegShortcutMap(DEFAULT_AEG_SHORTCUTS);
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (stored && typeof stored === "object") {
      for (const scope of scopes) {
        const storedScope = stored[scope];
        if (!storedScope || typeof storedScope !== "object" || Array.isArray(storedScope)) continue;
        for (const [id, keys] of Object.entries(storedScope)) {
          if (Array.isArray(keys) && keys.every((key: unknown) => typeof key === "string")) result[scope][id] = [...keys];
        }
      }
      return result;
    }
    // v1 把多域键位摊平成一列；按仍可识别的原键位分配，新增键归入命令主区域。
    return migrateLegacyAegShortcuts(JSON.parse(localStorage.getItem(LEGACY_STORAGE_KEY) || "null"));
  } catch { return result; }
}

function persist(shortcuts: AegShortcutMap) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(shortcuts)); } catch { /* 保留本次会话设置。 */ }
}

export const aegShortcutStore = createStore<{ shortcuts: AegShortcutMap }>({ shortcuts: load() });

/** 整份 Aeg 键位表一次性替换，供选项窗口 Apply/OK 提交草稿。 */
export function replaceAegShortcuts(shortcuts: AegShortcutMap) {
  const next = cloneAegShortcutMap(shortcuts);
  persist(next);
  aegShortcutStore.set({ shortcuts: next });
}

export function setAegShortcut(scope: AegCommandScope, id: AegCommandID, shortcuts: string[]) {
  aegShortcutStore.set(state => {
    const next = cloneAegShortcutMap(state.shortcuts);
    next[scope][id] = shortcuts.map(shortcut => shortcut.trim()).filter(Boolean);
    persist(next);
    return { shortcuts: next };
  });
}

export function resetAegShortcuts() {
  replaceAegShortcuts(DEFAULT_AEG_SHORTCUTS);
}

function loadOptions() {
  try {
    return { medusaTimingHotkeys: JSON.parse(localStorage.getItem(OPTIONS_KEY) || "null")?.medusaTimingHotkeys === true };
  } catch { return { medusaTimingHotkeys: false }; }
}

export const aegHotkeyOptionsStore = createStore(loadOptions());
export function setAegMedusaTimingHotkeys(enabled: boolean) {
  try { localStorage.setItem(OPTIONS_KEY, JSON.stringify({ medusaTimingHotkeys: enabled })); } catch { /* 保留本次会话设置。 */ }
  aegHotkeyOptionsStore.set({ medusaTimingHotkeys: enabled });
  aegCommandStore.set(state => ({ revision: state.revision + 1 }));
}

function scopesOverlap(left: readonly AegCommandScope[], right: readonly AegCommandScope[]) {
  if (left.includes("always") || right.includes("always")) return true;
  if (left.includes("default") || right.includes("default")) return true;
  return left.some(scope => right.includes(scope));
}

/** 同域重复或新增的跨域遮蔽键位报告冲突；上游原始的跨域键位保持原样。 */
export function findAegShortcutConflicts(shortcuts: AegShortcutProfile): AegShortcutConflict[] {
  interface Binding { id: AegCommandID; scopes: readonly AegCommandScope[]; original: boolean; }
  const byShortcut = new Map<string, Binding[]>();
  for (const command of AEG_COMMANDS) {
    const bindings = configuredAegShortcutBindings(command, shortcuts);
    for (const binding of bindings) {
      const normalized = binding.shortcut.trim().toLowerCase();
      if (!normalized) continue;
      const scope = binding.scopes[0];
      const original = (DEFAULT_AEG_SHORTCUTS[scope]?.[command.id] ?? []).includes(binding.shortcut);
      byShortcut.set(normalized, [...(byShortcut.get(normalized) ?? []), { id: command.id, scopes: binding.scopes, original }]);
    }
  }
  return [...byShortcut.entries()].flatMap(([shortcut, bindings]) => {
    const conflicting = bindings.filter((left, index) => bindings.some((right, otherIndex) =>
      otherIndex !== index && left.id !== right.id && !(left.original && right.original)
      && scopesOverlap(left.scopes, right.scopes)));
    const commandIDs = [...new Set(conflicting.map(binding => binding.id))];
    return commandIDs.length > 1 ? [{ shortcut, commandIDs }] : [];
  });
}
