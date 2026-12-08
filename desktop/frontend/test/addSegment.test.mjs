import assert from "node:assert/strict";
import test from "node:test";

import { addSegmentAt } from "../src/editor/lib/edits.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { selStore } from "../src/editor/store/selectionStore.ts";
import { setDuration, viewStore } from "../src/editor/store/viewStore.ts";

function add(at, { pieces = null, focus = false } = {}) {
  docStore.set({ segs: [], tracks: [], trackMeta: null });
  selStore.set({ curTrack: -1, sel: -1, selSet: new Set(), preview: null });
  viewStore.set({ pieces, focus });
  setDuration(60);
  addSegmentAt(at);
  return docStore.get().segs.map(s => [s.t0, s.t1]);
}

test("no subtitle can be added at or past the end of the video", () => {
  for (const at of [59.97, 60, 75]) assert.deepEqual(add(at), []);
  assert.deepEqual(add(40, { pieces: [{ t0: 10, t1: 40 }], focus: true }), []);
});

test("a subtitle near the end is cut short at the end", () => {
  assert.deepEqual(add(59), [[59, 60]]);
  assert.deepEqual(add(10), [[10, 12]]);
});
