import assert from "node:assert/strict";
import test from "node:test";

import { retimeEventText } from "../src/subtitles/ass/retime.ts";
import { srcToOut } from "../src/subtitles/pieces.ts";
import { piecesAss } from "../src/subtitles/build.ts";

// Keep 10–11 s and 12–20 s: an event at 10–14 s loses the second between 11 and 12
const P = [{ t0: 10, t1: 11 }, { t0: 12, t1: 20 }];
const map = t => srcToOut(P, t);

test("text without timed tags comes back untouched", () => {
  for (const raw of ["plain", "{\\an8\\pos(1,2)}x", "{\\fs 20}odd {\\t(\\fs10)}spacing"]) {
    assert.equal(retimeEventText(raw, 10, 14, map), raw);
  }
});

test("an uncut event keeps its timed tags exactly", () => {
  const raw = "{\\fad(200,300)\\t(0,500,\\fs80)\\move(0,0,1,1,100,900)\\k20}a{\\k30}b";
  assert.equal(retimeEventText(raw, 12, 15, map), raw);
});

test("times inside or after a cut move to where the kept video resumes", () => {
  // 11.5 s is inside the cut, so it lands where the video resumes (1 s into the output event)
  assert.equal(retimeEventText("{\\t(1500,2500,\\fs80)}x", 10, 14, map), "{\\t(1000,1500,\\fs80)}x");
  assert.equal(retimeEventText("{\\move(0,0,9,9,0,3000)}x", 10, 14, map), "{\\move(0,0,9,9,0,2000)}x");
  assert.equal(retimeEventText("{\\fade(255,0,255,0,500,1500,4000)}x", 10, 14, map),
    "{\\fade(255,0,255,0,500,1000,3000)}x");
});

test("\\fad keeps its fade-out measured from the new end", () => {
  // cut lands in the middle: fade-in before it and fade-out after it stay as they were
  assert.equal(retimeEventText("{\\fad(300,400)}x", 10, 14, map), "{\\fad(300,400)}x");
  // the fade-in spans the cut and shrinks
  assert.equal(retimeEventText("{\\fad(1500,400)}x", 10, 14, map), "{\\fad(1000,400)}x");
});

test("karaoke syllables over the cut shrink and the rest keep their length", () => {
  // syllables 10–10.5, 10.5–11.5 (runs into the cut), 11.5–12.5 s (starts inside it)
  assert.equal(retimeEventText("{\\k50}a{\\k100}b{\\kf100}c", 10, 14, map), "{\\k50}a{\\k50}b{\\kf50}c");
});

test("piecesAss moves timed tags inside the text field only", () => {
  const ass = "[Events]\nFormat: x\n"
    + "Dialogue: 0,0:00:10.00,0:00:14.00,A,,0,0,0,fx,{\\t(1500,2500,\\fs80)}a,b\n";
  assert.equal(piecesAss(ass, P), "[Events]\nFormat: x\n"
    + "Dialogue: 0,0:00:00.00,0:00:03.00,A,,0,0,0,fx,{\\t(1000,1500,\\fs80)}a,b\n");
});

test("trimming past an intro \\t or \\move does not collapse to (0,0)", () => {
  // Cut removes 10–11 s (the whole intro 0..300 ms); keep 11–14 s
  const cut = [{ t0: 0, t1: 10 }, { t0: 11, t1: 20 }];
  const m = t => srcToOut(cut, t);
  assert.equal(retimeEventText("{\\t(0,300,\\alpha&H00&)}x", 10, 14, m), "{\\t(-1,0,\\alpha&H00&)}x");
  assert.equal(retimeEventText("{\\move(0,0,100,0,0,300)}x", 10, 14, m), "{\\move(0,0,100,0,-1,0)}x");
});
