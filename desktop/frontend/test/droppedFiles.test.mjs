import assert from "node:assert/strict";
import test from "node:test";

import { sortDroppedFiles } from "../src/app/droppedFiles.ts";

test("a drop is sorted into media, subtitles and the rest", () => {
  assert.deepEqual(sortDroppedFiles([
    "D:\\录像\\第1话.mp4", "D:\\录像\\第1话.ja.ASS", "D:\\录像\\b.ssa", "/home/a/c.srt", "D:\\录像\\封面.png", "D:\\录像\\ass",
  ]), {
    media: ["D:\\录像\\第1话.mp4"],
    subtitles: ["D:\\录像\\第1话.ja.ASS", "D:\\录像\\b.ssa", "/home/a/c.srt"],
    ignored: 2,
  });
});
