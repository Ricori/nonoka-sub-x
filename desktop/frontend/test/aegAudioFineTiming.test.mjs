import assert from "node:assert/strict";
import test from "node:test";

import { createAegKaraokeDraft } from "../src/aeg-editor/aegKaraoke.ts";
import { adjustAegDialogueTiming, adjustAegKaraokeTiming } from "../src/aeg-editor/aegAudioFineTiming.ts";

test("对白 10 ms 精调只移动活动行指定边界并在另一边界止步", () => {
  assert.deepEqual(adjustAegDialogueTiming({ start: 1, end: 2 }, "start", -1), { start: 0.99, end: 2 });
  assert.deepEqual(adjustAegDialogueTiming({ start: 1, end: 2 }, "start", 200), { start: 2, end: 2 });
  assert.deepEqual(adjustAegDialogueTiming({ start: 1, end: 2 }, "end", -200), { start: 1, end: 1 });
  assert.deepEqual(adjustAegDialogueTiming({ start: 1, end: 2 }, "end", 1), { start: 1, end: 2.01 });
});

test("卡拉 OK 长度精调遵循当前音节和平移后续项控制器规则", () => {
  const original = createAegKaraokeDraft("{\\k50}a{\\k50}b{\\k50}c", 0, 1.5);
  const movedCurrent = adjustAegKaraokeTiming(original, 0, "length", 1, false);
  assert.deepEqual(movedCurrent.syllables.map(syllable => [syllable.startTime, syllable.endTime]), [
    [0, 0.51], [0.51, 1], [1, 1.5],
  ], "ordinary length adjustment changes only the current syllable's end marker");
  const shiftedRight = adjustAegKaraokeTiming(original, 0, "length", 1, true);
  assert.deepEqual(shiftedRight.syllables.map(syllable => [syllable.startTime, syllable.endTime]), [
    [0, 0.51], [0.51, 1.01], [1.01, 1.5],
  ], "positive shifted length moves following markers in controller order");
  const shiftedLeft = adjustAegKaraokeTiming(original, 0, "length", -1, true);
  assert.deepEqual(shiftedLeft.syllables.map(syllable => [syllable.startTime, syllable.endTime]), [
    [0, 0.49], [0.49, 0.99], [0.99, 1.5],
  ], "negative shifted length moves subsequent syllable boundaries without reordering them");
});

test("卡拉 OK 开始/长度命令边界遵循首尾及相邻音节约束", () => {
  const original = createAegKaraokeDraft("{\\k50}a{\\k50}b", 0, 1);
  assert.equal(adjustAegKaraokeTiming(original, 0, "start", -1), original,
    "the first syllable has no preceding boundary");
  assert.equal(adjustAegKaraokeTiming(original, 1, "length", 1), original,
    "the last syllable has no following marker");
  const leftMovedPastEnd = adjustAegKaraokeTiming(original, 1, "start", 100);
  assert.deepEqual(leftMovedPastEnd.syllables.map(syllable => [syllable.startTime, syllable.endTime]), [
    [0, 1], [1, 1],
  ], "a preceding boundary stops at the current syllable's end and may leave a zero-duration syllable");
});
