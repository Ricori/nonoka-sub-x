import assert from "node:assert/strict";
import test from "node:test";

import { getPlayRes, setStyleSheet } from "../src/editor/ass.ts";
import { buildAss } from "../src/editor/lib/assBuild.ts";
import { pushHistory, resetHistory, undo } from "../src/editor/lib/history.ts";
import { setVideoEls } from "../src/editor/lib/media.ts";
import { fitCanvasToVideo } from "../src/editor/lib/playRes.ts";
import { subtitleBoxesAt } from "../src/editor/lib/stageHit.ts";
import { changedDefaults } from "../src/editor/lib/styleEdit.ts";
import { setLoadedDocument } from "../src/editor/session.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { saveStore } from "../src/editor/store/saveStore.ts";
import { DEFAULT_CANVAS, fittedCanvas, onDefaultCanvas } from "../src/subtitles/canvas.ts";
import { DEFAULT_STYLE_SHEET } from "../src/subtitles/constants.ts";
import { documentAss } from "../src/subtitles/document.ts";
import { resampleStyleText } from "../src/subtitles/styleEdit.ts";
import { composeSheet, parseSheet } from "../src/subtitles/styles.ts";

// 竖版视频的字幕要在画面边上折行：画布的宽高比得和画面一致

const LONG = "これはとても長い台詞なので縦長の動画では必ず折り返さないと画面の外にはみ出してしまいますからね。";
const PORTRAIT = { x: 1080, y: 1920 };
const lane = style => ({ hidden: false, style });
const doc = (over = {}) => ({
  rev: 0, title: "t", styles: "",
  subtitles: [{
    t0: 1, t1: 3, ja: LONG, zh: "你好",
    ass: { zh: { line: { position: { k: "tag", n: "pos", v: [960, 540] } } } },
  }],
  tracks: [], track_meta: { name: "默认轨", ja: lane("origin"), zh: lane("cn") }, effects: [], ...over,
});

function open(frame, over = {}) {
  const data = doc(over);
  const media = frame && {
    videoWidth: frame.x, videoHeight: frame.y, currentTime: 0, classList: { toggle() {} }, pause() {},
  };
  setVideoEls(media || null, null);
  resetHistory();
  setLoadedDocument(data);
  saveStore.set({ dirty: false, conflicted: false });
  const styles = data.styles || DEFAULT_STYLE_SHEET;
  setStyleSheet(styles);
  docStore.set({
    segs: structuredClone(data.subtitles), tracks: [], trackMeta: data.track_meta, effects: [], styles, rev: 0,
  });
  fitCanvasToVideo();
  return data;
}

/** 一行在画面上占的宽度：字按高度缩放 */
const widestOnScreen = frame => {
  const box = subtitleBoxesAt(2).find(item => item.lang === "ja");
  return Math.max(...box.block.lines.map(line => line.width * frame.y / getPlayRes().y));
};

test("only a default canvas of another shape than the frame is replaced", () => {
  assert.deepEqual(fittedCanvas(DEFAULT_CANVAS, PORTRAIT), { x: 608, y: 1080 });
  assert.deepEqual(fittedCanvas(DEFAULT_CANVAS, { x: 720, y: 1280 }), { x: 608, y: 1080 }, "预览代理和原片算出同一个画布");
  assert.deepEqual(fittedCanvas(DEFAULT_CANVAS, { x: 1440, y: 1080 }), { x: 1440, y: 1080 });
  for (const frame of [{ x: 3840, y: 2160 }, { x: 854, y: 480 }, { x: 1920, y: 1088 }, { x: 0, y: 0 }]) {
    assert.equal(fittedCanvas(DEFAULT_CANVAS, frame), null);
  }
  assert.equal(fittedCanvas({ x: 1280, y: 720 }, PORTRAIT), null, "用户改过的画布不动");
});

test("a portrait video wraps its lines inside the picture", () => {
  open(null);
  assert.ok(widestOnScreen(PORTRAIT) > PORTRAIT.x, "默认画布上会超出画面");
  open(PORTRAIT);
  assert.ok(widestOnScreen(PORTRAIT) <= PORTRAIT.x);
  assert.equal(parseSheet(docStore.get().styles).fields.origin.fontsize, "70", "字号不变");
  assert.deepEqual(docStore.get().segs[0].ass.zh.line.position.v, [304, 540], "单句位置跟着换算");
  assert.equal(saveStore.get().dirty, false, "打开视频不算改动");
  assert.deepEqual(changedDefaults(), [], "自带模板不算改过");
});

test("a landscape video and a document opened from an ASS file keep their canvas", () => {
  open({ x: 1280, y: 720 });
  assert.equal(docStore.get().styles, DEFAULT_STYLE_SHEET);
  open(PORTRAIT, { ass_import: {} });
  assert.deepEqual(getPlayRes(), DEFAULT_CANVAS);
});

test("undoing an edit made before the video loaded keeps the fitted canvas", () => {
  open(null);
  pushHistory();
  docStore.get().segs[0].zh = "改过";
  setVideoEls({ videoWidth: 1080, videoHeight: 1920, currentTime: 0, classList: { toggle() {} }, pause() {} }, null);
  fitCanvasToVideo();
  undo();
  assert.equal(docStore.get().segs[0].zh, "你好");
  assert.deepEqual(getPlayRes(), { x: 608, y: 1080 });
  assert.deepEqual(docStore.get().segs[0].ass.zh.line.position.v, [304, 540]);
});

test("a plugin gets the ASS the editor would export", () => {
  const data = open(PORTRAIT);
  const before = structuredClone(data);
  assert.equal(documentAss(data, "", undefined, {}, null, PORTRAIT), buildAss());
  assert.deepEqual(data, before, "读来的文档不改动");
});

test("machine defaults saved from a portrait video start the next one on the default canvas", () => {
  const saved = resampleStyleText(DEFAULT_STYLE_SHEET, DEFAULT_CANVAS, PORTRAIT).text;
  const seed = composeSheet(onDefaultCanvas(saved));
  assert.deepEqual(seed.playRes, DEFAULT_CANVAS);
  assert.ok(Math.abs(seed.styleMap["蓝字白边"].size - 90) < 0.01);
  assert.equal(onDefaultCanvas(DEFAULT_STYLE_SHEET), DEFAULT_STYLE_SHEET);
});
