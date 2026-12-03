import assert from "node:assert/strict";
import test from "node:test";

import {
  deletePoint, formatDrawing, insertPoint, movePoint, nearestOnPath, parseDrawing, rectPath, toggleCurve,
} from "../src/subtitles/ass/drawing.ts";
import { parseEventText, serializeEventText } from "../src/subtitles/ass/eventText.ts";
import { addRow, headTransforms, removeRow, setRowTiming, setRowValue } from "../src/subtitles/ass/transform.ts";

// P6: the path editor's and the animation panel's data.

test("drawings read and write back; splines are not editable", () => {
  const text = "m 0 0 l 100 0 100 100 0 100 m 10 10 b 20 0 30 0 40 10 l 40 40";
  const path = parseDrawing(text);
  assert.equal(path.length, 2);
  assert.equal(formatDrawing(path), text);
  assert.equal(parseDrawing("m 0 0 s 10 0 10 10 0 10 c"), null);
  assert.equal(parseDrawing("m 0 0 l 10"), null, "a point without its y");
  assert.equal(formatDrawing(rectPath(1, 2, 3, 4)), "m 1 2 l 3 2 3 4 1 4");
});

test("moving an anchor takes its handles along; a handle moves alone", () => {
  const path = parseDrawing("m 0 0 b 10 0 20 0 30 0 b 40 0 50 0 60 0");
  const moved = movePoint(path, { c: 0, s: 0, at: "to" }, { x: 30, y: 10 });
  assert.equal(formatDrawing(moved), "m 0 0 b 10 0 20 10 30 10 40 10 50 0 60 0");
  const handle = movePoint(path, { c: 0, s: 1, at: "c1" }, { x: 40, y: -5 });
  assert.equal(formatDrawing(handle), "m 0 0 b 10 0 20 0 30 0 40 -5 50 0 60 0");
  assert.equal(formatDrawing(path), "m 0 0 b 10 0 20 0 30 0 40 0 50 0 60 0", "the path itself is left alone");
});

test("points are added on a segment, curves keep their shape, and removed", () => {
  const square = parseDrawing("m 0 0 l 100 0 100 100 0 100");
  const hit = nearestOnPath(square, { x: 50, y: 3 });
  assert.deepEqual([hit.c, hit.s, hit.t], [0, 0, 0.5]);
  assert.equal(formatDrawing(insertPoint(square, 0, 0, 0.5)), "m 0 0 l 50 0 100 0 100 100 0 100");
  const curve = parseDrawing("m 0 0 b 0 100 100 100 100 0");
  assert.equal(formatDrawing(insertPoint(curve, 0, 0, 0.5)), "m 0 0 b 0 50 25 75 50 75 75 75 100 50 100 0");
  assert.equal(formatDrawing(deletePoint(square, { c: 0, s: 1, at: "to" })), "m 0 0 l 100 0 0 100");
  assert.equal(formatDrawing(deletePoint(square, { c: 0, at: "start" })), "m 100 0 l 100 100 0 100");
  const triangle = parseDrawing("m 0 0 l 10 0 10 10");
  assert.equal(deletePoint(triangle, { c: 0, s: 0, at: "to" }), null, "nothing left to draw");
  assert.equal(formatDrawing(toggleCurve(parseDrawing("m 0 0 l 30 0 30 30"), 0, 0)), "m 0 0 b 10 0 20 0 30 0 l 30 30");
});

const head = raw => parseEventText(raw).inline;
const write = (raw, ops) => {
  const ev = parseEventText(raw);
  return serializeEventText({ plain: ev.plain, line: ev.line, inline: ops });
};

test("the head \\t are rows, one per animated tag", () => {
  const raw = "{\\b1\\t(0,500,\\fs80\\1c&H0000FF&)\\t(\\blur3)}你{\\t(\\fscx50)}好";
  const { rows, elsewhere } = headTransforms(head(raw), 2000);
  assert.deepEqual(rows.map(r => [r.target.n, r.t1, r.t2, r.accel, r.shared]),
    [["fs", 0, 500, 1, 2], ["1c", 0, 500, 1, 2], ["blur", 0, 2000, 1, 1]]);
  assert.equal(elsewhere, 1);
});

test("a row's timing, value and removal; a new row runs over the whole line", () => {
  const raw = "{\\t(0,500,\\fs80\\bord4)}你好";
  const [fs, bord] = headTransforms(head(raw), 2000).rows;
  assert.equal(write(raw, setRowTiming(head(raw), bord, 200, 800, 2)),
    "{\\t(0,500,\\fs80)\\t(200,800,2,\\bord4)}你好", "a tag that shares its \\t gets one of its own");
  assert.equal(write(raw, setRowValue(head(raw), fs, 90)), "{\\t(0,500,\\fs90\\bord4)}你好");
  assert.equal(write(raw, removeRow(head(raw), fs)), "{\\t(0,500,\\bord4)}你好");
  const plain = "你好";
  assert.equal(write(plain, addRow(head(plain), "frz", 30, 1500)), "{\\t(0,1500,\\frz30)}你好");
  const only = "{\\t(\\blur2)}你";
  assert.equal(write(only, removeRow(head(only), headTransforms(head(only), 1000).rows[0])), "你");
});
