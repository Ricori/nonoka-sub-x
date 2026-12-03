import assert from "node:assert/strict";
import test from "node:test";

import { setStyleSheet } from "../src/editor/ass.ts";
import { buildAss } from "../src/editor/lib/assBuild.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { playStore } from "../src/editor/store/playStore.ts";
import { selectLane } from "../src/editor/store/stageStore.ts";
import { resetHistory, undo } from "../src/editor/lib/history.ts";
import {
  blocksOf, clearFormat, formatRange, insertText, setBlockSource, setInline, setSource, sourceOf,
} from "../src/editor/lib/richEdit.ts";
import { addRow, headTransforms, setRowTiming } from "../src/subtitles/ass/transform.ts";
import { parseEventText } from "../src/subtitles/ass/eventText.ts";
import { tag } from "../src/subtitles/ass/tags.ts";
import { srtText } from "../src/subtitles/ass/srt.ts";
import { buildSrtFrom } from "../src/subtitles/build.ts";
import { kModeOf, resetKaraokeOf, setKaraokeMode, setKaraokeOf } from "../src/editor/lib/karaoke.ts";

// The rich text box: the toolbar, a tag block's editor and source mode, driven through the
// real stores (the same path the editor takes), plus what SRT makes of the tags.

const SHEET = [
  "[V4+ Styles]",
  "Style: origin,方正准圆_GBK,70,&H00FFF9FD,&HF0000000,&H00EF9320,&H30633306,"
  + "0,0,0,0,100,100,7,0,1,2,2,8,12,12,30,1",
  "Style: cn,方正准圆_GBK,70,&H00FFF9FD,&HF0000000,&H00EF9320,&H30633306,"
  + "0,0,0,0,100,100,7,0,1,2,2,2,12,12,30,1",
].join("\n");

const lane = (style) => ({ hidden: false, style });

function load(seg) {
  resetHistory();
  setStyleSheet(SHEET);
  docStore.set({
    segs: [{ t0: 1, t1: 3, ja: "", zh: "你好世界", ...seg }],
    tracks: [],
    trackMeta: { name: "默认轨", ja: lane("origin"), zh: lane("cn") },
    effects: [],
    styles: SHEET,
    rev: 0,
  });
  playStore.set({ t: 2 });
  selectLane(null);
  return docStore.get().segs[0];
}

const seg0 = () => docStore.get().segs[0];
const zhEvent = () => buildAss().split(/\r?\n/).find(l => l.startsWith("Dialogue:") && l.includes(",cn,"));
const tagged = raw => {
  const ev = parseEventText(raw);
  return { line: ev.line, inline: ev.inline };
};

test("bold on the selected words is one undo step and reaches the preview", () => {
  load();
  formatRange(seg0(), "zh", 1, 3, [tag("b", 1)]);
  assert.equal(sourceOf(seg0(), "zh"), "你{\\b1}好世{\\b}界");
  assert.match(zhEvent(), /你\{\\b1\}好世\{\\b\}界$/);
  undo();
  assert.equal(sourceOf(seg0(), "zh"), "你好世界");
  assert.equal(seg0().ass, undefined, "no tags left: the binding goes");
});

test("no selection formats the whole line; clearing takes it back", () => {
  load();
  formatRange(seg0(), "zh", 2, 2, [tag("i", 1)]);
  assert.equal(sourceOf(seg0(), "zh"), "{\\i1}你好世界");
  clearFormat(seg0(), "zh", 0, 0);
  assert.equal(sourceOf(seg0(), "zh"), "你好世界");
});

test("a colour dragged through many values is one undo step", () => {
  load();
  for (const hex of ["#ff0000", "#00ff00", "#0000ff"]) {
    formatRange(seg0(), "zh", 0, 0, [tag("1c", hex)], "rich:colour:zh");
  }
  assert.equal(sourceOf(seg0(), "zh"), "{\\1c&HFF0000&}你好世界");
  undo();
  assert.equal(sourceOf(seg0(), "zh"), "你好世界");
});

test("an inserted break moves the tags after it along", () => {
  load({ ass: { zh: tagged("你好{\\b1}世界") } });
  insertText(seg0(), "zh", 1, 1, "\n");
  assert.equal(seg0().zh, "你\n好世界");
  assert.equal(sourceOf(seg0(), "zh"), "你\\N好{\\b1}世界");
});

test("a tag block's editor rewrites that block; line tags typed there go to the line", () => {
  load({ ass: { zh: tagged("你好{\\b1}世界") } });
  assert.equal(blocksOf(seg0(), "zh").length, 1);
  setBlockSource(seg0(), "zh", 0, "\\i1\\pos(100,200)");
  assert.equal(sourceOf(seg0(), "zh"), "{\\pos(100,200)}你好{\\i1}世界");
  setBlockSource(seg0(), "zh", 0, "");
  assert.equal(sourceOf(seg0(), "zh"), "{\\pos(100,200)}你好世界", "an empty block goes away");
});

test("source mode parses the line, text and tags", () => {
  load();
  setSource(seg0(), "zh", "{\\an8}你{\\u1}好\\N世界");
  assert.equal(seg0().zh, "你好\n世界");
  assert.equal(sourceOf(seg0(), "zh"), "{\\an8}你{\\u1}好\\N世界");
});

test("SRT keeps bold, italic and underline and drops the rest", () => {
  const srt = raw => {
    const ev = parseEventText(raw);
    return srtText(ev.plain, ev.inline);
  };
  assert.equal(srt("你{\\b1}好世{\\b0}界"), "你<b>好世</b>界");
  assert.equal(srt("{\\i1\\c&H0000FF&}一{\\b700}二{\\r}三"), "<i>一<b>二</b></i>三");
  assert.equal(srt("{\\b1}一{\\i1}二{\\b0}三"), "<b>一<i>二</i></b><i>三</i>");
  assert.equal(srt("{\\u1}一\\n二\\h三"), "<u>一 二 三</u>", "soft break and hard space are spaces");
  assert.equal(srt("{\\fs90}一二"), "一二");
});

test("SRT export writes a line's tags as SRT tags", () => {
  load({ zh: "你好", ass: { zh: tagged("你{\\i1}好") } });
  const out = buildSrtFrom({ segs: docStore.get().segs, tracks: [] }, "zh");
  assert.equal(out, "1\n00:00:01,000 --> 00:00:03,000\n你<i>好</i>\n\n");
});

test("the source lane's K axis is kept beside the words or written as \\k tags", () => {
  load({ ja: "あい", k: [{ t0: 1, t1: 2, text: "あ" }, { t0: 2, t1: 3, text: "い" }] });
  assert.equal(kModeOf(seg0(), "ja"), null);
  setKaraokeMode(-1, "ja", "kf");
  assert.equal(sourceOf(seg0(), "ja"), "{\\kf100}あ{\\kf100}い");
  assert.equal(seg0().k, undefined, "one place only");
  setKaraokeOf(seg0(), "ja", [{ t0: 1, t1: 1.4, text: "あ" }, { t0: 1.4, t1: 3, text: "い" }]);
  assert.equal(sourceOf(seg0(), "ja"), "{\\kf40}あ{\\kf160}い", "an edit keeps the kind");
  setKaraokeMode(-1, "ja", null);
  assert.equal(sourceOf(seg0(), "ja"), "あい");
  assert.deepEqual(seg0().k.map(u => [u.text, u.t0, u.t1]), [["あ", 1, 1.4], ["い", 1.4, 3]]);
  undo();
  assert.equal(sourceOf(seg0(), "ja"), "{\\kf40}あ{\\kf160}い");
});

test("the translation lane's K axis is written as \\k tags", () => {
  load();
  resetKaraokeOf(seg0(), "zh");
  assert.equal(sourceOf(seg0(), "zh"), "{\\k50}你{\\k50}好{\\k50}世{\\k50}界");
});

test("an animation added and dragged is one undo step each", () => {
  load();
  setInline(seg0(), "zh", addRow(seg0().ass?.zh?.inline, "frz", 30, 2000));
  assert.equal(sourceOf(seg0(), "zh"), "{\\t(0,2000,\\frz30)}你好世界");
  const ops0 = seg0().ass.zh.inline;
  const [row] = headTransforms(ops0, 2000).rows;
  setInline(seg0(), "zh", setRowTiming(ops0, row, 100, 1000, 1));
  setInline(seg0(), "zh", setRowTiming(ops0, row, 300, 1500, 1), undefined, false);
  assert.equal(sourceOf(seg0(), "zh"), "{\\t(300,1500,\\frz30)}你好世界");
  undo();
  assert.equal(sourceOf(seg0(), "zh"), "{\\t(0,2000,\\frz30)}你好世界");
});
