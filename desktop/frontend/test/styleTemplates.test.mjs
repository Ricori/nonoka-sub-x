import assert from "node:assert/strict";
import test from "node:test";

import { getStyleSheet, setStyleSheet } from "../src/editor/ass.ts";
import { buildAss } from "../src/editor/lib/assBuild.ts";
import { redo, resetHistory, undo } from "../src/editor/lib/history.ts";
import { beginDrag, nudgeSelection } from "../src/editor/lib/stageDrag.ts";
import { boxForLane } from "../src/editor/lib/stageHit.ts";
import {
  applyLookTo, applyTemplate, changedDefaults, createTemplate, exportTemplates, importTemplates, laneTemplate,
  patchLaneStyle, patchTemplate, removeTemplate, renameTemplate, restoreDefaults, saveLaneAsTemplate, segTemplate, setSegStyle,
  templateLocked, templateNames, usedTemplateLabel,
} from "../src/editor/lib/styleEdit.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { playStore } from "../src/editor/store/playStore.ts";
import { selectLane, stageStore } from "../src/editor/store/stageStore.ts";
import { modalStore } from "../src/editor/store/uiStore.ts";
import { DEFAULT_STYLE_SHEET } from "../src/subtitles/constants.ts";
import { resampleStyleText } from "../src/subtitles/styleEdit.ts";
import { templatesText } from "../src/subtitles/styleTemplates.ts";
import { ensureScreenTextStyle, parseSheet } from "../src/subtitles/styles.ts";

// 用户只认模板：轨道套用模板，微调只留在那条轨道上；模板在样式管理器里增删改。

const lane = (style, hidden = false) => ({ hidden, style });
const track = (id, name, style = "cn", segs = []) =>
  ({ id, name, ja: lane("origin", true), zh: lane(style), hja: 44, hzh: 44, segs });

function load(over = {}) {
  resetHistory();
  setStyleSheet(DEFAULT_STYLE_SHEET);
  docStore.set({
    segs: [{ t0: 1, t1: 3, ja: "こんにちは", zh: "你好" }],
    tracks: [track("t1", "说话人 1"), track("t2", "说话人 2")],
    trackMeta: { name: "默认轨", ja: lane("origin"), zh: lane("cn") },
    effects: [], styles: DEFAULT_STYLE_SHEET, rev: 0, correctOnly: false, ...over,
  });
  playStore.set({ t: 2, playing: false });
  modalStore.set({ sideTab: "subtitle" });
  stageStore.set({ scope: "track" });
  selectLane(null);
}

const styles = () => docStore.get().styles;
const size = name => getStyleSheet().styleMap[name].size;
const zhOf = i => docStore.get().tracks[i].zh.style;

test("adjusting a track copies its template once; the template and other tracks do not move", () => {
  load();
  patchLaneStyle("t1", "zh", { fontsize: 99 });
  patchLaneStyle("t1", "zh", { fontsize: 100, linespacing: 8 });
  assert.equal(zhOf(0), "说话人 1 译文");
  assert.equal(size(zhOf(0)), 100);
  assert.equal(zhOf(1), "cn");
  assert.equal(size("cn"), 70);
  assert.deepEqual(laneTemplate("t1", "zh"), { template: "cn", adjusted: true });
  assert.ok(!templateNames().includes("说话人 1 译文"), "a track's copy is not a template");
  undo();
  assert.equal(zhOf(0), "cn");
  assert.ok(!styles().includes("说话人 1 译文"));
  redo();
  assert.equal(size(zhOf(0)), 100);
});

test("opening and not touching anything leaves the sheet and the export alone", () => {
  load();
  const before = buildAss();
  laneTemplate("t1", "zh"); templateNames(); templateLocked("cn");
  assert.equal(styles(), DEFAULT_STYLE_SHEET);
  assert.equal(buildAss(), before);
});

test("applying a template drops the adjustment, in one undo step", () => {
  load();
  patchLaneStyle("t1", "zh", { fontsize: 99 });
  applyTemplate("t1", "zh", "蓝字白边");
  assert.equal(zhOf(0), "蓝字白边");
  assert.ok(!styles().includes("说话人 1 译文"), "nobody uses the copy any more");
  undo();
  assert.equal(size(zhOf(0)), 99);
  applyTemplate("t1", "zh", "cn");
  assert.deepEqual(laneTemplate("t1", "zh"), { template: "cn", adjusted: false });
});

test("editing a template never changes what is already on screen, adjusted or not", () => {
  load({ segs: [{ t0: 1, t1: 3, ja: "", zh: "你好", style: { zh: "蓝字白边" } }] });
  patchLaneStyle("t1", "zh", { outline: 9 });
  patchTemplate("cn", { fontsize: 50 });
  patchTemplate("cn", { fontsize: 51 });
  assert.equal(size("cn"), 51);
  assert.equal(size(zhOf(0)), 70);
  assert.equal(size(zhOf(1)), 70);
  assert.equal(size(docStore.get().trackMeta.zh.style), 70);
  assert.deepEqual(laneTemplate("t2", "zh"), { template: "cn", adjusted: true });
  applyTemplate("t2", "zh", "cn");
  assert.equal(size(zhOf(1)), 51, "applying it again takes the new look");
  assert.deepEqual(changedDefaults(), ["cn"]);
  restoreDefaults(["cn"]);
  assert.deepEqual(changedDefaults(), []);
  assert.equal(size("cn"), 70, "a built-in goes back to its factory look");
  assert.equal(size(zhOf(1)), 51, "and the tracks stay as they were");

  patchTemplate("蓝字白边", { fontsize: 40 });
  const own = docStore.get().segs[0].style.zh;
  assert.equal(size(own), 90, "a line on the template keeps its look too");
  assert.equal(segTemplate(own), "蓝字白边");
  assert.ok(!templateNames().includes(own));
  setSegStyle(docStore.get().segs[0], "zh", "蓝字白边");
  assert.ok(!styles().includes(own), "nobody uses the copy any more");
});

test("a template edit is one undo step and puts the tracks back on it", () => {
  load();
  const before = buildAss();
  patchTemplate("cn", { fontsize: 50 });
  patchTemplate("cn", { fontsize: 60 });
  undo();
  assert.equal(zhOf(0), "cn");
  assert.equal(styles(), DEFAULT_STYLE_SHEET);
  assert.equal(buildAss(), before);
});

test("an on-screen text track keeps its own 文字识别 N through panel and template edits", () => {
  const sheet = ensureScreenTextStyle(DEFAULT_STYLE_SHEET);
  const ocr = { ...track("ocr1", "文字识别", "文字识别"), source: { kind: "screen-text" } };
  ocr.ja.style = "文字识别";
  load({ tracks: [ocr], styles: sheet });
  setStyleSheet(sheet);
  patchTemplate("文字识别", { fontsize: 33 });
  const { ja, zh } = docStore.get().tracks[0];
  assert.equal(zh.style, "文字识别 2");
  assert.equal(ja.style, zh.style);
  assert.equal(size(zh.style), 54);
  patchLaneStyle("ocr1", "zh", { fontsize: 61 });
  assert.equal(docStore.get().tracks[0].zh.style, "文字识别 2", "edited in place");
  assert.equal(laneTemplate("ocr1", "zh").template, "文字识别");
});

test("the look of one track goes to others, with or without its colours", () => {
  load({ tracks: [track("t1", "说话人 1", "蓝字白边"), track("t2", "说话人 2", "红字白边")] });
  const colour = getStyleSheet().styleMap.红字白边.c1;
  patchLaneStyle("t1", "zh", { fontsize: 120 });
  applyLookTo("t1", "zh", ["t2"], true);
  assert.equal(size(zhOf(1)), 120);
  assert.equal(getStyleSheet().styleMap[zhOf(1)].c1, colour);
  assert.equal(laneTemplate("t2", "zh").template, "红字白边");
  applyLookTo("t1", "zh", ["t2", "default"], false);
  assert.notEqual(getStyleSheet().styleMap[zhOf(1)].c1, colour);
  assert.equal(laneTemplate("t2", "zh").template, "蓝字白边");
  assert.equal(laneTemplate("default", "zh").template, "蓝字白边");
  assert.equal(size("蓝字白边"), 90, "the template itself never moved");
  patchLaneStyle("t2", "zh", { fontsize: 60 });
  assert.equal(size(zhOf(0)), 120, "they stay independent afterwards");
});

test("saving a track's look makes a template the track then uses, number in the name kept", () => {
  load();
  patchLaneStyle("t2", "zh", { fontsize: 88 });
  assert.equal(saveLaneAsTemplate("t2", "zh", "说话人 2"), "说话人 2");
  assert.deepEqual(laneTemplate("t2", "zh"), { template: "说话人 2", adjusted: false });
  assert.ok(templateNames().includes("说话人 2"));
  assert.ok(!styles().includes("说话人 2 译文"));
  undo();
  assert.equal(zhOf(1), "说话人 2 译文");
});

test("renaming a template follows through to tracks, lines and adjusted copies", () => {
  load({
    segs: [{ t0: 1, t1: 3, ja: "", zh: "你好", style: { zh: "蓝字白边" } }],
    tracks: [track("t1", "甲", "蓝字白边"), track("t2", "乙", "蓝字白边")],
  });
  patchLaneStyle("t2", "zh", { fontsize: 60, linespacing: 5 });
  assert.equal(renameTemplate("蓝字白边", "小明"), null);
  assert.equal(zhOf(0), "小明");
  assert.equal(docStore.get().segs[0].style.zh, "小明");
  assert.deepEqual(laneTemplate("t2", "zh"), { template: "小明", adjusted: true });
  assert.match(renameTemplate("小明", "红字白边"), /已经有/);
  assert.match(renameTemplate("小明", "文字识别 3"), /换一个/);
});

test("deleting a template in use keeps the look of its tracks and lines", () => {
  load({
    segs: [{ t0: 1, t1: 3, ja: "", zh: "你好", style: { zh: "蓝字白边" } }],
    tracks: [track("t1", "甲", "蓝字白边")],
  });
  removeTemplate("蓝字白边");
  assert.ok(!templateNames().includes("蓝字白边"));
  assert.equal(size(zhOf(0)), 90);
  assert.equal(size(docStore.get().segs[0].style.zh), 90);
  assert.equal(usedTemplateLabel(laneTemplate("t1", "zh").template), "自定义", "the deleted name is not shown");
  undo();
  assert.equal(usedTemplateLabel(laneTemplate("t1", "zh").template), "蓝字白边");
  assert.equal(zhOf(0), "蓝字白边");
  assert.equal(docStore.get().segs[0].style.zh, "蓝字白边");
});

test("a template a \\r tag names is locked", () => {
  load({ segs: [{ t0: 1, t1: 3, ja: "", zh: "你好",
    ass: { zh: { inline: [{ at: 1, tags: [{ k: "tag", n: "r", v: "蓝字白边" }] }] } } }] });
  assert.ok(templateLocked("蓝字白边"));
  assert.ok(!templateLocked("红字白边"));
});

test("templates go out as ASS and come back the same, without any track's adjustments", () => {
  load();
  const mine = createTemplate("蓝字白边", "我的");
  patchTemplate(mine, { fontsize: 77, linespacing: 12 });
  patchLaneStyle("t1", "zh", { fontsize: 99 });
  const out = exportTemplates();
  assert.deepEqual(parseSheet(out).order, templateNames());
  assert.ok(!out.includes("说话人 1 译文"));
  assert.ok(!templatesText(styles()).includes("说话人 1 译文"), "nor into the default for new videos");

  load();
  const { added } = importTemplates(out);
  assert.deepEqual(added, ["我的"]);
  assert.equal(size("我的"), 77);
  assert.equal(getStyleSheet().styleMap["我的"].lineSpacing, 12);
  assert.ok(!changedDefaults().includes("cn"), "factory defaults in the file do not count as changes");
});

test("importing overwrites same-named templates but never a track's copy, and fits the canvas", () => {
  load();
  applyTemplate("t2", "zh", "蓝字白边");
  patchLaneStyle("t1", "zh", { fontsize: 99 });
  const copy = zhOf(0);
  const incoming = "[Script Info]\nPlayResX: 960\nPlayResY: 540\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\n"
    + `Style: 蓝字白边,A,30\nStyle: ${copy},B,20\n`;
  const { added, updated } = importTemplates(incoming);
  assert.deepEqual(updated, ["蓝字白边"]);
  assert.equal(added.length, 1);
  assert.equal(size("蓝字白边"), 60, "30 on a 540-line canvas is 60 on 1080");
  assert.equal(size(copy), 99);
  assert.equal(size(zhOf(1)), 90, "a track on the overwritten template keeps its look");
  assert.ok(templateNames().includes(added[0]));
});

test("dragging moves the track by default, and only the line in 仅这句 or when it has its own template", () => {
  load();
  selectLane({ trackId: "default", lang: "zh" });
  nudgeSelection(0, -10);
  assert.equal(docStore.get().trackMeta.zh.style, "默认轨 译文");

  load();
  modalStore.set({ sideTab: "style" });
  stageStore.set({ scope: "line" });
  selectLane({ trackId: "default", lang: "zh" });
  nudgeSelection(0, -10);
  assert.equal(styles(), DEFAULT_STYLE_SHEET);
  assert.equal(docStore.get().segs[0].ass.zh.line.position.n, "pos");

  load({ segs: [{ t0: 1, t1: 3, ja: "", zh: "你好", style: { zh: "蓝字白边" } }] });
  selectLane({ trackId: "default", lang: "zh" });
  nudgeSelection(0, -10);
  assert.equal(styles(), DEFAULT_STYLE_SHEET);
  assert.equal(docStore.get().segs[0].ass.zh.line.position.n, "pos");
});

test("resizing in 仅这句 writes the line's own margin", () => {
  load();
  modalStore.set({ sideTab: "style" });
  stageStore.set({ scope: "line" });
  const on = {};
  const stage = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }), setPointerCapture() {},
    addEventListener: (type, fn) => { on[type] = fn; }, removeEventListener() {},
  };
  globalThis.requestAnimationFrame ??= fn => { fn(); return 0; };
  globalThis.cancelAnimationFrame ??= () => {};
  beginDrag({ clientX: 1908, clientY: 1000, pointerId: 1 }, stage, boxForLane({ trackId: "default", lang: "zh" }), "resize", "e");
  on.pointermove({ clientX: 1620, clientY: 1000, altKey: true });
  on.pointerup?.({});
  assert.deepEqual(docStore.get().segs[0].ass.zh.margin, [0, 300, 0]);
  assert.equal(styles(), DEFAULT_STYLE_SHEET);
});

test("default templates come back after being changed or deleted; the user's own stay", () => {
  load({ tracks: [track("t1", "甲", "蓝字白边"), track("t2", "乙")] });
  const mine = createTemplate("cn", "我的");
  patchTemplate("备注", { fontsize: 10 });
  removeTemplate("蓝字白边");
  assert.deepEqual(changedDefaults().sort(), ["备注", "蓝字白边"].sort());
  const look = size(zhOf(0));
  restoreDefaults(changedDefaults());
  assert.deepEqual(changedDefaults(), []);
  assert.equal(size("备注"), 60);
  assert.ok(templateNames().includes("蓝字白边"));
  assert.ok(templateNames().includes(mine));
  assert.equal(size(zhOf(0)), look);
  undo();
  assert.equal(changedDefaults().length, 2);
});

test("on another canvas size the defaults are scaled, not reported as changed", () => {
  load();
  const { text } = resampleStyleText(DEFAULT_STYLE_SHEET, { x: 1920, y: 1080 }, { x: 3840, y: 2160 }, ["origin", "cn"]);
  docStore.set({ styles: text });
  setStyleSheet(text);
  assert.deepEqual(changedDefaults(), []);
  patchTemplate("备注", { fontsize: 10 });
  restoreDefaults(changedDefaults());
  assert.equal(size("备注"), 120);
});
