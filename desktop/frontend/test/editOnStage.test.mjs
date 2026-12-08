import assert from "node:assert/strict";
import test from "node:test";

import { setStyleSheet } from "../src/editor/ass.ts";
import { editLineOnStage } from "../src/editor/lib/stageDrag.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { playStore } from "../src/editor/store/playStore.ts";
import { selStore } from "../src/editor/store/selectionStore.ts";
import { stageStore } from "../src/editor/store/stageStore.ts";
import { videoStore } from "../src/editor/store/videoStore.ts";
import { setDuration } from "../src/editor/store/viewStore.ts";

const style = (name, align) => `Style: ${name},Arial,70,&H00FFF9FD,&HF0000000,&H00EF9320,&H30633306,`
  + `0,0,0,0,100,100,7,0,1,2,2,${align},12,12,30,1`;
const SHEET = ["[V4+ Styles]", style("origin", 8), style("cn", 2)].join("\n");

function load(seg) {
  setStyleSheet(SHEET);
  docStore.set({
    segs: [{ t0: 1, t1: 3, ja: "one", zh: "一" }, { t0: 5, t1: 7, ja: "two", zh: "二", ...seg }],
    tracks: [], effects: [], styles: SHEET,
    trackMeta: { name: "默认轨", ja: { hidden: false, style: "origin" }, zh: { hidden: false, style: "cn" } },
  });
  setDuration(60);
  playStore.set({ t: 0, playing: false });
  selStore.set({ curTrack: -1, sel: -1, selSet: new Set(), preview: null });
  stageStore.set({ sel: null, edit: null });
  videoStore.set({ fallbackOpen: false });
}

test("editing a line on the stage stops playback, jumps to it and opens its text", () => {
  load();
  playStore.set({ playing: true });
  assert.equal(editLineOnStage(-1, 1, "zh"), true);
  assert.deepEqual([playStore.get().playing, playStore.get().t, selStore.get().sel], [false, 5.01, 1]);
  assert.deepEqual(stageStore.get().edit, { trackId: "default", lang: "zh", seg: docStore.get().segs[1] });
});

test("a line with no text yet can be edited on the stage", () => {
  load({ zh: "" });
  assert.equal(editLineOnStage(-1, 1, "zh"), true);
});

test("lines the stage cannot show are left to the side panel, still jumped to", () => {
  load({ ass: { zh: { comment: true } } });
  assert.equal(editLineOnStage(-1, 1, "zh"), false);
  assert.equal(playStore.get().t, 5.01);
  load();
  videoStore.set({ fallbackOpen: true });
  assert.equal(editLineOnStage(-1, 1, "zh"), false);
  assert.equal(stageStore.get().edit, null);
});
