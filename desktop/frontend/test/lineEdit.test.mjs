import assert from "node:assert/strict";
import test from "node:test";

import { parseEventText, serializeEventText } from "../src/subtitles/ass/eventText.ts";
import { lineOverrides, movedLane, setLineFields } from "../src/subtitles/ass/lineEdit.ts";

// "This line only": the style panel's field vocabulary written as head tags. What the panel
// reads back must be what it wrote, and a value equal to the style's leaves no tag behind.

const BASE = {
  fontname: "方正准圆_GBK", fontsize: "70", bold: "0", italic: "0", underline: "0", strikeout: "0",
  primarycolour: "&H00FFFFFF", secondarycolour: "&H000000FF", outlinecolour: "&H00000000",
  backcolour: "&H80000000", outline: "2", shadow: "2", scalex: "100", scaley: "100", spacing: "0",
  angle: "0", alignment: "2", marginl: "10", marginr: "10", marginv: "30",
};

const laneOf = raw => {
  const ev = parseEventText(raw);
  return { line: ev.line, inline: ev.inline };
};
const textOf = (plain, lane) => serializeEventText({ plain, line: lane.line ?? {}, inline: lane.inline ?? [] });

test("fields become head tags and read back the same", () => {
  const lane = setLineFields(undefined, {
    fontname: "Arial", fontsize: 90, bold: -1, primarycolour: "&H000000FF", outline: 4, angle: 15,
    alignment: 8, marginv: 120,
  }, BASE);
  assert.equal(textOf("你好", lane), "{\\an8\\fnArial\\fs90\\b1\\1c&H0000FF&\\bord4\\frz15}你好");
  assert.deepEqual(lane.margin, [0, 0, 120]);
  assert.deepEqual(lineOverrides(lane, BASE), {
    fontname: "Arial", fontsize: "90", bold: "-1", primarycolour: "&H000000FF", outline: "4", angle: "15",
    alignment: "8", marginv: "120",
  });
});

test("the style's own value, or null, takes the tag away", () => {
  let lane = setLineFields(undefined, { fontsize: 90, bold: -1 }, BASE);
  lane = setLineFields(lane, { fontsize: 70 }, BASE);
  assert.equal(textOf("字", lane), "{\\b1}字");
  lane = setLineFields(lane, { bold: null }, BASE);
  assert.deepEqual(lane, {});
});

test("a colour writes only the part that differs from the style", () => {
  const alphaOnly = setLineFields(undefined, { primarycolour: "&H80FFFFFF" }, BASE);
  assert.equal(textOf("字", alphaOnly), "{\\1a&H80&}字");
  assert.equal(lineOverrides(alphaOnly, BASE).primarycolour, "&H80FFFFFF");
  const back = setLineFields(undefined, { backcolour: "&H80FF0000" }, BASE);
  assert.equal(textOf("字", back), "{\\4c&HFF0000&}字", "alpha 80 is the style's");
});

test("tags the file wrote are edited in place, the rest of the line kept", () => {
  const lane = laneOf("{\\an7\\pos(10,20)\\fs50\\c&H00FF00&\\fsc120}前{\\i1}后");
  assert.deepEqual(lineOverrides(lane, BASE), {
    fontsize: "50", primarycolour: "&H0000FF00", scalex: "120", scaley: "120", alignment: "7",
  });
  const next = setLineFields(lane, { scalex: 150, primarycolour: null }, BASE);
  assert.equal(textOf("前后", next), "{\\an7\\pos(10,20)\\fs50\\fscy120\\fscx150}前{\\i1}后");
});

test("\\r at the head clears what came before it; \\alpha splits when one alpha changes", () => {
  assert.deepEqual(lineOverrides(laneOf("{\\fs50\\r\\b1}x"), BASE), { bold: "-1" });
  const lane = setLineFields(laneOf("{\\alpha&H40&}x"), { outlinecolour: "&H00000000" }, BASE);
  assert.equal(textOf("x", lane), "{\\1a&H40&\\2a&H40&\\4a&H40&}x");
});

test("a relative \\fs is not a size of its own", () => {
  assert.deepEqual(lineOverrides(laneOf("{\\fs+10}x"), BASE), {});
});

test("3D rotation, shear and blur are line-only: 0 is the style's, and reads back", () => {
  const lane = setLineFields(undefined, { frx: 30, fay: 0.25, blur: 2 }, BASE);
  assert.equal(textOf("x", lane), "{\\frx30\\fay0.25\\blur2}x");
  assert.deepEqual(lineOverrides(lane, BASE), { frx: "30", fay: "0.25", blur: "2" });
  assert.deepEqual(setLineFields(lane, { frx: 0, fay: 0, blur: 0 }, BASE), {});
});

test("moving a line shifts its \\pos or both \\move ends, or pins it where it was", () => {
  const anchor = { x: 960.4, y: 1050.6 };
  assert.equal(textOf("x", movedLane(undefined, anchor, 10.2, -5)), "{\\pos(971,1046)}x");
  assert.equal(textOf("x", movedLane(laneOf("{\\pos(100.5,20)\\b1}x"), anchor, 10, 0)), "{\\pos(110.5,20)\\b1}x");
  assert.equal(textOf("x", movedLane(laneOf("{\\move(0,0,100,50,200,800)}x"), anchor, 5, 5)),
    "{\\move(5,5,105,55,200,800)}x", "the times stay");
});
