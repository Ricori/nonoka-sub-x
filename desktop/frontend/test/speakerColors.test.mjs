import assert from "node:assert/strict";
import test from "node:test";

import { buildAssFrom } from "../src/subtitles/build.ts";
import { DEFAULT_STYLE_SHEET } from "../src/subtitles/constants.ts";
import { composeSheet } from "../src/subtitles/styles.ts";

const lane = (style, hidden = false) => ({ hidden, style });
const track = (id, name, zh = "cn", at = 1) => ({
  id, name, ja: lane("origin", true), zh: lane(zh), segs: [{ t0: at, t1: at + 1, ja: "", zh: name }],
});
const source = (...tracks) => ({
  segs: [{ t0: 0, t1: 1, ja: "", zh: "主讲" }], effects: [], tracks,
  trackMeta: { name: "说话人 s1", ja: lane("origin", true), zh: lane("cn") },
});
const styles = (ass) => Object.fromEntries(ass.split("\n").filter((line) => line.startsWith("Style: "))
  .map((line) => [line.slice(7).split(",")[0], line.split(",")[5]]));
const styleOf = (ass, text) => ass.split("\n").find((line) => line.startsWith("Dialogue:") && line.includes(text)).split(",")[3];

test("each separated speaker gets an outline of their own, small lanes are grey, the main lane keeps its look", () => {
  const sheet = composeSheet(DEFAULT_STYLE_SHEET);
  const ass = buildAssFrom(source(track("diar1", "说话人 s2"), track("diar2", "小明", "cn", 3), track("diar3", "其他1", "cn", 5)), sheet);
  const outline = styles(ass);
  assert.equal(styleOf(ass, "主讲"), "cn");
  const [second, third, small] = ["说话人 s2", "小明", "其他1"].map((name) => outline[styleOf(ass, name)]);
  assert.deepEqual([second, third, small], ["&H008C4E1E", "&H00993A5B", "&H007A7A7A"]);
  assert.equal(outline.cn, styles(buildAssFrom(source(), sheet)).cn);
});

test("a track the user gave a style, an imported track and a hidden lane stay as they are", () => {
  const sheet = composeSheet(DEFAULT_STYLE_SHEET);
  const ass = buildAssFrom(source(track("diar1", "说话人 s2", "蓝字白边"), track("axis1", "嘉宾", "cn", 3), track("t9", "手工轨", "cn", 5)), sheet);
  assert.equal(styleOf(ass, "说话人 s2"), "蓝字白边");
  assert.equal(styleOf(ass, "嘉宾"), "cn");
  assert.equal(styleOf(ass, "手工轨"), "cn");
  assert.deepEqual(Object.keys(styles(ass)), sheet.styleNames);
});

test("building twice gives the same text", () => {
  const sheet = composeSheet(DEFAULT_STYLE_SHEET);
  const doc = source(track("diar1", "说话人 s2"));
  assert.equal(buildAssFrom(doc, sheet), buildAssFrom(doc, sheet));
});
