import { DEFAULT_AEG_CHARACTER_OPTIONS, aegCharacterOptionsStore, setAegCharacterOptions, type AegCharacterOptions } from "./aegCharacterOptions.ts";
import { aegAudioOptionsStore, DEFAULT_AEG_AUDIO_OPTIONS, setAegAudioOptions, type AegAudioOptions } from "./aegAudioOptions.ts";
import { aegVideoOptionsStore, DEFAULT_AEG_VIDEO_OPTIONS, setAegVideoOptions, type AegVideoOptions } from "./aegVideoOptions.ts";
import { aegAssTextOptionsStore, DEFAULT_AEG_ASS_TEXT_OPTIONS, setAegAssTextOptions } from "./aegAssTextOptions.ts";
import type { AegCommandScope } from "./aegCommands.ts";
import {
  DEFAULT_AEG_SHORTCUTS,
  aegHotkeyOptionsStore,
  aegShortcutStore,
  cloneAegShortcutMap,
  replaceAegShortcuts,
  setAegMedusaTimingHotkeys,
  type AegShortcutMap,
} from "./aegShortcuts.ts";

export type AegPreferencePageContent = "audio" | "video" | "interface" | "hotkeys";

export interface AegPreferencePage {
  id: string;
  label: string;
  content: AegPreferencePageContent;
  children: readonly AegPreferencePage[];
}

/** 仅列出当前提供可调选项的页面，并保留 f437ba4 的一级/子页层级。 */
export const AEG_PREFERENCE_TREE: readonly AegPreferencePage[] = [
  { id: "audio", label: "音频", content: "audio", children: [] },
  { id: "video", label: "视频", content: "video", children: [] },
  {
    id: "interface", label: "界面", content: "interface", children: [
      { id: "hotkeys", label: "快捷键", content: "hotkeys", children: [] },
    ],
  },
];

export interface AegPreferencesDraft {
  shortcuts: AegShortcutMap;
  medusaTimingHotkeys: boolean;
  audioOptions: AegAudioOptions;
  videoOptions: AegVideoOptions;
  characterOptions: AegCharacterOptions;
  syntaxHighlightEnabled: boolean;
  callTipsEnabled: boolean;
}

function copyDraft(draft: AegPreferencesDraft): AegPreferencesDraft {
  return {
    shortcuts: cloneAegShortcutMap(draft.shortcuts),
    medusaTimingHotkeys: draft.medusaTimingHotkeys,
    audioOptions: { ...draft.audioOptions },
    videoOptions: { ...draft.videoOptions },
    characterOptions: { ...draft.characterOptions },
    syntaxHighlightEnabled: draft.syntaxHighlightEnabled,
    callTipsEnabled: draft.callTipsEnabled,
  };
}

export function readAegPreferences(): AegPreferencesDraft {
  return {
    shortcuts: cloneAegShortcutMap(aegShortcutStore.get().shortcuts),
    medusaTimingHotkeys: aegHotkeyOptionsStore.get().medusaTimingHotkeys,
    audioOptions: { ...aegAudioOptionsStore.get() },
    videoOptions: { ...aegVideoOptionsStore.get() },
    characterOptions: { ...aegCharacterOptionsStore.get() },
    ...aegAssTextOptionsStore.get(),
  };
}

export function cloneAegPreferencesDraft(draft: AegPreferencesDraft): AegPreferencesDraft {
  return copyDraft(draft);
}

function withBindings(
  draft: AegPreferencesDraft,
  scope: AegCommandScope,
  commandID: string,
  shortcuts: string[],
): AegPreferencesDraft {
  const next = copyDraft(draft);
  next.shortcuts[scope][commandID] = shortcuts;
  return next;
}

/** New：新增一个实际作用域中的快捷键绑定，不会改动已提交方案。 */
export function addAegShortcutBinding(
  draft: AegPreferencesDraft,
  scope: AegCommandScope,
  commandID: string,
  shortcut: string,
): AegPreferencesDraft {
  const key = shortcut.trim();
  if (!key) return draft;
  const current = draft.shortcuts[scope][commandID] ?? [];
  if (current.some(existing => existing.toLowerCase() === key.toLowerCase())) return draft;
  return withBindings(draft, scope, commandID, [...current, key]);
}

/** Edit：替换指定命令与焦点域中的单个键位；清空等同于移除该绑定。 */
export function updateAegShortcutBinding(
  draft: AegPreferencesDraft,
  scope: AegCommandScope,
  commandID: string,
  index: number,
  shortcut: string,
): AegPreferencesDraft {
  const current = draft.shortcuts[scope][commandID] ?? [];
  if (index < 0 || index >= current.length) return draft;
  const key = shortcut.trim();
  if (key && current.some((existing, at) => at !== index && existing.toLowerCase() === key.toLowerCase())) return draft;
  const next = [...current];
  if (key) next[index] = key;
  else next.splice(index, 1);
  return withBindings(draft, scope, commandID, next);
}

/** Delete：只移除选中的单个键位，保留同命令的其它绑定。 */
export function removeAegShortcutBinding(
  draft: AegPreferencesDraft,
  scope: AegCommandScope,
  commandID: string,
  index: number,
): AegPreferencesDraft {
  const current = draft.shortcuts[scope][commandID] ?? [];
  if (index < 0 || index >= current.length) return draft;
  const next = [...current];
  next.splice(index, 1);
  return withBindings(draft, scope, commandID, next);
}

export function areAegPreferencesEqual(left: AegPreferencesDraft, right: AegPreferencesDraft): boolean {
  return left.medusaTimingHotkeys === right.medusaTimingHotkeys
    && left.syntaxHighlightEnabled === right.syntaxHighlightEnabled
    && left.callTipsEnabled === right.callTipsEnabled
    && JSON.stringify(left.shortcuts) === JSON.stringify(right.shortcuts)
    && JSON.stringify(left.audioOptions) === JSON.stringify(right.audioOptions)
    && JSON.stringify(left.videoOptions) === JSON.stringify(right.videoOptions)
    && JSON.stringify(left.characterOptions) === JSON.stringify(right.characterOptions);
}

/** Apply/OK 的唯一提交入口；Cancel 只丢弃 UI 持有的草稿，不调用此函数。 */
export function applyAegPreferencesDraft(draft: AegPreferencesDraft): AegPreferencesDraft {
  const current = readAegPreferences();
  if (JSON.stringify(current.shortcuts) !== JSON.stringify(draft.shortcuts)) replaceAegShortcuts(draft.shortcuts);
  if (current.medusaTimingHotkeys !== draft.medusaTimingHotkeys) setAegMedusaTimingHotkeys(draft.medusaTimingHotkeys);
  if (current.audioOptions.snapEnabled !== draft.audioOptions.snapEnabled
    || current.audioOptions.snapDistancePixels !== draft.audioOptions.snapDistancePixels
    || current.audioOptions.showVideoPosition !== draft.audioOptions.showVideoPosition
    || current.audioOptions.autoFocus !== draft.audioOptions.autoFocus
    || current.audioOptions.leadInMs !== draft.audioOptions.leadInMs
    || current.audioOptions.leadOutMs !== draft.audioOptions.leadOutMs) {
    // The Audio preferences page edits these fields; toolbar toggles and sliders remain immediate options.
    setAegAudioOptions({
      ...current.audioOptions,
      snapEnabled: draft.audioOptions.snapEnabled,
      snapDistancePixels: draft.audioOptions.snapDistancePixels,
      showVideoPosition: draft.audioOptions.showVideoPosition,
      autoFocus: draft.audioOptions.autoFocus,
      leadInMs: draft.audioOptions.leadInMs,
      leadOutMs: draft.audioOptions.leadOutMs,
    });
  }
  if (JSON.stringify(current.videoOptions) !== JSON.stringify(draft.videoOptions)) setAegVideoOptions(draft.videoOptions);
  if (JSON.stringify(current.characterOptions) !== JSON.stringify(draft.characterOptions)) {
    setAegCharacterOptions(draft.characterOptions);
  }
  if (current.syntaxHighlightEnabled !== draft.syntaxHighlightEnabled
    || current.callTipsEnabled !== draft.callTipsEnabled) {
    setAegAssTextOptions({
      syntaxHighlightEnabled: draft.syntaxHighlightEnabled,
      callTipsEnabled: draft.callTipsEnabled,
    });
  }
  return readAegPreferences();
}

/** 显式确认后的 Restore Defaults：范围仅限本页管理的 Aeg 设置。 */
export function resetAegPreferencesDefaults(): AegPreferencesDraft {
  replaceAegShortcuts(DEFAULT_AEG_SHORTCUTS);
  setAegMedusaTimingHotkeys(false);
  setAegAudioOptions(DEFAULT_AEG_AUDIO_OPTIONS);
  setAegVideoOptions(DEFAULT_AEG_VIDEO_OPTIONS);
  setAegCharacterOptions(DEFAULT_AEG_CHARACTER_OPTIONS);
  setAegAssTextOptions(DEFAULT_AEG_ASS_TEXT_OPTIONS);
  return readAegPreferences();
}
