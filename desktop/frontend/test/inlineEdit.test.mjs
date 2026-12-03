import assert from "node:assert/strict";
import test from "node:test";

import { parseEventText, serializeEventText } from "../src/subtitles/ass/eventText.ts";
import { applyRange, clearRange, lookAt } from "../src/subtitles/ass/inlineEdit.ts";
import { tag } from "../src/subtitles/ass/tags.ts";

// The rich text box's toolbar: format a stretch, clear a stretch. The words after the stretch
// must look as they did, and tags of other kinds must stay where they are.

const run = (raw, fn) => {
  const ev = parseEventText(raw);
  const inline = fn(ev.plain, ev.inline);
  return serializeEventText({ plain: ev.plain, line: ev.line, inline });
};

test("formatting a stretch opens it with the tag and closes it with what was there", () => {
  assert.equal(run("你好世界", (p, ops) => applyRange(p, ops, 1, 3, [tag("b", 1)])), "你{\\b1}好世{\\b}界");
  assert.equal(run("{\\b1}你好世界", (p, ops) => applyRange(p, ops, 1, 3, [tag("b", 0)])),
    "{\\b1}你{\\b0}好世{\\b1}界", "the words after are bold again");
  assert.equal(run("你好世界", (p, ops) => applyRange(p, ops, 2, 4, [tag("i", 1)])), "你好{\\i1}世界",
    "nothing to restore at the end of the line");
});

test("tags of the same kind inside the stretch go; other kinds stay", () => {
  assert.equal(
    run("一{\\c&H0000FF&\\k20}二三四", (p, ops) => applyRange(p, ops, 0, 3, [tag("1c", "#00ff00")])),
    "{\\1c&H00FF00&}一{\\k20}二三{\\c&H0000FF&}四");
});

test("a tag already set where the stretch ends is not restored twice", () => {
  assert.equal(run("一二{\\b0}三", (p, ops) => applyRange(p, ops, 0, 2, [tag("b", 1)])), "{\\b1}一二{\\b0}三");
});

test("clearing goes back to the style and keeps the look after it", () => {
  assert.equal(run("{\\b1\\i1}一二三四", (p, ops) => clearRange(p, ops, 1, 3)), "{\\b1\\i1}一{\\r}二三{\\b1\\i1}四");
  assert.equal(run("{\\b1}一二{\\an8}三", (p, ops) => clearRange(p, ops, 0, 3)), "{\\an8}一二三");
  assert.equal(run("一{\\k10}二三", (p, ops) => clearRange(p, ops, 0, 3)), "一{\\k10}二三", "karaoke stays");
});

test("the look at a character counts tags written at it, aliases folded", () => {
  const { inline } = parseEventText("{\\b1}一{\\c&H0000FF&\\fr15}二{\\r}三");
  assert.deepEqual([...lookAt(inline, 1)], [["b", 1], ["1c", "#ff0000"], ["frz", 15]]);
  assert.deepEqual([...lookAt(inline, 2)], []);
});

test("applyRange preserves drawing op order, clearRange preserves \\rStyle, and composite \\alpha interacts cleanly with \\1a", () => {
  assert.equal(
    run("{\\p1}m 0 0 l 10 0 10 10{\\p0}Hello", (p, ops) => applyRange(p, ops, 0, 5, [tag("b", 1)])),
    "{\\p1}m 0 0 l 10 0 10 10{\\p0\\b1}Hello",
  );
  assert.equal(
    run("{\\rAlt}Hello World", (p, ops) => clearRange(p, ops, 0, 5)),
    "Hello{\\rAlt} World",
  );
  assert.equal(
    run("{\\alpha&H80&}Hello World", (p, ops) => applyRange(p, ops, 0, 5, [tag("1a", 0)])),
    "{\\2a&H80&\\3a&H80&\\4a&H80&\\1a&H00&}Hello{\\1a&H80&} World",
  );
});
