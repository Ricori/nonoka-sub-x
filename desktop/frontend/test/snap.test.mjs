import assert from "node:assert/strict";
import test from "node:test";

import { makeSnapper, snapTargets, snapOn, playheadSnapOn } from "../src/editor/lib/snap.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { layoutStore } from "../src/editor/store/layoutStore.ts";
import { playStore } from "../src/editor/store/playStore.ts";
import { setDuration, viewStore } from "../src/editor/store/viewStore.ts";

const lane = (hidden = false) => ({ hidden, style: "" });
const track = (id, segs, hidden = false) => ({
  id, name: id, ja: lane(hidden), zh: lane(hidden), hja: 44, hzh: 44, segs,
});
const seg = (t0, t1) => ({ t0, t1, ja: "", zh: "" });

function setup({ segs = [], tracks = [], pieces = null, focus = false, t = 0, pps = 100 } = {}) {
  docStore.set({ segs, tracks, trackMeta: null });
  viewStore.set({ pieces, focus, pps });
  setDuration(60);
  playStore.set({ t });
}

const sorted = arr => [...arr].sort((a, b) => a - b);

test("snap targets cover every shown track, the playhead, the start and video cuts", () => {
  const own = seg(1, 2);
  setup({
    segs: [own, seg(3, 4)],
    tracks: [track("a", [seg(5, 6)]), track("hid", [seg(7, 8)], true)],
    pieces: [{ t0: 0, t1: 10 }, { t0: 10, t1: 20 }],
    t: 9,
  });
  assert.deepEqual(sorted(snapTargets({ skip: s => s === own })),
    sorted([0, 9, 3, 4, 5, 6, 0, 10, 10, 20]));
  // Dragging the playhead must not pull it to itself; a dragged piece edge leaves its own piece out
  assert.ok(!snapTargets({ playhead: false }).includes(9));
  assert.deepEqual(sorted(snapTargets({ playhead: false, skipPiece: 1 })), sorted([0, 1, 2, 3, 4, 5, 6, 0, 10]));
});

test("in the cut view, targets inside removed parts are dropped", () => {
  setup({
    segs: [seg(12, 13), seg(31, 32)],
    pieces: [{ t0: 0, t1: 10 }, { t0: 30, t1: 40 }],
    focus: true, t: 5,
  });
  const ts = snapTargets();
  assert.ok(!ts.includes(12) && !ts.includes(13));
  assert.ok(ts.includes(31) && ts.includes(10) && ts.includes(30));
});

test("pull lands on the nearest target within 8 px, not the first one found", () => {
  setup({ pps: 100 });   // 8 px = 0.08 s
  const sn = makeSnapper([1.05, 1.02, 3]);
  assert.equal(sn.pull(1.0), 1.02);
  assert.equal(sn.pull(1.1), 1.05);
  assert.equal(sn.pull(1.2), 1.2);    // nothing within reach
  assert.equal(sn.pull(2.95), 3);
});

test("shift lets an end edge snap too, picking whichever edge is closest", () => {
  setup({ pps: 100 });
  const sn = makeSnapper([5]);
  // Start at 2, end at 4.97: the end is 3 px away, so the whole block moves right by 0.03 s
  assert.ok(Math.abs(sn.shift([2, 4.97]) - 0.03) < 1e-9);
  assert.equal(sn.shift([2, 4]), 0);
  const two = makeSnapper([1.96, 5.01]);
  assert.ok(Math.abs(two.shift([2, 5]) - 0.01) < 1e-9);
});

test("holding Alt skips snapping; each kind follows its own switch", () => {
  layoutStore.set({ snap: true, snapPlayhead: false });
  assert.equal(snapOn({ altKey: false }), true);
  assert.equal(snapOn({ altKey: true }), false);
  assert.equal(playheadSnapOn({ altKey: false }), false);
  layoutStore.set({ snapPlayhead: true });
  assert.equal(playheadSnapOn({ altKey: true }), false);
  assert.equal(playheadSnapOn({}), true);
});
