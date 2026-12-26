import assert from "node:assert/strict";
import test from "node:test";

import {
  AEG_COMMANDS, AEG_MAIN_MENUS, AEG_TOOLBARS, aegCommandState,
  executeAegCommand, handleAegShortcutKeydown, registerAegCommandHandler,
} from "../src/aeg-editor/aegCommands.ts";
import {
  aegAudioPlaybackCommandHandlers, aegAudioSelectionPreviewRanges, clipAegAudioPlaybackRange,
  createAegAudioPlaybackController,
} from "../src/aeg-editor/aegAudioPlayback.ts";

function createFixture({ audioAvailable = true, playing = false, source = "media" } = {}) {
  let primaryRange = { start: 1, end: 2 };
  let activeLineRange = { start: 0.5, end: 1.5 };
  let playback = { playing, source, time: 0 };
  const calls = [];
  const controller = createAegAudioPlaybackController({
    stopSharedPlayback() {
      calls.push(["stop"]);
      playback = { ...playback, playing: false, source: "media" };
    },
    seek(time) {
      calls.push(["seek", time]);
      playback = { ...playback, time };
    },
    seekAudioCompletion(time) {
      calls.push(["seek-audio-completion", time]);
      playback = { ...playback, time };
    },
    playAudio(source) {
      calls.push(["play"]);
      playback = { ...playback, playing: true, source };
    },
  });
  const handlers = aegAudioPlaybackCommandHandlers({
    audioAvailable: () => audioAvailable,
    getPrimaryRange: () => primaryRange,
    getActiveLineRange: () => activeLineRange,
    getPlayback: () => playback,
    controller,
  });
  const dispose = Object.entries(handlers).map(([id, handler]) => registerAegCommandHandler(id, handler));
  return {
    calls,
    controller,
    dispose: () => dispose.forEach(stop => stop()),
    getPlayback: () => playback,
    setPrimaryRange: value => { primaryRange = value; },
    setActiveLineRange: value => { activeLineRange = value; },
    setAudioAvailable: value => { audioAvailable = value; },
    setPlayback: value => { playback = value; },
  };
}

function audioShortcut(key, code = key, shiftKey = false) {
  return {
    key, code, ctrlKey: false, shiftKey, altKey: false, metaKey: false,
    defaultPrevented: false, isComposing: false, keyCode: 0,
    preventDefault() { this.defaultPrevented = true; },
  };
}

const audioPane = {
  id: "", tagName: "DIV", isContentEditable: false,
  getAttribute: () => null,
  closest: selector => selector === ".aeg-audio-pane" ? {} : null,
};

test("audio playback range stays inside the real media and selected slice", () => {
  assert.deepEqual(clipAegAudioPlaybackRange(
    { start: -0.2, end: 1.25 }, { start: 0, end: 3 }, 2,
  ), { start: 0, end: 1.25 });
  assert.deepEqual(clipAegAudioPlaybackRange(
    { start: 0.5, end: 1.8 }, { start: 1, end: 1.5 }, 2,
  ), { start: 1, end: 1.5 });
  assert.equal(clipAegAudioPlaybackRange(
    { start: 0.5, end: 1 }, { start: 1, end: 2 }, 2,
  ), null, "a line outside the selected slice cannot start playback");
  assert.equal(clipAegAudioPlaybackRange(
    { start: 0, end: 1 }, { start: 0, end: 2 }, Number.POSITIVE_INFINITY,
  ), null, "an unknown physical duration is not treated as playable media");
});

test("500 ms audition and play-to-end ranges follow native timing and physical-media contracts", () => {
  assert.deepEqual(aegAudioSelectionPreviewRanges({ start: 1, end: 1.2 }, 4), {
    before: { start: 0.5, end: 1 },
    after: { start: 1.2, end: 1.7 },
    begin: { start: 1, end: 1.2 },
    end: { start: 1, end: 1.2 },
    toEnd: { start: 1, end: 4 },
  }, "short selections audition as a whole at either end, while to-end reaches the physical media end");
  assert.deepEqual(aegAudioSelectionPreviewRanges({ start: 0.2, end: 3.8 }, 4), {
    before: { start: -0.3, end: 0.2 },
    after: { start: 3.8, end: 4.3 },
    begin: { start: 0.2, end: 0.7 },
    end: { start: 3.3, end: 3.8 },
    toEnd: { start: 0.2, end: 4 },
  }, "CMD030/031 retain 500 ms and let the provider zero-fill outside the file");
  assert.equal(aegAudioSelectionPreviewRanges({ start: 4, end: 4 }, 4).toEnd, null,
    "a zero-length range at EOF is unavailable");
  assert.deepEqual(aegAudioSelectionPreviewRanges({ start: 0, end: 0 }, 4), {
    before: { start: -0.5, end: 0 }, after: { start: 0, end: 0.5 },
    begin: null, end: null, toEnd: { start: 0, end: 4 },
  }, "native before/after commands and to-end remain available for an empty primary at the file start");
  assert.deepEqual(aegAudioSelectionPreviewRanges({ start: 4.2, end: 4.2 }, 4), {
    before: { start: 3.7, end: 4.2 }, after: { start: 4.2, end: 4.7 },
    begin: null, end: null, toEnd: null,
  }, "a primary range beyond EOF still preserves the native 500 ms zero-filled previews");
  assert.equal(aegAudioSelectionPreviewRanges({ start: 1, end: 2 }, 0).before, null,
    "unknown media duration disables physical previews");
});

test("audio/play/selection uses the live primary draft and follows only its end", () => {
  const fixture = createFixture();
  try {
    assert.equal(aegCommandState("audio/play/selection").enabled, true);
    assert.equal(executeAegCommand("audio/play/selection"), true);
    assert.deepEqual(fixture.calls, [["stop"], ["seek", 1], ["play"]],
      "audio playback stops the shared video transport before seeking and starting the shared player");

    fixture.controller.updatePrimaryRange({ start: 1.2, end: 2.5 });
    fixture.controller.onPlaybackClock(2.49, true, "aeg-audio");
    assert.equal(fixture.calls.length, 3, "the active selection remains audible before its updated end");
    fixture.controller.onPlaybackClock(2.5, true, "aeg-audio");
    assert.deepEqual(fixture.calls.slice(3), [["stop"], ["seek-audio-completion", 2.5]],
      "the playhead stops at the updated exclusive range boundary");
  } finally { fixture.dispose(); }
});

test("audio/play/line plays the whole uncommitted active line as a fixed range", () => {
  const fixture = createFixture();
  try {
    assert.equal(executeAegCommand("audio/play/line"), true);
    assert.deepEqual(fixture.calls, [["stop"], ["seek", 0.5], ["play"]]);

    fixture.controller.updatePrimaryRange({ start: 0.7, end: 2.5 });
    fixture.controller.onPlaybackClock(1.49, true, "aeg-audio");
    assert.equal(fixture.calls.length, 3, "a primary marker change does not extend fixed line playback");
    fixture.controller.onPlaybackClock(1.5, true, "aeg-audio");
    assert.deepEqual(fixture.calls.slice(3), [["stop"], ["seek-audio-completion", 1.5]]);
  } finally { fixture.dispose(); }
});

test("natural audio completion uses the shared audio-end seek while manual stop does not", () => {
  const fixture = createFixture();
  try {
    assert.equal(executeAegCommand("audio/play/line"), true);
    fixture.controller.onPlaybackClock(1, true, "aeg-audio");
    fixture.controller.onPlaybackClock(1.5, true, "aeg-audio");
    assert.deepEqual(fixture.calls.slice(3), [["stop"], ["seek-audio-completion", 1.5]],
      "natural completion keeps the logical audio end and delegates only its video presentation target");

    assert.equal(executeAegCommand("audio/play/line"), true);
    const beforeManualStop = fixture.calls.length;
    assert.equal(executeAegCommand("audio/stop"), true);
    assert.deepEqual(fixture.calls.slice(beforeManualStop), [["stop"]],
      "manual stop does not seek to the range end");
  } finally { fixture.dispose(); }
});

test("fixed range playback ignores later primary-range updates and stops at its own end", () => {
  const fixture = createFixture();
  try {
    assert.equal(fixture.controller.playFixedRange({ start: 1, end: 4 }), true);
    assert.equal(fixture.getPlayback().source, "aeg-audio-fixed",
      "fixed previews use the transport path that can cross the current editing-slice end");
    assert.equal(aegCommandState("audio/stop").enabled, true,
      "the shared stop command recognizes fixed audio playback");
    fixture.controller.updatePrimaryRange({ start: 1.2, end: 2 });
    fixture.controller.onPlaybackClock(3.99, true, "aeg-audio-fixed");
    assert.equal(fixture.calls.length, 3, "fixed file-end preview is not clipped by the active selection");
    fixture.controller.onPlaybackClock(4, true, "aeg-audio-fixed");
    assert.deepEqual(fixture.calls.slice(3), [["stop"], ["seek-audio-completion", 4]]);
  } finally { fixture.dispose(); }
});

test("native selection-end preview keeps its start and follows the active primary end", () => {
  const fixture = createFixture();
  try {
    assert.equal(fixture.controller.playPrimaryPreviewRange({ start: 1.5, end: 2 }), true);
    assert.equal(fixture.getPlayback().source, "aeg-audio-fixed",
      "the preview uses playback that is independent of the edit-slice end");
    fixture.controller.updatePrimaryPreviewRange({ start: 0.2, end: 2.5 });
    fixture.controller.onPlaybackClock(2.49, true, "aeg-audio-fixed");
    assert.equal(fixture.calls.length, 3, "the active syllable or dialogue end remains audible before its updated boundary");
    fixture.controller.onPlaybackClock(2.5, true, "aeg-audio-fixed");
    assert.deepEqual(fixture.calls.slice(3), [["stop"], ["seek-audio-completion", 2.5]],
      "the native selection-end preview stops at the live primary end");
  } finally { fixture.dispose(); }
});

test("audio playback commands disable ranges without an active primary or line", () => {
  const fixture = createFixture();
  try {
    fixture.setPrimaryRange(null);
    fixture.setActiveLineRange(null);
    assert.equal(aegCommandState("audio/play/selection").enabled, false);
    assert.equal(aegCommandState("audio/play/line").enabled, false);
    assert.equal(aegCommandState("audio/play/toggle").enabled, false);
    assert.equal(executeAegCommand("audio/play/selection"), false);
    assert.equal(executeAegCommand("audio/play/line"), false);
    assert.equal(executeAegCommand("audio/play/toggle"), false);
  } finally { fixture.dispose(); }
});

test("audio/play/toggle distinguishes video playback from Aeg audio and audio/stop is conditional", () => {
  const fixture = createFixture({ playing: true, source: "media" });
  try {
    assert.equal(aegCommandState("audio/stop").enabled, false,
      "video playback alone does not enable the Aeg audio stop command");
    assert.equal(executeAegCommand("audio/play/toggle"), true);
    assert.deepEqual(fixture.calls, [["stop"], ["seek", 1], ["play"]],
      "toggle replaces video playback with the active audio range");
    assert.equal(aegCommandState("audio/stop").enabled, true);

    assert.equal(executeAegCommand("audio/play/toggle"), true);
    assert.deepEqual(fixture.calls.slice(3), [["stop"]], "toggle stops an active Aeg audio range");
    assert.equal(aegCommandState("audio/stop").enabled, false);
  } finally { fixture.dispose(); }
});

test("audio-scoped shortcuts consume the real audio command handlers only when available", () => {
  const unavailable = createFixture({ audioAvailable: false });
  try {
    const event = audioShortcut("r");
    assert.equal(handleAegShortcutKeydown(event, audioPane), null);
    assert.equal(event.defaultPrevented, false, "a disabled audio command leaves the key available to the browser");
  } finally { unavailable.dispose(); }

  const fixture = createFixture();
  try {
    const line = audioShortcut("r");
    assert.equal(handleAegShortcutKeydown(line, audioPane), "audio/play/line");
    assert.equal(line.defaultPrevented, true);
    const stop = audioShortcut("h");
    assert.equal(handleAegShortcutKeydown(stop, audioPane), "audio/stop");
    assert.equal(stop.defaultPrevented, true);
    const toggle = audioShortcut("b");
    assert.equal(handleAegShortcutKeydown(toggle, audioPane), "audio/play/toggle");
    assert.equal(toggle.defaultPrevented, true);
  } finally { fixture.dispose(); }
});

test("V2-19 fixed Audio keymap routes previews, scroll and every fine-timing command", () => {
  const fixture = createFixture();
  const routed = [];
  const registrations = [
    "audio/play/selection/before", "audio/play/selection/after", "audio/play/selection/begin",
    "audio/play/selection/end", "audio/play/to_end", "audio/scroll/left", "audio/scroll/right",
    "time/length/decrease", "time/length/decrease/shift", "time/length/increase", "time/length/increase/shift",
    "time/start/decrease", "time/start/increase",
  ].map(id => registerAegCommandHandler(id, () => { routed.push(id); }));
  try {
    const cases = [
      ["q", "KeyQ", "audio/play/selection/before"], ["1", "Numpad1", "audio/play/selection/before"],
      ["w", "KeyW", "audio/play/selection/after"], ["3", "Numpad3", "audio/play/selection/after"],
      ["e", "KeyE", "audio/play/selection/begin"], ["d", "KeyD", "audio/play/selection/end"],
      ["t", "KeyT", "audio/play/to_end"], ["a", "KeyA", "audio/scroll/left"], ["f", "KeyF", "audio/scroll/right"],
      ["-", "NumpadSubtract", "time/length/decrease"], ["-", "NumpadSubtract", "time/length/decrease/shift", true],
      ["+", "NumpadAdd", "time/length/increase"], ["+", "NumpadAdd", "time/length/increase/shift", true],
      ["4", "Numpad4", "time/start/decrease"], ["6", "Numpad6", "time/start/increase"],
    ];
    for (const [key, code, expected, shift = false] of cases) {
      const event = audioShortcut(key, code, shift);
      assert.equal(handleAegShortcutKeydown(event, audioPane, undefined, true), expected,
        `${code}${shift ? " with Shift" : ""} routes to ${expected} in Audio focus`);
      assert.equal(event.defaultPrevented, true);
    }
    assert.deepEqual(routed, cases.map(([, , id]) => id),
      "all fixed Aeg shortcut bindings reach their registered command handlers");
  } finally {
    registrations.forEach(dispose => dispose());
    fixture.dispose();
  }
});

test("Audio menu exposes the approved V2-19 playback, option and fine-timing commands", () => {
  const commandIDs = AEG_COMMANDS.map(command => command.id);
  const menuIDs = AEG_MAIN_MENUS.flatMap(menu => menu.items.flatMap(item => item === "-" ? [] : [item.id]));
  const toolbarIDs = AEG_TOOLBARS.flatMap(toolbar => toolbar.commandIDs.filter(id => id !== "-"));
  const audioMenu = AEG_MAIN_MENUS.find(menu => menu.label === "音频");
  const audioMenuIDs = audioMenu.items.map(item => item === "-" ? "-" : item.id);
  assert.ok(!commandIDs.includes("audio/play/current"));
  assert.ok(!menuIDs.includes("audio/play/current"));
  assert.ok(!toolbarIDs.includes("audio/play/current"));
  assert.deepEqual(audioMenuIDs, ["audio/open", "audio/open/video", "audio/close", "recent/audio", "-",
    "audio/view/spectrum", "audio/view/waveform", "-",
    "audio/play/selection/before", "audio/play/selection/after", "audio/play/selection/begin",
    "audio/play/selection/end", "audio/play/to_end", "audio/go_to", "audio/scroll/left", "audio/scroll/right", "-",
    "audio/opt/autoscroll", "audio/opt/autocommit", "audio/opt/autonext", "-",
    "time/length/decrease", "time/length/decrease/shift", "time/length/increase", "time/length/increase/shift",
    "time/start/decrease", "time/start/increase"],
  "the Audio menu exposes each V2-19 command in native order, including the timing controller's fine adjustments");
});
