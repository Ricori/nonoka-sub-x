import assert from "node:assert/strict";
import test from "node:test";

import { addSubtitles, assTracks, rowTracks } from "../src/subtitles/addTracks.ts";
import { parseAssFile } from "../src/subtitles/ass/file.ts";
import { importAss } from "../src/subtitles/ass/import.ts";
import { openedAss, planAssOpen } from "../src/subtitles/ass/opened.ts";
import { DEFAULT_STYLE_SHEET } from "../src/subtitles/constants.ts";
import { documentAss } from "../src/subtitles/document.ts";
import { parseSheet } from "../src/subtitles/styles.ts";

const FORMAT = "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding";
const style = (name, size, colour = "&H00FFFFFF") =>
  `Style: ${name},Arial,${size},${colour},&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,1,2,10,10,10,1`;
const ass = ({ x = 1920, y = 1080, styles, events }) => [
  "[Script Info]", `PlayResX: ${x}`, `PlayResY: ${y}`, "ScaledBorderAndShadow: yes", "",
  "[V4+ Styles]", FORMAT, ...styles, "",
  "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text", ...events, "",
].join("\n");
const line = (t0, t1, name, text, effect = "") => `Dialogue: 0,0:00:0${t0}.00,0:00:0${t1}.00,${name},,0,0,0,${effect},${text}`;

const opened = text => {
  const plan = planAssOpen("base.ass", { text, encoding: "utf-8", bom: false });
  const { text: _text, ...ref } = plan.ass;
  return {
    schema: 1, video_id: "v", title: "片子", source: "", fp: null, rev: 4, effects: [],
    projection: { schema: 1, mode: "final" }, ...plan.document, ass_import: { ...ref, sha: "0".repeat(16) },
  };
};
const added = text => assTracks(importAss(parseAssFile(text)));

const BASE = ass({ styles: [style("Default", 60)], events: [line(1, 2, "Default", "原来的一句")] });

test("the document's own subtitles, tracks and styles are untouched", () => {
  const base = opened(BASE);
  const before = structuredClone(base);
  const out = addSubtitles(base, base.styles, added(ass({ styles: [style("Sign", 40)], events: [line(1, 2, "Sign", "新的")] })), "D:/x/osaka_zh.ass");
  assert.deepEqual(base, before, "the input is not changed");
  assert.deepEqual(out.subtitles, base.subtitles);
  assert.deepEqual(out.track_meta, base.track_meta);
  assert.deepEqual(out.ass_import, base.ass_import);
  assert.equal(out.rev, 4);
  assert.equal(out.tracks.length, 1);
  assert.match(out.tracks[0].id, /^t/, "ids like the editor's: a later run keeps these tracks");
  assert.ok(parseSheet(out.styles).fields.Sign);
});

test("a style of the same name but another look comes in under a new name, \\r included", () => {
  const base = opened(BASE);
  const file = ass({
    styles: [style("Default", 90, "&H000000FF"), style("Alt", 50)],
    events: [line(3, 4, "Default", "甲{\\rAlt}乙{\\rDefault}丙")],
  });
  const out = addSubtitles(base, base.styles, added(file), "b.ass");
  const [track] = out.tracks;
  assert.equal(track.zh.style, "Default 2");
  const sheet = parseSheet(out.styles);
  assert.equal(sheet.fields.Default.fontsize, "60");
  assert.equal(sheet.fields["Default 2"].fontsize, "90");
  const text = documentAss(out, "", undefined, {}, openedAss(BASE, out.ass_import));
  assert.match(text, /甲\{\\rAlt\}乙\{\\rDefault 2\}丙/);
});

test("the same style is shared", () => {
  const base = opened(BASE);
  const out = addSubtitles(base, base.styles, added(BASE), "b.ass");
  assert.equal(out.tracks[0].zh.style, "Default");
  assert.equal(out.styles, base.styles);
});

test("a file on another canvas is scaled to the document's", () => {
  const base = opened(BASE);
  const file = ass({ x: 1280, y: 720, styles: [style("Sign", 40)], events: [line(3, 4, "Sign", "{\\pos(100,200)}牌子")] });
  const out = addSubtitles(base, base.styles, added(file), "b.ass");
  assert.equal(parseSheet(out.styles).fields.Sign.fontsize, "60");
  assert.deepEqual(parseSheet(out.styles).playRes, { x: 1920, y: 1080 });
  assert.match(documentAss(out, "", undefined, {}, openedAss(BASE, out.ass_import)), /\\pos\(150,300\)\}牌子/);
});

test("on export the opened file's lines stay byte for byte and the added ones are new lines", () => {
  const base = opened(BASE);
  // The same event ids (e0) as the opened file: they must not be taken for its lines
  const out = addSubtitles(base, base.styles, added(ass({ styles: [style("Default", 60)], events: [line(5, 6, "Default", "加进来的")] })), "b.ass");
  const text = documentAss(out, "", undefined, {}, openedAss(BASE, out.ass_import));
  assert.ok(text.includes(line(1, 2, "Default", "原来的一句")));
  assert.equal(text.match(/^Dialogue:/gm).length, 2);
  assert.match(text, /0:00:05\.00,0:00:06\.00,Default,.*加进来的/);
  assert.equal(text.match(/^Style: Default,/gm).length, 1);
});

test("a document not opened from a file exports the added lines too", () => {
  const { ass_import: _ref, ...base } = opened(BASE);
  const plain = { ...base, subtitles: [{ t0: 1, t1: 2, ja: "", zh: "原来的一句" }] };
  const out = addSubtitles(plain, plain.styles, added(ass({ styles: [style("Sign", 40)], events: [line(5, 6, "Sign", "{\\i1}加{\\i0}进来的")] })), "b.ass");
  const text = documentAss(out);
  assert.match(text, /原来的一句/);
  assert.match(text, /Sign,.*\{\\i1\}加\{\\i0\}进来的/);
});

test("SRT lines go to one track, overlapping ones to a second", () => {
  const base = opened(BASE);
  const rows = [{ t0: 1, t1: 3, ja: "", zh: "甲" }, { t0: 2, t1: 4, ja: "", zh: "乙" }, { t0: 3, t1: 5, ja: "", zh: "丙" }];
  const out = addSubtitles(base, base.styles, rowTracks(rows), "访谈.srt");
  assert.deepEqual(out.tracks.map(t => [t.name, t.segs.map(s => s.zh).join("")]), [["访谈", "甲丙"], ["访谈 · 2", "乙"]]);
  assert.deepEqual([out.tracks[0].ja.hidden, out.tracks[0].zh.hidden, out.tracks[0].zh.style], [true, false, "cn"]);
  const twice = addSubtitles(out, out.styles, rowTracks(rows), "访谈.srt");
  assert.deepEqual(twice.tracks.map(t => t.name), ["访谈", "访谈 · 2", "访谈 (2)", "访谈 · 2 (2)"]);
  assert.equal(new Set(twice.tracks.map(t => t.id)).size, 4);
});

test("an NNK export added to a document with the same speakers keeps its own tracks when exported again", () => {
  const lane = name => ({ hidden: false, style: name });
  const segs = (at, who) => [0, 1, 2].map(i => ({ t0: at + i * 6, t1: at + i * 6 + 2, ja: `${who}のセリフ${i}`, zh: `${who}的台词${i}` }));
  const nnk = (one, two, at) => ({
    ...opened(BASE), ass_import: undefined, styles: DEFAULT_STYLE_SHEET, subtitles: segs(at, one),
    track_meta: { name: "说话人 1", ja: lane("origin"), zh: lane("cn") },
    tracks: [{ id: "t1", name: "说话人 2", ja: lane("origin"), zh: lane("cn"), segs: segs(at + 2.5, two) }],
  });
  const lines = text => {
    const doc = importAss(parseAssFile(text));
    return Object.fromEntries([[doc.trackMeta.name, doc.segs], ...doc.tracks.map(t => [t.name, t.segs])]
      .map(([name, list]) => [name, list.map(seg => seg.zh[0]).join("")]));
  };
  const want = { "说话人 1": "甲甲甲", "说话人 2": "乙乙乙", "说话人 1 (2)": "丙丙丙", "说话人 2 (2)": "丁丁丁" };
  const file = added(documentAss(nnk("丙", "丁", 1)));

  const plain = nnk("甲", "乙", 0);
  assert.deepEqual(lines(documentAss(addSubtitles(plain, plain.styles, file, "b.ass"))), want);

  const text = documentAss(plain);
  const reopened = opened(text);
  const out = addSubtitles(reopened, reopened.styles, file, "b.ass");
  assert.deepEqual(lines(documentAss(out, "", undefined, {}, openedAss(text, out.ass_import))), want);
});
