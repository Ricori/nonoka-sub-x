import assert from "node:assert/strict";
import test from "node:test";

import { selectAllSegs, selectTrackSegs } from "../src/editor/lib/selectAll.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { select, selStore } from "../src/editor/store/selectionStore.ts";
import { setDuration, viewStore } from "../src/editor/store/viewStore.ts";

const seg = (t0, t1) => ({ t0, t1, ja: "", zh: "x" });
const lane = (hidden = false) => ({ hidden, style: "cn" });

function setup({ hidden = false, pieces = null } = {}) {
  const main = [seg(1, 2), seg(5, 6), seg(9, 10)];
  const side = [seg(1, 3), seg(5, 6)];
  docStore.set({
    segs: main,
    tracks: [{ id: "t1", name: "A", ja: lane(hidden), zh: lane(hidden), hja: 44, hzh: 44, segs: side }],
    trackMeta: { name: "默认轨", ja: lane(), zh: lane() },
  });
  viewStore.set({ pieces, focus: !!pieces });
  setDuration(60);
  selStore.set({ curTrack: -1, sel: -1, selSet: new Set(), preview: null });
  return { main, side };
}
const picked = () => [...selStore.get().selSet];

test("select all spans tracks and keeps the primary line", () => {
  const { main, side } = setup();
  select(1);
  selectAllSegs();
  assert.deepEqual(picked(), [...main, ...side]);
  assert.equal(selStore.get().sel, 1);
});

test("select all skips a fully hidden track", () => {
  const { main } = setup({ hidden: true });
  selectAllSegs();
  assert.deepEqual(picked(), main);
});

test("select track replaces the selection and activates that track", () => {
  const { side } = setup();
  select(2);
  selectTrackSegs(0);
  assert.deepEqual(picked(), side);
  assert.equal(selStore.get().curTrack, 0);
  assert.equal(selStore.get().sel, 0);
});

test("lines cut from the focused view are not selected", () => {
  const { main, side } = setup({ pieces: [{ t0: 0, t1: 4 }, { t0: 8, t1: 12 }] });
  selectAllSegs();
  assert.deepEqual(picked(), [main[0], main[2], side[0]]);
});
