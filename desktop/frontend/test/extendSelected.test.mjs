import assert from "node:assert/strict";
import test from "node:test";

import { extendSelected } from "../src/editor/lib/edits.ts";
import { undo } from "../src/editor/lib/history.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { selStore } from "../src/editor/store/selectionStore.ts";
import { setDuration, viewStore } from "../src/editor/store/viewStore.ts";

const seg = (t0, t1) => ({ t0, t1, ja: "", zh: "" });
const ends = arr => arr.map(s => Math.round(s.t1 * 1000) / 1000);

function setup() {
  const segs = [seg(0, 1), seg(1.1, 2), seg(2, 3), seg(58, 59.9)];
  const other = [seg(0, 1), seg(5, 6)];
  const lane = { hidden: false, style: "x" };
  docStore.set({ segs, tracks: [{ id: "a", name: "a", ja: lane, zh: lane, segs: other }], trackMeta: null });
  viewStore.set({ pieces: null, focus: false });
  setDuration(60);
  return { segs, other };
}
const pick = (list, sel = 0) => selStore.set({ curTrack: -1, sel, selSet: new Set(list), preview: null });

test("every selected subtitle is extended, each up to the next one or the end", () => {
  const { segs, other } = setup();
  pick([...segs, other[1]]);
  extendSelected();
  assert.deepEqual(ends(segs), [1.1, 2, 3.3, 60]);
  assert.deepEqual(ends(other), [1, 6.3]);
});

test("one undo reverts the whole batch, and V then extends the primary one", () => {
  const { segs } = setup();
  pick([segs[0], segs[2]], 2);
  extendSelected();
  undo();
  assert.deepEqual(ends(docStore.get().segs), [1, 2, 3, 59.9]);
  extendSelected();
  assert.deepEqual(ends(docStore.get().segs), [1, 2, 3.3, 59.9]);
});

test("a single selection only extends that subtitle", () => {
  const { segs } = setup();
  pick([segs[2]], 2);
  extendSelected();
  assert.deepEqual(ends(segs), [1, 2, 3.3, 59.9]);
});
