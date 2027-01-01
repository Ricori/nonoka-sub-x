import test from "node:test";
import assert from "node:assert/strict";
import { defaultExportStem, effectiveExportFileName, formatExportPreviewPath, stripVideoExt } from "../src/export/outputPath.ts";

test("export output path helpers strip extensions and format preview paths", () => {
  assert.equal(stripVideoExt("clip - 字幕.mp4"), "clip - 字幕");
  assert.equal(stripVideoExt("clip - 字幕.MKV"), "clip - 字幕");
  assert.equal(stripVideoExt("ep.01"), "ep.01");

  assert.equal(defaultExportStem("clip - 字幕.mp4", true), "clip - 字幕");
  assert.equal(defaultExportStem("clip - 字幕.mp4", false), "clip - 字幕 - 无字幕");

  assert.equal(effectiveExportFileName("0101", "clip.mp4", true, "mp4"), "0101.mp4");
  assert.equal(effectiveExportFileName("0101.mp4", "clip.mp4", true, "mkv"), "0101.mkv");
  assert.equal(effectiveExportFileName("   ", "clip - 字幕.mp4", false, "mkv"), "clip - 字幕 - 无字幕.mkv");

  assert.equal(
    formatExportPreviewPath("C:\\Users\\Chika\\Desktop", "0101", "clip.mp4", true, "mp4"),
    "C:\\Users\\Chika\\Desktop\\0101.mp4",
  );
  assert.equal(
    formatExportPreviewPath("C:\\", "0101", "clip.mp4", true, "mp4"),
    "C:\\0101.mp4",
  );
  assert.equal(
    formatExportPreviewPath("/Users/chika/Desktop/", "0101", "clip.mp4", true, "mkv"),
    "/Users/chika/Desktop/0101.mkv",
  );
  assert.equal(
    formatExportPreviewPath("", "0101", "clip.mp4", true, "mp4"),
    "",
  );
});
