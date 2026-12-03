import assert from "node:assert/strict";
import test from "node:test";

import { parseEventText, serializeEventText } from "../src/subtitles/ass/eventText.ts";
import { mergeLaneAss, rebaseInline, setLaneText, splitLaneAss } from "../src/subtitles/richText.ts";

const at = ops => ops.map(op => op.at);
const lane = raw => {
  const ev = parseEventText(raw);
  return { plain: ev.plain, ass: { src: "e1", line: Object.keys(ev.line).length ? ev.line : undefined, inline: ev.inline } };
};
const write = (plain, ass) => serializeEventText({ plain, line: ass.line ?? {}, inline: ass.inline ?? [] });

test("ops before an edit stay, after it shift, inside it gather at its start", () => {
  const ops = [{ at: 1, tags: [] }, { at: 3, tags: [] }, { at: 6, tags: [] }];
  assert.deepEqual(at(rebaseInline("abcdefg", "abXYZcdefg", ops)), [1, 6, 9]);   // insert at 2
  assert.deepEqual(at(rebaseInline("abcdefg", "abfg", ops)), [1, 2, 3]);         // delete cde
  assert.deepEqual(at(rebaseInline("abcdefg", "abcdefgh", ops)), [1, 3, 6]);     // append
  assert.deepEqual(at(rebaseInline("abcdefg", "Zbcdefg", ops)), [1, 3, 6]);      // replace first
});

test("typing keeps a coloured word coloured", () => {
  const { plain, ass } = lane("早上{\\c&H0000FF&}好{\\r}啊");
  const seg = { ja: "", zh: plain, ass: { zh: ass } };
  setLaneText(seg, "zh", "早安好啊");
  assert.equal(write(seg.zh, seg.ass.zh), "早安{\\c&H0000FF&}好{\\r}啊");
  setLaneText(seg, "zh", "早安好呀啊");
  assert.equal(write(seg.zh, seg.ass.zh), "早安{\\c&H0000FF&}好{\\r}呀啊");
});

test("a lane without inline tags is just set", () => {
  const seg = { ja: "a", zh: "", ass: { ja: { src: "e1" } } };
  const before = seg.ass;
  setLaneText(seg, "ja", "b");
  assert.equal(seg.ja, "b");
  assert.equal(seg.ass, before);
});

test("a split tail opens with the look in force at the cut", () => {
  const { plain, ass } = lane("{\\fad(200,300)\\an8}前半，{\\b1}后{\\c&H0000FF&}半");
  // "前半，" | "后半"
  const [head, tail] = splitLaneAss(ass, 3, 3);
  assert.equal(write(plain.slice(0, 3), head), "{\\an8\\fad(200,0)}前半，");
  assert.equal(write(plain.slice(3), tail), "{\\an8\\fad(0,300)\\b1}后{\\c&H0000FF&}半");
  assert.equal(head.src, "e1");
  assert.equal(tail.src, undefined);
  assert.equal(tail.after, "e1");
});

test("a merge resets the look at the seam and keeps the first line's tags", () => {
  const a = lane("{\\an8}甲{\\b1}乙").ass;
  const b = { src: "e2", line: parseEventText("{\\an2\\pos(1,2)}x").line, inline: parseEventText("丙{\\i1}丁").inline };
  const merged = mergeLaneAss(a, "甲乙", b);
  assert.equal(write("甲乙丙丁", merged), "{\\an8\\pos(1,2)}甲{\\b1}乙{\\r}丙{\\i1}丁");
  assert.equal(merged.src, "e1");
  // b had its own style: the seam switches to it
  assert.equal(write("ab", mergeLaneAss(undefined, "a", { src: "e2" }, "Alt")), "a{\\rAlt}b");
});

test("rebaseInline never splits UTF-16 surrogate pairs and splitLaneAss does not copy \\t to the tail", () => {
  const ev = parseEventText("😀{\\b1}x");
  const rebased = rebaseInline(ev.plain, "😁", ev.inline);
  const out = serializeEventText({ plain: "😁", line: {}, inline: rebased });
  assert.equal(out, "{\\b1}😁", "tag moves before the emoji, never into the middle of its surrogate pair");

  const anim = lane("{\\t(0,500,\\fs80)\\b1}前半后半");
  const [, tail] = splitLaneAss(anim.ass, 2, 2);
  const tailText = write("后半", tail);
  assert.ok(tailText.includes("\\b1") && !tailText.includes("\\t("), tailText);
});
