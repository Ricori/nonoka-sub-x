import assert from "node:assert/strict";
import test from "node:test";

import { tlStore } from "../src/editor/store/tlStore.ts";
import { fitPps, innerWidth, ppsToSlider, setDuration, setZoom, sliderToPps, viewDur, viewStore } from "../src/editor/store/viewStore.ts";

function setup(duration, pps = 46) {
  tlStore.set({ left: 0, w: 1600 });
  viewStore.set({ pieces: null, focus: false, pps });
  setDuration(duration);
}

test("zooming all the way out leaves blank space after the end", () => {
  for (const duration of [80, 600, 7200]) {
    setup(duration);
    setZoom(0);
    assert.ok(Math.abs(viewDur() * viewStore.get().pps - 800) < 1e-6);
    assert.equal(ppsToSlider(viewStore.get().pps), 0);
  }
});

test("a very short clip still stops at the fixed floor", () => {
  setup(5);
  setZoom(0);
  assert.equal(viewStore.get().pps, 18);
  assert.ok(Math.abs(sliderToPps(1000) - 400) < 1e-6);
});

test("the fit zoom leaves room for the blank tail", () => {
  setup(600);
  viewStore.set({ pps: fitPps() });
  assert.ok(Math.abs(innerWidth() - 1600) < 1e-6);
});
