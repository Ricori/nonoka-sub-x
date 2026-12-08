import assert from "node:assert/strict";
import test from "node:test";

import { handleShortcut } from "../src/editor/hooks/useShortcuts.ts";
import { COMMANDS, commandOf, keyParts, withKey } from "../src/editor/lib/shortcuts.ts";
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
  modalStore.set({ closeOpen: false, stylesOpen: false, applyFrom: null, effectsOpen: false, karaokeOpen: false });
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
