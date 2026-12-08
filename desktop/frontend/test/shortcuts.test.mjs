import assert from "node:assert/strict";
import test from "node:test";

import { handleShortcut } from "../src/editor/hooks/useShortcuts.ts";
import {
  COMMANDS, commandOf, isChanged, keyParts, keysOfEvent, keysProblem, keysText, keyText, loadShortcuts, ownersOf,
  shortcutStore, withKey, withKeys,
} from "../src/editor/lib/shortcuts.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { findStore } from "../src/editor/store/findStore.ts";
import { select, selStore } from "../src/editor/store/selectionStore.ts";
import { askStore, modalOpen, modalStore } from "../src/editor/store/uiStore.ts";
import { setDuration, viewStore } from "../src/editor/store/viewStore.ts";

const press = (key, mods = {}) => ({
  key, code: "", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
  prevented: false, preventDefault() { this.prevented = true; }, ...mods,
});
const ctrl = { ctrlKey: true };
const shift = { shiftKey: true };

function setup() {
  const seg = (t0, t1) => ({ t0, t1, ja: "", zh: "x" });
  const lane = { hidden: false, style: "cn" };
  docStore.set({ segs: [seg(1, 2), seg(5, 6)], tracks: [], trackMeta: { name: "默认轨", ja: lane, zh: lane } });
  viewStore.set({ pieces: null, focus: false });
  setDuration(60);
  selStore.set({ curTrack: -1, sel: -1, selSet: new Set(), preview: null });
  findStore.set({ open: false });
  modalStore.set({ closeOpen: false, stylesOpen: false, applyFrom: null, effectsOpen: false, karaokeOpen: false, shortcutsOpen: false });
  loadShortcuts({});
  askStore.set({ dialog: null });
  document.activeElement = null;
}

test("no two commands share a key", () => {
  const keys = Object.values(COMMANDS).flatMap(c => c.keys);
  assert.equal(new Set(keys).size, keys.length);
});

test("keys resolve to their commands", () => {
  const cases = [
    [press("s", ctrl), "save"],
    [press("s", { metaKey: true }), "save"],
    [press("z", ctrl), "undo"],
    [press("y", ctrl), "redo"],
    [press("Z", { ...ctrl, ...shift }), "redo"],
    [press(" ", { code: "Space" }), "play"],
    [press("ArrowLeft"), "stepBack"],
    [press("ArrowLeft", shift), "jumpBack"],
    [press("Delete"), "deleteSel"],
    [press("v"), "extendLine"],
    [press("v", ctrl), "paste"],
    [press("N"), "addLine"],                       // Caps Lock
    [press("я", { ...ctrl, code: "KeyZ" }), "undo"],   // non-Latin layout
  ];
  for (const [event, id] of cases) assert.equal(commandOf(event), id, id);
});

test("modifiers must match exactly", () => {
  assert.equal(commandOf(press("N", shift)), null);
  assert.equal(commandOf(press("n", { altKey: true })), null);
  assert.equal(commandOf(press("z", { ...ctrl, altKey: true })), null);
  assert.equal(commandOf(press("ArrowUp", ctrl)), null);
});

test("hints come from the table", () => {
  assert.equal(withKey("保存", "save"), "保存 (Ctrl+S)");
  assert.equal(withKey("上一句", "prevLine"), "上一句 (↑)");
  assert.deepEqual(keyParts("jumpBack"), ["Shift", "←"]);
});

test("a text box keeps its own keys, except the ones marked inText", () => {
  setup();
  document.activeElement = { tagName: "TEXTAREA", value: "abc", selectionStart: 0, selectionEnd: 0 };
  const all = press("a", ctrl);
  handleShortcut(all);
  assert.equal(all.prevented, false);
  assert.equal(selStore.get().selSet.size, 0);
  const find = press("f", ctrl);
  handleShortcut(find);
  assert.equal(find.prevented, true);
  assert.equal(findStore.get().open, true);
});

test("copy with nothing selected is left to the browser", () => {
  setup();
  const copy = press("c", ctrl);
  handleShortcut(copy);
  assert.equal(copy.prevented, false);
});

test("an open dialog stops the keys from editing what is behind it", () => {
  const dialogs = [
    () => modalStore.set({ closeOpen: true }),
    () => modalStore.set({ stylesOpen: true }),
    () => modalStore.set({ applyFrom: { trackId: "t1", lang: "zh" } }),
    () => modalStore.set({ karaokeOpen: true }),
    () => modalStore.set({ shortcutsOpen: true }),
    () => askStore.set({ dialog: { title: "", hint: "", value: null, okLabel: "", danger: false, check: null } }),
  ];
  for (const open of dialogs) {
    setup();
    select(0);
    assert.equal(modalOpen(), false);
    open();
    assert.equal(modalOpen(), true);
    handleShortcut(press("Delete"));
    assert.equal(docStore.get().segs.length, 2);
    handleShortcut(press("f", ctrl));
    assert.equal(findStore.get().open, false);
  }
  setup();
  select(0);
  handleShortcut(press("Delete"));
  assert.equal(docStore.get().segs.length, 1);
});

/** What the dialog does: change one command (null = its default) */
const change = (id, keys) => shortcutStore.set({ custom: withKeys(shortcutStore.get().custom, id, keys) });

test("a changed key replaces the default in the handler and the hints", () => {
  setup();
  change("addLine", "Ctrl+M");
  assert.equal(commandOf(press("m", ctrl)), "addLine");
  assert.equal(commandOf(press("n")), null);
  assert.equal(withKey("新建", "addLine"), "新建 (Ctrl+M)");
  assert.equal(isChanged("addLine"), true);
  change("addLine", "N");
  assert.deepEqual(shortcutStore.get().custom, {});   // back on the default: nothing to store
});

test("the new key runs the command and the old one no longer does", () => {
  setup();
  select(0);
  change("deleteSel", "K");
  handleShortcut(press("Delete"));
  assert.equal(docStore.get().segs.length, 2);
  handleShortcut(press("k"));
  assert.equal(docStore.get().segs.length, 1);
});

test("taking a key leaves its old command without one until the key is free again", () => {
  setup();
  assert.deepEqual(ownersOf(["N"], "splitLine"), ["addLine"]);
  change("splitLine", "N");
  assert.equal(commandOf(press("n")), "splitLine");
  assert.equal(keyText("addLine"), "");
  assert.equal(withKey("新建", "addLine"), "新建");
  assert.deepEqual(ownersOf(COMMANDS.addLine.keys, "addLine"), ["splitLine"]);
  // Restoring either one sorts out both
  change("addLine", null);
  assert.equal(commandOf(press("n")), "addLine");
  assert.equal(commandOf(press("d")), "splitLine");
  assert.deepEqual(shortcutStore.get().custom, {});
});

test("every key always belongs to one command only", () => {
  setup();
  for (const [id, keys] of [["play", "N"], ["addLine", "K"], ["undo", "K"], ["redo", "Ctrl+Z"], ["find", "Ctrl+Shift+Z"], ["redo", null], ["addLine", "N"]]) {
    change(id, keys);
    const all = Object.keys(COMMANDS).map(keyText).filter(Boolean);
    assert.equal(new Set(all).size, all.length, `${id} ${keys}`);
  }
});

test("symbols, digits and the number pad are read by position", () => {
  assert.equal(keysOfEvent(press("<", { ...shift, code: "Comma" })), "Shift+Comma");
  assert.equal(keysOfEvent(press("!", { ...shift, code: "Digit1" })), "Shift+1");
  assert.equal(keysOfEvent(press("4", { code: "Numpad4" })), "Numpad4");
  assert.equal(keysOfEvent(press("Delete", { code: "NumpadDecimal" })), "Delete");   // Num Lock off
  assert.equal(keysOfEvent(press("Process", { code: "KeyN" })), "N");                // an IME has the key
  assert.equal(keysText("Ctrl+Alt+NumpadAdd"), "Ctrl+Alt+Num+");
});

test("keys that cannot be used are refused", () => {
  for (const keys of ["Escape", "Enter", "Tab", "Ctrl+Enter", "Alt+F4", "Ctrl+C", "Ctrl+V", "ContextMenu", "", "Ctrl+"]) {
    assert.notEqual(keysProblem("addLine", keys), "", keys);
  }
  for (const keys of ["M", "Shift+N", "F2", "Comma", "Numpad0", "Backspace", "Ctrl+Alt+Shift+ArrowUp"]) {
    assert.equal(keysProblem("addLine", keys), "", keys);
  }
  // Save works while typing, so it must not take keys the text box needs
  for (const keys of ["M", "Shift+N", "Comma", "Ctrl+ArrowLeft", "Ctrl+Backspace", "Ctrl+Z"]) {
    assert.notEqual(keysProblem("save", keys), "", keys);
  }
  for (const keys of ["F2", "Ctrl+D", "Alt+S"]) assert.equal(keysProblem("save", keys), "", keys);
  for (const { keys } of Object.values(COMMANDS).filter(c => !c.fixed)) {
    for (const k of keys) assert.equal(keysProblem("addLine", k), "", k);
  }
});

test("stored settings that make no sense are dropped", () => {
  setup();
  loadShortcuts({ addLine: "M", splitLine: "M", copy: "K", save: "S", undo: 3, nope: "J", play: "Escape", find: "F3" });
  assert.deepEqual(shortcutStore.get().custom, { addLine: "M", find: "F3" });
  for (const raw of [null, undefined, "x"]) {
    loadShortcuts(raw);
    assert.deepEqual(shortcutStore.get().custom, {});
  }
});
