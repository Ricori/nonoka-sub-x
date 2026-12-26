import assert from "node:assert/strict";
import test from "node:test";

const persisted = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem(key) { return persisted.get(key) ?? null; },
    setItem(key, value) { persisted.set(key, String(value)); },
    removeItem(key) { persisted.delete(key); },
    clear() { persisted.clear(); },
  },
});

const preferences = await import("../src/aeg-editor/aegPreferences.ts");
const aegCommands = await import("../src/aeg-editor/aegCommands.ts");
const aegShortcuts = await import("../src/aeg-editor/aegShortcuts.ts");
const aegCharacterOptions = await import("../src/aeg-editor/aegCharacterOptions.ts");
const aegAudioOptions = await import("../src/aeg-editor/aegAudioOptions.ts");
const aegVideoOptions = await import("../src/aeg-editor/aegVideoOptions.ts");
const aegAssTextOptions = await import("../src/aeg-editor/aegAssTextOptions.ts");
const nnkShortcuts = await import("../src/editor/store/shortcutStore.ts");

test("Lead 命令说明读取当前配置值", () => {
  const storageKey = "nonoka-aeg-audio-options-v1";
  const savedValue = persisted.get(storageKey);
  const before = aegAudioOptions.aegAudioOptionsStore.get();
  try {
    aegAudioOptions.setAegAudioOptions({ ...before, leadInMs: 5, leadOutMs: 150 });
    assert.equal(aegCommands.aegCommandDescription("time/lead/in"), "将活动行开始时间提前（5 毫秒）");
    assert.equal(aegCommands.aegCommandDescription("time/lead/out"), "将活动行结束时间延后（150 毫秒）");
    assert.equal(aegCommands.aegCommandDescription("time/lead/both"), "同时为活动行添加开始提前 5 毫秒及结束延后 150 毫秒");
  } finally {
    aegAudioOptions.setAegAudioOptions(before);
    if (savedValue === undefined) persisted.delete(storageKey);
    else persisted.set(storageKey, savedValue);
  }
});

const storageKeys = [
  "nonoka-aeg-shortcuts-v2",
  "nonoka-aeg-hotkey-options-v1",
  "nonoka-aeg-audio-options-v1",
  "nonoka-aeg-video-options-v1",
  "nonoka-aeg-character-options-v1",
  "nonoka-aeg-ass-text-options-v1",
];

function readAegStorage() {
  return storageKeys.map(key => persisted.get(key) ?? null);
}

test("设置分类保留 Aeg 3.4.2 一级页与子页层级", () => {
  assert.deepEqual(preferences.AEG_PREFERENCE_TREE.map(item => [item.id, item.children.map(child => child.id)]), [
    ["audio", []],
    ["video", []],
    ["interface", ["hotkeys"]],
  ]);
  assert.ok(preferences.AEG_PREFERENCE_TREE.every(item => item.content !== "unavailable"),
    "the navigation tree omits pages that have no delivered adjustable options");
  assert.equal(preferences.AEG_PREFERENCE_TREE.find(item => item.id === "interface")?.content, "interface");
  assert.equal(preferences.AEG_PREFERENCE_TREE.find(item => item.id === "video")?.content, "video");
});

test("视频自动定位默认开启，Apply/Cancel/Reset 与命令状态共用持久状态", () => {
  const before = preferences.readAegPreferences();
  assert.deepEqual(before.videoOptions, { subtitleSyncEnabled: true });
  assert.deepEqual(aegVideoOptions.parseAegVideoOptions({ subtitleSyncEnabled: "false" }),
    aegVideoOptions.DEFAULT_AEG_VIDEO_OPTIONS);

  let draft = preferences.cloneAegPreferencesDraft(before);
  draft.videoOptions = { subtitleSyncEnabled: false };
  assert.deepEqual(preferences.readAegPreferences().videoOptions, before.videoOptions,
    "Cancel leaves the persisted setting and live command state alone");
  assert.equal(persisted.get("nonoka-aeg-video-options-v1") ?? null, null);

  const revision = aegCommands.aegCommandStore.get().revision;
  preferences.applyAegPreferencesDraft(draft);
  assert.deepEqual(preferences.readAegPreferences().videoOptions, draft.videoOptions);
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-video-options-v1")), draft.videoOptions);
  assert.equal(aegCommands.aegCommandStore.get().revision, revision + 1,
    "Apply notifies command-state subscribers of the shared checked state");
  assert.deepEqual(preferences.readAegPreferences().videoOptions, draft.videoOptions,
    "reopening the options draft reads the saved value");

  const dispose = aegCommands.registerAegCommandHandler("video/opt/autoscroll", {
    execute: () => aegVideoOptions.setAegVideoOptions({
      subtitleSyncEnabled: !aegVideoOptions.aegVideoOptionsStore.get().subtitleSyncEnabled,
    }),
    checked: () => aegVideoOptions.aegVideoOptionsStore.get().subtitleSyncEnabled,
  });
  try {
    assert.equal(aegCommands.aegCommandState("video/opt/autoscroll").checked, false);
    aegCommands.executeAegCommand("video/opt/autoscroll");
    assert.equal(aegCommands.aegCommandState("video/opt/autoscroll").checked, true,
      "command execution writes the same option used by the button and preferences page");
  } finally { dispose(); }

  aegVideoOptions.setAegVideoOptions(aegVideoOptions.DEFAULT_AEG_VIDEO_OPTIONS);
  assert.deepEqual(preferences.readAegPreferences().videoOptions, aegVideoOptions.DEFAULT_AEG_VIDEO_OPTIONS);
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-video-options-v1")), aegVideoOptions.DEFAULT_AEG_VIDEO_OPTIONS);
});

test("音频选项页使用固定版吸附、悬停聚焦和 Lead 默认值并持久化", () => {
  const audioPage = preferences.AEG_PREFERENCE_TREE.find(item => item.id === "audio");
  assert.equal(audioPage?.content, "audio", "Aeg 原生 View → Options → Audio 页面应开放吸附设置");
  assert.deepEqual(aegAudioOptions.parseAegAudioOptions({ snapDistancePixels: 26 }),
    aegAudioOptions.DEFAULT_AEG_AUDIO_OPTIONS, "距离仅允许固定版 0–25 px 范围");
  assert.deepEqual(aegAudioOptions.parseAegAudioOptions({ autoFocus: true, leadInMs: 0, leadOutMs: 36000 }),
    { ...aegAudioOptions.DEFAULT_AEG_AUDIO_OPTIONS, autoFocus: true, leadInMs: 0, leadOutMs: 36000 },
    "悬停聚焦可开关，Lead 时长遵循固定版 0–36000 ms 范围");
  assert.deepEqual(aegAudioOptions.parseAegAudioOptions({ leadInMs: -1, leadOutMs: 36001 }),
    aegAudioOptions.DEFAULT_AEG_AUDIO_OPTIONS, "超出原生范围的 Lead 值回退到固定版默认值");
  assert.deepEqual(aegAudioOptions.parseAegAudioOptions({ snapEnabled: false, snapDistancePixels: 0 }),
    { ...aegAudioOptions.DEFAULT_AEG_AUDIO_OPTIONS, snapEnabled: false, snapDistancePixels: 0 },
    "缺失自动选项和滑块值采用固定版默认值");
  assert.deepEqual(aegAudioOptions.parseAegAudioOptions({ snapEnabled: true, snapDistancePixels: 8, nextLineOnCommit: false }),
    { ...aegAudioOptions.DEFAULT_AEG_AUDIO_OPTIONS, nextLineOnCommit: false }, "共享消费者读取显式关闭的状态");

  const before = preferences.readAegPreferences();
  assert.deepEqual(before.audioOptions, aegAudioOptions.DEFAULT_AEG_AUDIO_OPTIONS);
  let draft = preferences.cloneAegPreferencesDraft(before);
  draft.audioOptions = { ...before.audioOptions, snapEnabled: false, snapDistancePixels: 12,
    showVideoPosition: false, autoFocus: true, leadInMs: 240, leadOutMs: 875 };
  assert.deepEqual(preferences.readAegPreferences(), before, "未应用前仅更新偏好草稿");
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-audio-options-v1") ?? "null"), null,
    "取消草稿时还没有保存音频选项");

  aegAudioOptions.setAegAudioOptions({ ...before.audioOptions, autoScroll: false, autoCommit: true,
    nextLineOnCommit: false, horizontalZoom: 17, verticalZoom: 72, volume: 31 });
  preferences.applyAegPreferencesDraft(draft);
  const applied = preferences.readAegPreferences().audioOptions;
  assert.deepEqual(applied, { ...draft.audioOptions, autoScroll: false, autoCommit: true,
    nextLineOnCommit: false, horizontalZoom: 17, verticalZoom: 72, volume: 31 },
  "Apply writes the modal's timing/focus draft but preserves immediate toolbar options and cross-project slider values");
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-audio-options-v1")), applied);

  preferences.resetAegPreferencesDefaults();
  assert.deepEqual(preferences.readAegPreferences().audioOptions, aegAudioOptions.DEFAULT_AEG_AUDIO_OPTIONS);

  const videoPositionDraft = preferences.cloneAegPreferencesDraft(before);
  videoPositionDraft.audioOptions.showVideoPosition = false;
  preferences.applyAegPreferencesDraft(videoPositionDraft);
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-audio-options-v1")), videoPositionDraft.audioOptions,
    "changing only video position applies and persists");
  preferences.resetAegPreferencesDefaults();
});

test("New/Edit/Delete 与界面、编辑框、字符计数、Medusa 设置都等到 Apply 才持久化", () => {
  const nnkSaveBefore = [...nnkShortcuts.editorShortcutStore.get().profiles.nnk.save];
  nnkShortcuts.setEditorShortcut("nnk", "save", ["Alt+Shift+S"]);
  const nnkStorageBefore = persisted.get("nonoka-editor-shortcuts-v1");
  const before = preferences.readAegPreferences();
  assert.equal(before.syntaxHighlightEnabled, true);
  assert.equal(before.callTipsEnabled, false);
  const aegStorageBefore = readAegStorage();

  let draft = preferences.cloneAegPreferencesDraft(before);
  draft = preferences.addAegShortcutBinding(draft, "audio", "audio/commit", "Ctrl+Shift+9");
  const addedIndex = draft.shortcuts.audio["audio/commit"].length - 1;
  draft = preferences.updateAegShortcutBinding(draft, "audio", "audio/commit", addedIndex, "Alt+Shift+9");
  assert.ok(draft.shortcuts.audio["audio/commit"].includes("Alt+Shift+9"));
  draft = preferences.removeAegShortcutBinding(draft, "audio", "audio/commit", addedIndex);
  assert.deepEqual(draft.shortcuts.audio["audio/commit"], before.shortcuts.audio["audio/commit"]);

  draft = preferences.addAegShortcutBinding(draft, "default", "subtitle/save", "Ctrl+Z");
  draft = preferences.addAegShortcutBinding(draft, "audio", "future/unknown-command", "Ctrl+F12");
  assert.deepEqual(draft.shortcuts.audio["future/unknown-command"], ["Ctrl+F12"]);
  assert.equal(aegCommands.aegCommandDescription("app/options"), "配置Aegisub");
  assert.equal(aegCommands.aegCommandDescription("audio/commit"), "提交所有在波形上对时间的更改");
  assert.equal(aegCommands.aegCommandDescription("future/unknown-command"), "'future/unknown-command' 不是一个有效的命令");
  draft = {
    ...draft,
    medusaTimingHotkeys: true,
    characterOptions: { limit: 18, ignoreWhitespace: false, ignorePunctuation: false },
    syntaxHighlightEnabled: false,
    callTipsEnabled: true,
  };
  const conflicts = aegShortcuts.findAegShortcutConflicts(draft.shortcuts);
  assert.ok(conflicts.some(conflict => conflict.shortcut === "ctrl+z" && conflict.commandIDs.includes("subtitle/save")));
  assert.deepEqual(preferences.readAegPreferences(), before);
  assert.deepEqual(readAegStorage(), aegStorageBefore);

  preferences.applyAegPreferencesDraft(draft);
  assert.deepEqual(preferences.readAegPreferences(), draft);
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-shortcuts-v2")).default["subtitle/save"], ["Ctrl+S", "F2", "Ctrl+Z"]);
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-shortcuts-v2")).audio["future/unknown-command"], ["Ctrl+F12"]);
  assert.equal(JSON.parse(persisted.get("nonoka-aeg-hotkey-options-v1")).medusaTimingHotkeys, true);
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-character-options-v1")), draft.characterOptions);
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-ass-text-options-v1")), {
    syntaxHighlightEnabled: false,
    callTipsEnabled: true,
  });
  assert.equal(persisted.get("nonoka-editor-shortcuts-v1"), nnkStorageBefore);

  nnkShortcuts.setEditorShortcut("nnk", "save", nnkSaveBefore);
});

test("丢弃未应用草稿后重开仍读取已保存值", () => {
  const before = preferences.readAegPreferences();
  const storedBefore = readAegStorage();
  let draft = preferences.cloneAegPreferencesDraft(before);
  draft = preferences.addAegShortcutBinding(draft, "audio", "audio/commit", "Ctrl+Alt+8");
  draft.audioOptions = { ...draft.audioOptions, autoFocus: true, leadInMs: 275, leadOutMs: 625 };
  draft = {
    ...draft,
    medusaTimingHotkeys: !before.medusaTimingHotkeys,
    characterOptions: { ...before.characterOptions, limit: 77 },
    syntaxHighlightEnabled: !before.syntaxHighlightEnabled,
    callTipsEnabled: !before.callTipsEnabled,
  };

  // Cancel 丢弃该页持有的草稿；下次打开从已提交存储重新建立草稿。
  const reopened = preferences.readAegPreferences();
  assert.deepEqual(reopened, before);
  assert.deepEqual(readAegStorage(), storedBefore);
});

test("恢复默认重置 Aeg 设置（含编辑框），不改 NNK 配置", () => {
  nnkShortcuts.setEditorShortcut("nnk", "save", ["Alt+Shift+S"]);
  const nnkStorageBefore = persisted.get("nonoka-editor-shortcuts-v1");
  let draft = preferences.cloneAegPreferencesDraft(preferences.readAegPreferences());
  draft = preferences.addAegShortcutBinding(draft, "video", "video/play", "Ctrl+Alt+8");
  draft.audioOptions = { ...draft.audioOptions, autoFocus: true, leadInMs: 275, leadOutMs: 625 };
  draft = {
    ...draft,
    medusaTimingHotkeys: true,
    characterOptions: { limit: 12, ignoreWhitespace: false, ignorePunctuation: false },
    syntaxHighlightEnabled: false,
    callTipsEnabled: true,
  };
  preferences.applyAegPreferencesDraft(draft);

  preferences.resetAegPreferencesDefaults();
  const defaults = preferences.readAegPreferences();
  assert.deepEqual(defaults.audioOptions, aegAudioOptions.DEFAULT_AEG_AUDIO_OPTIONS);
  assert.deepEqual(defaults.shortcuts, aegShortcuts.DEFAULT_AEG_SHORTCUTS);
  assert.equal(defaults.medusaTimingHotkeys, false);
  assert.deepEqual(defaults.characterOptions, aegCharacterOptions.DEFAULT_AEG_CHARACTER_OPTIONS);
  assert.deepEqual(
    { syntaxHighlightEnabled: defaults.syntaxHighlightEnabled, callTipsEnabled: defaults.callTipsEnabled },
    aegAssTextOptions.DEFAULT_AEG_ASS_TEXT_OPTIONS,
  );
  assert.deepEqual(JSON.parse(persisted.get("nonoka-aeg-ass-text-options-v1")), aegAssTextOptions.DEFAULT_AEG_ASS_TEXT_OPTIONS);
  assert.equal(persisted.get("nonoka-editor-shortcuts-v1"), nnkStorageBefore);
  nnkShortcuts.resetEditorShortcutProfile("nnk");
});
