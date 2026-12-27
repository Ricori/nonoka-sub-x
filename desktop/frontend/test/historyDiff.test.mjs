import assert from "node:assert/strict";
import test from "node:test";

import { diffVersions, isRowChanged, lineCount } from "../src/editor/lib/historyDiff.ts";

const seg = (t0, t1, zh, more = {}) => ({ t0, t1, ja: "", zh, ...more });
const meta = { name: "默认轨", ja: { hidden: false, style: "origin" }, zh: { hidden: false, style: "cn" } };
const doc = (subtitles, more = {}) => ({ subtitles, tracks: [], track_meta: meta, effects: [], styles: "S", ...more });
const track = (id, segs, more = {}) => ({ id, name: id, ja: meta.ja, zh: meta.zh, hja: 44, hzh: 44, segs, ...more });
const changed = (then, now) => diffVersions(then, now).rows.filter(isRowChanged).map(({ then, now }) => [then, now]);

test("the same document has no differences", () => {
  const one = doc([seg(0, 1, "一"), seg(1, 2, "二")], { tracks: [track("t1", [seg(0, 1, "三")])] });
  const diff = diffVersions(one, structuredClone(one));
  assert.equal(diff.rows.length, 3);
  assert.equal(diff.look, false);
  assert.deepEqual(changed(one, one), []);
  assert.equal(lineCount(one), 3);
});

test("edited, removed and added lines", () => {
  const then = doc([seg(0, 1, "一"), seg(1, 2, "二"), seg(2, 3, "三")]);
  const now = doc([seg(0, 1, "一"), seg(1, 2, "贰"), seg(5, 6, "六")]);
  assert.deepEqual(changed(then, now), [["二", "贰"], ["三", null], [null, "六"]]);
});

test("a line that only moved says where it is now", () => {
  const { rows } = diffVersions(doc([seg(1, 2, "一")]), doc([seg(1.2, 2.2, "一")]));
  assert.deepEqual(rows, [{ t0: 1, then: "一", now: "一", retimed: [1.2, 2.2] }]);
  assert.equal(isRowChanged(diffVersions(doc([seg(1, 2, "一")]), doc([seg(1.001, 2, "一")])).rows[0]), false, "rounding");
});

test("inserting a line does not shift the ones after it", () => {
  const lines = Array.from({ length: 50 }, (_, i) => seg(i * 2, i * 2 + 1.5, "句" + i));
  const now = [...lines.slice(0, 10), seg(19.6, 19.9, "插入"), ...lines.slice(10)];
  assert.deepEqual(changed(doc(lines), doc(now)), [[null, "插入"]]);
});

test("tracks are compared by id; one that is gone or new is all gone or all new", () => {
  const then = doc([], { tracks: [track("a", [seg(0, 1, "甲")]), track("b", [seg(0, 1, "乙")])] });
  const now = doc([], { tracks: [track("b", [seg(0, 1, "乙")]), track("c", [seg(0, 1, "丙")])] });
  const diff = diffVersions(then, now);
  assert.deepEqual(diff.rows.filter(isRowChanged).map(r => [r.track, r.then, r.now]), [["a", "甲", null], ["c", null, "丙"]]);
  assert.equal(diff.look, true);
});

test("style, position and track settings count as a look change", () => {
  const base = doc([seg(0, 1, "一")]);
  assert.equal(diffVersions(base, doc([seg(0, 1, "一")], { styles: "T" })).look, true);
  assert.equal(diffVersions(doc([seg(0, 1, "一")], { styles: undefined }), base).look, false, "no sheet of its own yet");
  assert.equal(diffVersions(base, doc([seg(0, 1, "一", { style: { zh: "x" } })])).look, true);
  assert.equal(diffVersions(base, doc([seg(0, 1, "一")], { track_meta: { ...meta, zh: { hidden: true, style: "cn" } } })).look, true);
});

test("thousands of lines compare quickly", () => {
  const lines = Array.from({ length: 8000 }, (_, i) => seg(i, i + 0.9, "句" + i));
  const start = performance.now();
  assert.equal(changed(doc(lines), doc(lines.map(s => ({ ...s, zh: s.zh + "改" })))).length, 8000);
  assert.ok(performance.now() - start < 1500);
});
