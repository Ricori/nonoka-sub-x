import assert from "node:assert/strict";
import test from "node:test";

import { LAYOUT_KEY } from "../src/editor/constants.ts";
import { getStyleSheet, setStyleSheet } from "../src/editor/ass.ts";
import { buildAss } from "../src/editor/lib/assBuild.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { flushLayout, layoutStore } from "../src/editor/store/layoutStore.ts";
import { playStore } from "../src/editor/store/playStore.ts";
import {
  leaveStyleScope, selectLane, setStyleScope, stageStore,
} from "../src/editor/store/stageStore.ts";
import { modalStore } from "../src/editor/store/uiStore.ts";
import { boxForLane, hitTest, subtitleBoxesAt } from "../src/editor/lib/stageHit.ts";
import { lineOnly, nudgeSelection, onStagePointerDown, shouldSwallowStageClick, styleAngle } from "../src/editor/lib/stageDrag.ts";
import { patchStyle } from "../src/editor/lib/styleEdit.ts";
import { resetHistory, undo } from "../src/editor/lib/history.ts";
import { parseSheet } from "../src/subtitles/styles.ts";
import { parseEventText } from "../src/subtitles/ass/eventText.ts";
import { lineFieldsOf, outputLineOf, patchLines } from "../src/editor/lib/lineEdit.ts";

// 预览里点选和拖动字幕。这里直接驱动真实的 store，走的就是编辑器跑的那条路：
// docStore → outputLines → layoutBlock → 命中盒，以及反过来 patchStyle → 样式表原文。
// 只有 libass 那一步不在（jassub 没装载时 syncSubs 自己短路），别的都是真的。

const SHEET = [
  "[V4+ Styles]",
  "Style: origin,方正准圆_GBK,70,&H00FFF9FD,&HF0000000,&H00EF9320,&H30633306,"
  + "0,0,0,0,100,100,7,0,1,2,2,8,12,12,30,1",
  "Style: cn,方正准圆_GBK,70,&H00FFF9FD,&HF0000000,&H00EF9320,&H30633306,"
  + "0,0,0,0,100,100,7,0,1,2,2,2,12,12,30,1",
].join("\n");

const lane = (style) => ({ hidden: false, style });

function load(over = {}) {
  resetHistory();
  setStyleSheet(SHEET);
  docStore.set({
    segs: [{ t0: 1, t1: 3, ja: "こんにちは", zh: "你好" }],
    tracks: [],
    trackMeta: { name: "默认轨", ja: lane("origin"), zh: lane("cn") },
    effects: [],
    styles: SHEET,
    rev: 0,
    ...over,
  });
  playStore.set({ t: 2 });
  modalStore.set({ sideTab: "subtitle" });
  setStyleScope("track");
  selectLane(null);
}

const field = (name, key) => parseSheet(docStore.get().styles).fields[name][key];
const near = (actual, expected, why) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, (why ?? "") + " 期望 " + expected + "，实际 " + actual);

test("a paused frame reports one box per visible lane, in stacking order", () => {
  load();
  const boxes = subtitleBoxesAt(2);
  assert.deepEqual(boxes.map(b => b.lang), ["zh", "ja"]);
  assert.deepEqual(boxes.map(b => b.styleName), ["cn", "origin"]);
  assert.deepEqual(boxes.map(b => b.text), ["你好", "こんにちは"]);
});

test("each box sits where its own alignment and margins put it", () => {
  load();
  const [zh, ja] = subtitleBoxesAt(2);
  const { x: X, y: Y } = getStyleSheet().playRes;
  // CN 是下对齐（align 2），块底距画面底 = MarginV
  assert.equal(zh.block.top + zh.block.height, Y - 30);
  // JP 是上对齐（align 8），块顶距画面顶 = MarginV
  assert.equal(ja.block.top, 30);
  // 两条都居中
  for (const box of [zh, ja]) near(box.block.left + box.block.width / 2, X / 2, box.lang + " 应当水平居中");
});

test("nothing is reported outside the cue, and gaps fall back to a band", () => {
  load();
  assert.equal(subtitleBoxesAt(5).length, 0);
  const band = boxForLane({ trackId: "default", lang: "zh" }, 5);
  assert.ok(band, "空隙里也要能继续选中这条轨");
  assert.equal(band.seg, null);
  assert.equal(band.text, "");
  // 带宽就是可用带：左右各让出 12px 安全边距
  assert.equal(band.block.left, 12);
  assert.equal(band.block.width, getStyleSheet().playRes.x - 24);
});

test("clicking inside a box hits the text area, leaving empty margins free for play/pause", () => {
  load();
  const boxes = subtitleBoxesAt(2);
  const [zh] = boxes;
  // 容器默认是视频宽减去左右 12px 安全边距
  assert.equal(zh.block.left, 12);
  assert.equal(zh.block.width, getStyleSheet().playRes.x - 24);
  const centre = { x: zh.block.left + zh.block.width / 2, y: zh.block.top + zh.block.height / 2 };
  assert.equal(hitTest(boxes, centre.x, centre.y).lang, "zh");
  // 点在容器左右空白处不命中字幕，留给舞台点击播放/暂停
  assert.equal(hitTest(boxes, 30, centre.y), null, "短句两侧空白不该被全宽容器吞掉");
  assert.equal(hitTest(boxes, 5, 5), null, "画面角落没有字幕");
  // 把 JP 钉到 CN 的位置上。用上对齐 + 大 MarginV 而不是下对齐——同为下对齐会被碰撞
  // 避让推开（见下一条），跨组才会真重叠
  patchStyle("origin", { alignment: 8, marginv: 980 });
  const stacked = subtitleBoxesAt(2);
  const hit = hitTest(stacked, centre.x, centre.y);
  assert.equal(hit.lang, "ja", "重叠时取最上层");
  // Alt 轮换：给上一次命中的下标，就换到下面那条
  assert.equal(hitTest(stacked, centre.x, centre.y, hit.index).lang, "zh");
});

test("narrowing a style's horizontal margins wraps the text, grows box height, and emits \\N in ASS", () => {
  const longText = "明明早就已经决定好了要说的话";
  load({ segs: [{ t0: 1, t1: 3, ja: "こんにちは", zh: longText }] });
  const wide = subtitleBoxesAt(2).find(b => b.lang === "zh");
  assert.equal(wide.block.lines.length, 1);
  assert.equal(wide.block.height, 70);
  assert.ok(buildAss().includes(",," + longText + "\n"), "足够宽时不插入多余换行");

  patchStyle("cn", { marginl: 600, marginr: 600 });   // 宽 = 720，放不下 14 个全角字
  const narrow = subtitleBoxesAt(2).find(b => b.lang === "zh");
  assert.equal(narrow.block.width, 720);
  assert.ok(narrow.block.lines.length >= 2, "收窄后应当自动换行");
  assert.equal(narrow.block.height, narrow.block.lines.length * 70, "框高随折行行数自动调整");
  const expectedWrapped = narrow.block.lines.map(l => l.text).join("\\N");
  assert.ok(buildAss().includes(",," + expectedWrapped + "\n"), "ASS 事件应输出与选中框一致的 \\N 折行");

  // 拉宽回去后立即恢复单行，原始句子文本未被破坏
  patchStyle("cn", { marginl: 12, marginr: 12 });
  assert.equal(docStore.get().segs[0].zh, longText);
  assert.ok(buildAss().includes(",," + longText + "\n"), "拉宽后应恢复单行");
});

test("linespacing expands multi-line box height and emits transparent ASS spacer lines", () => {
  load({ segs: [{ t0: 1, t1: 3, ja: "単行", zh: "第一行\n第二行" }] });
  patchStyle("cn", { linespacing: 22 });
  const zh = subtitleBoxesAt(2).find(b => b.lang === "zh");
  assert.equal(zh.block.height, 2 * 70 + 22);
  const ass = buildAss();
  assert.ok(
    ass.includes(",,第一行\\N{\\fs22\\fscy100\\bord0\\shad0\\alpha&HFF&}\\h\\N{\\r}第二行\n"),
    "多行字幕应插入全透明占位行撑开行距",
  );
  // 单行字幕（即使设了行间距）也不插入占位行
  patchStyle("origin", { linespacing: 22 });
  assert.ok(buildAss().includes(",,単行\n"), "单行字幕不该插入占位行");
});

test("two bottom-aligned lanes are stacked, not drawn on top of each other", () => {
  load();
  patchStyle("origin", { alignment: 2, marginv: 30 });
  const boxes = subtitleBoxesAt(2);
  const zh = boxes.find(b => b.lang === "zh");
  const ja = boxes.find(b => b.lang === "ja");
  assert.equal(zh.shifted, 0, "先画的那条停在自己的边距上");
  assert.ok(ja.shifted < 0, "后画的被顶上去了");
  assert.equal(ja.block.top + ja.block.height, zh.block.top, "顶到贴着前一条的上沿");
});

test("non-overlapping text keeps its margins even on the same side", () => {
  load();
  patchStyle("origin", { alignment: 3, marginv: 30 });
  patchStyle("cn", { alignment: 1 });
  assert.equal(subtitleBoxesAt()[1].shifted, 0);
  patchStyle("cn", { alignment: 3, marginv: 250 });
  assert.equal(subtitleBoxesAt()[1].shifted, 0);
});

test("direct text wins over nearby padding and rotated style text is selectable", () => {
  load();
  const [zh, ja] = subtitleBoxesAt();
  const r = zh.block.content;
  ja.block.content = { ...r, top: r.top + r.height + 8 };
  const scale = { sx: .25, sy: .25 };
  const x = r.left + r.width / 2, y = r.top + r.height;
  assert.equal(hitTest([zh, ja], x, y - 1, undefined, scale), zh);
  assert.equal(hitTest([zh, ja], x, y + 2, undefined, scale), zh);
  assert.equal(hitTest([zh, ja], x, y + 6, undefined, scale), ja);
  patchStyle("cn", { angle: 90 });
  assert.equal(hitTest(subtitleBoxesAt(), x - 35, y + 40)?.lang, "zh");
});

test("a small subtitle edge drag writes only that line and consumes playback clicks", t => {
  load({ segs: [{ t0: 1, t1: 3, ja: "", zh: "课长在偷拍" }] });
  patchStyle("cn", { alignment: 8, fontsize: 49 });
  setStyleScope("line");
  const stage = new EventTarget();
  const { x, y } = getStyleSheet().playRes;
  stage.getBoundingClientRect = () => ({ left: 10, top: 20, width: x / 4, height: y / 4 });
  stage.setPointerCapture = () => {};
  const [box] = subtitleBoxesAt();
  const down = { button: 0, clientX: 10 + x / 8, clientY: 20 + box.block.top / 4 - 5, preventDefault() {} };
  const old = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  t.after(() => { [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = old; });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  assert.equal(onStagePointerDown(down, stage), true);
  assert.equal(stageStore.get().sel.lang, "zh");
  stage.dispatchEvent(Object.assign(new Event("pointermove"), { ...down, clientY: down.clientY + 10, altKey: true }));
  stage.dispatchEvent(new Event("pointerup"));
  assert.equal(shouldSwallowStageClick(down), true);
  assert.deepEqual(docStore.get().segs[0].ass.zh.line.position.v, [x / 2, box.block.top + 40]);
  assert.equal(field("cn", "marginv"), "30");
  const blank = { ...down, clientY: 150 };
  assert.equal(onStagePointerDown(blank, stage), false);
  assert.equal(shouldSwallowStageClick({ ...blank, clientY: 160 }), true);
  assert.equal(onStagePointerDown(blank, stage), false);
  assert.equal(shouldSwallowStageClick(blank), false);
});

test("nudging moves this track's own copy of the style, keeping the box width, and leaves the template alone", () => {
  load();
  patchStyle("cn", { marginl: 100, marginr: 100 });
  selectLane({ trackId: "default", lang: "zh" });
  nudgeSelection(12, -20);
  // 水平平移保持容器宽度不变（ml + mr = 200），垂直加到 MarginV 上
  const own = docStore.get().trackMeta.zh.style;
  assert.equal(field(own, "marginl"), "112");
  assert.equal(field(own, "marginr"), "88");
  assert.equal(field(own, "marginv"), "50");
  assert.equal(field(own, "secondarycolour"), "&HF0000000");
  // 模板和别的样式一个字节都不该动
  assert.equal(field("cn", "marginl"), "100");
  assert.equal(field("origin", "marginv"), "30");
});

test("a nudge really moves the box, and Ctrl+Z puts it back", () => {
  load();
  const before = subtitleBoxesAt(2).find(b => b.lang === "zh").block;
  selectLane({ trackId: "default", lang: "zh" });
  nudgeSelection(0, -40);
  const after = subtitleBoxesAt(2).find(b => b.lang === "zh").block;
  assert.equal(after.top, before.top - 40);

  undo();
  assert.equal(field("cn", "marginv"), "30");
  assert.equal(subtitleBoxesAt(2).find(b => b.lang === "zh").block.top, before.top);
  // 撤销也要把渲染用的那份单例换回去，否则重画用的还是新样式
  assert.equal(getStyleSheet().styleMap["cn"].mv, 30);
});

test("a vertically centred style refuses the vertical half of a nudge", () => {
  load();
  patchStyle("cn", { alignment: 5, marginl: 100, marginr: 100 });
  selectLane({ trackId: "default", lang: "zh" });
  const before = subtitleBoxesAt(2).find(b => b.lang === "zh").block.top;
  nudgeSelection(0, 30);
  assert.equal(subtitleBoxesAt(2).find(b => b.lang === "zh").block.top, before);
  assert.equal(stageStore.get().hint, "middle-v", "得说一声为什么没动");
  // 水平方向照常，同时保持容器宽度不变
  nudgeSelection(25, 0);
  const own = docStore.get().trackMeta.zh.style;
  assert.equal(field(own, "marginl"), "125");
  assert.equal(field(own, "marginr"), "75");
});

test("Angle is read from the raw fields, not from the lossy AssStyle", () => {
  load();
  assert.equal(styleAngle("cn"), 0);
  patchStyle("cn", { angle: 15 });
  assert.equal(styleAngle("cn"), 15);
  // AssStyle 不建模 Angle，改它不能顺手把别的字段冲掉
  assert.equal(field("cn", "secondarycolour"), "&HF0000000");
  assert.equal(field("cn", "spacing"), "7");
});

test("a hidden lane has no box at all", () => {
  load({ trackMeta: { name: "默认轨", ja: { hidden: true, style: "origin" }, zh: lane("cn") } });
  assert.deepEqual(subtitleBoxesAt(2).map(b => b.lang), ["zh"]);
  assert.equal(boxForLane({ trackId: "default", lang: "ja" }, 2), null);
});

const tagged = raw => {
  const ev = parseEventText(raw);
  return { line: ev.line, inline: ev.inline };
};

test("a line placed by its own tags gets its box there, turned about its origin, and is not dragged", () => {
  load({ segs: [{ t0: 1, t1: 3, ja: "", zh: "你好", ass: { zh: tagged("{\\an7\\pos(100,200)\\frz90}你好") } }] });
  const [box] = subtitleBoxesAt(2);
  assert.equal(box.positioned, true);
  assert.equal(box.tagPlaced, true);
  assert.equal(box.align, 7);
  near(box.block.content.left, 100);
  near(box.block.top, 200);
  assert.deepEqual(box.rotation, { deg: 90, x: 100, y: 200 });
  // Turned 90° counter-clockwise about (100,200): the text now runs upwards from there
  assert.equal(hitTest([box], 110, 190), box);
  assert.equal(hitTest([box], 130, 230), null);
  selectLane({ trackId: "default", lang: "zh" });
  const before = docStore.get().styles;
  nudgeSelection(10, 0);
  assert.equal(docStore.get().styles, before, "the style is not touched");
  assert.deepEqual(docStore.get().segs[0].ass.zh.line.position.v, [110, 200], "its \\pos moves");
  undo();
  assert.deepEqual(docStore.get().segs[0].ass.zh.line.position.v, [100, 200]);
});

test("nudging a line placed by \\an alone pins it with a \\pos where it was", () => {
  load({ segs: [{ t0: 1, t1: 3, ja: "", zh: "你好", ass: { zh: tagged("{\\an8}你好") } }] });
  const [box] = subtitleBoxesAt(2);
  assert.equal(box.tagPlaced, true);
  const x = box.block.left + box.block.width / 2, y = box.block.top;
  selectLane({ trackId: "default", lang: "zh" });
  nudgeSelection(0, 5);
  const position = docStore.get().segs[0].ass.zh.line.position;
  assert.equal(position.n, "pos");
  assert.deepEqual(position.v, [Math.round(x), Math.round(y + 5)]);
  const [moved] = subtitleBoxesAt(2);
  near(moved.block.content.left + moved.block.content.width / 2, Math.round(x), "same centre");
});

test("\"this line only\" writes tags, and the style stays as it was", () => {
  load();
  const seg = docStore.get().segs[0];
  const line = outputLineOf("default", "zh");
  patchLines([seg], "zh", line, { fontsize: 90, primarycolour: "&H000000FF" });
  assert.equal(field("cn", "fontsize"), "70");
  assert.deepEqual(lineFieldsOf(seg, "zh", line), { fontsize: "90", primarycolour: "&H000000FF" });
  assert.match(buildAss(), /,\{\\fs90\\1c&H0000FF&\}你好$/m);
  near(subtitleBoxesAt(2)[0].block.lineHeight, 90, "the box grows with it");
  patchLines([seg], "zh", line, { fontsize: null, primarycolour: null });
  assert.equal(seg.ass, undefined, "nothing left: the binding goes");
});

test("a \\move box is where the move is at the playhead, and is not pushed by collisions", () => {
  load({
    segs: [
      { t0: 1, t1: 3, ja: "", zh: "你好", ass: { zh: tagged("{\\an7\\move(0,500,200,500)}你好") } },
    ],
    tracks: [{ id: "t2", name: "二", ja: lane("origin"), zh: lane("cn"), segs: [{ t0: 1, t1: 3, ja: "", zh: "底下" }] }],
  });
  const boxes = subtitleBoxesAt(2);
  const moving = boxes.find(b => b.text === "你好");
  near(moving.block.content.left, 100, "halfway at t=2");
  assert.equal(moving.shifted, 0);
  assert.equal(boxes.find(b => b.text === "底下").shifted, 0);
});

test("a visible lane bound to nothing falls back to origin/cn", () => {
  load({ trackMeta: { name: "默认轨", ja: { hidden: false, style: null }, zh: lane("cn") } });
  assert.deepEqual(subtitleBoxesAt(2).map(b => b.lang), ["zh", "ja"]);
  assert.equal(boxForLane({ trackId: "default", lang: "ja" }, 2).styleName, "origin");
});

test("styleScope remembers track/line choice in layoutStore and applies to stage edits", () => {
  load();
  const [zh] = subtitleBoxesAt(2);
  assert.equal(layoutStore.get().styleScope, "track");
  assert.equal(stageStore.get().scope, "track");
  assert.equal(lineOnly(zh), false);

  setStyleScope("line");
  flushLayout();
  assert.equal(layoutStore.get().styleScope, "line");
  assert.equal(stageStore.get().scope, "line");
  assert.equal(JSON.parse(localStorage.getItem(LAYOUT_KEY)).styleScope, "line");

  // Leaving the style tab keeps "line" remembered and stage edits stay scoped to this line only
  leaveStyleScope();
  modalStore.set({ sideTab: "subtitle" });
  assert.equal(stageStore.get().scope, "line");
  assert.equal(lineOnly(zh), true);
  selectLane({ trackId: "default", lang: "zh" });
  const stylesBefore = docStore.get().styles;
  nudgeSelection(10, -20);
  assert.equal(docStore.get().styles, stylesBefore, "track style must stay untouched when scope is line");
  assert.equal(docStore.get().segs[0].ass?.zh?.line?.position?.n, "pos");

  // Multi-select "sel" is temporary and does not overwrite the remembered track/line choice
  setStyleScope("sel");
  assert.equal(stageStore.get().scope, "sel");
  assert.equal(layoutStore.get().styleScope, "line");
  leaveStyleScope();
  assert.equal(stageStore.get().scope, "line");

  // Clean up persisted scope for subsequent tests
  setStyleScope("track");
  flushLayout();
});
