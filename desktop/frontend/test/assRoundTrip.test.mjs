import assert from "node:assert/strict";
import test from "node:test";

import { parseAssFile } from "../src/subtitles/ass/file.ts";
import { importAss } from "../src/subtitles/ass/import.ts";
import { retimeAssFile } from "../src/subtitles/ass/opened.ts";
import { writeImportedAss } from "../src/subtitles/ass/write.ts";
import { parseAxisFile } from "../src/subtitles/assAxis.ts";
import { buildAssFrom, piecesAss } from "../src/subtitles/build.ts";
import { composeSheet } from "../src/subtitles/styles.ts";
import { DEFAULT_STYLE_SHEET } from "../src/subtitles/constants.ts";

const sheet = composeSheet(DEFAULT_STYLE_SHEET);
const lane = (style, hidden = false) => ({ hidden, style });
// The third line has no kana: only the style or the order says it is the source
const talk = (at, who) => [0, 1, 2, 3].map(i => ({
  t0: at + i * 6, t1: at + i * 6 + 2, ja: i === 2 ? "元気？" : `${who}のセリフ${i}`, zh: `${who}的台词${i}`,
}));
const source = (tracks) => ({
  segs: talk(0, "甲"),
  trackMeta: { name: tracks[0].name, ja: lane(tracks[0].ja), zh: lane(tracks[0].zh) },
  tracks: tracks.slice(1).map((t, i) => ({
    id: t.id ?? `t${i + 1}`, name: t.name, ja: lane(t.ja), zh: lane(t.zh), segs: talk(2.5 + i * 1.5, "乙丙丁"[i]),
  })),
  effects: [],
});
const builtin = (name, id) => ({ name, id, ja: "origin", zh: "cn" });
const plain = segs => segs.map(({ t0, t1, ja, zh }) => ({ t0, t1, ja, zh }));
const shape = doc => [{ name: doc.trackMeta.name, segs: plain(doc.segs) },
  ...doc.tracks.map(t => ({ name: t.name, segs: plain(t.segs) }))];
const open = text => importAss(parseAssFile(text));
const unmarked = text => text.split("\n").filter(line => !line.startsWith("NonokaTracks:")).join("\n");
const asSource = doc => ({ segs: doc.segs, tracks: doc.tracks, trackMeta: doc.trackMeta, effects: [] });
const save = (text, doc, src = asSource(doc), options = {}) =>
  writeImportedAss(parseAssFile(text), { passthrough: doc.passthrough }, src, doc.styles, composeSheet(doc.styles), options);

const SPEAKERS = source([builtin("说话人 1"), builtin("说话人 2"), builtin("说话人 3")]);
const COLOURED = source([builtin("说话人 1"), builtin("说话人 2", "diar1"), builtin("说话人 3", "diar2")]);
const ONE_STYLE = source(["阿明", "小红", "小刚"].map(name => ({ name, ja: "红字白边", zh: "红字白边" })));

test("an exported file opens with the tracks it was exported from", () => {
  for (const doc of [SPEAKERS, COLOURED, ONE_STYLE]) {
    assert.deepEqual(shape(open(buildAssFrom(doc, sheet))), shape(doc));
  }
});

test("files exported before the track list open the same way", () => {
  for (const doc of [SPEAKERS, COLOURED, ONE_STYLE]) {
    const text = unmarked(buildAssFrom(doc, sheet));
    assert.ok(!text.includes("NonokaTracks"));
    const byName = tracks => [...tracks].sort((a, b) => a.name.localeCompare(b.name));
    assert.deepEqual(byName(shape(open(text))), byName(shape(doc)));
  }
});

test("tracks with the same name, a comma in it, or a typesetting word stay apart", () => {
  const doc = source([builtin("新轨"), builtin("新轨"), builtin("Op, 旁白")]);
  const text = buildAssFrom(doc, sheet);
  assert.ok(text.includes(",cn,新轨 (2),"));
  assert.deepEqual(shape(open(text)), shape(doc));
});

test("a dragged line stays on its track", () => {
  const text = buildAssFrom(SPEAKERS, sheet).replace(",,乙的台词1", ",,{\\pos(300,200)}乙的台词1");
  assert.deepEqual(shape(open(text)), shape(SPEAKERS));
});

test("halves of a line trimmed to different ends are paired again", () => {
  const doc = source([builtin("A"), builtin("B")]);
  doc.segs = [{ t0: 0, t1: 2.05, ja: "そうだね", zh: "是啊" }, { t0: 2, t1: 4, ja: "うん", zh: "" }];
  const back = open(buildAssFrom(doc, sheet));
  assert.deepEqual(plain(back.segs), [{ t0: 0, t1: 2, ja: "そうだね", zh: "是啊" }, { t0: 2, t1: 4, ja: "うん", zh: "" }]);
  assert.equal(back.tracks.length, 1);
});

test("the track list survives a cut export and is left out of what libass draws", () => {
  const pieces = [{ t0: 0, t1: 9 }];
  const full = buildAssFrom(ONE_STYLE, sheet);
  for (const text of [piecesAss(full, pieces), retimeAssFile(full, pieces)]) {
    assert.deepEqual(shape(open(text)).map(t => t.name), ["阿明", "小红", "小刚"]);
  }
  assert.ok(!buildAssFrom(ONE_STYLE, sheet, { render: true }).includes("NonokaTracks"));
});

test("saving a reopened file: unchanged is verbatim, renamed and moved lines follow their track", () => {
  for (const doc of [SPEAKERS, COLOURED, ONE_STYLE]) {
    const text = buildAssFrom(doc, sheet);
    assert.equal(save(text, open(text)), text);
  }
  const text = buildAssFrom(ONE_STYLE, sheet);
  const doc = open(text);
  doc.tracks[0].name = "小红（改）";
  // Retimed too: where it was, it overlaps the lines of its new track
  const [moved] = doc.tracks[0].segs.splice(3, 1);
  doc.tracks[1].segs.push({ ...moved, t0: 30, t1: 32 });
  doc.tracks.push({ id: "new", name: "旁白", ja: lane("红字白边"), zh: lane("红字白边"),
    segs: [{ t0: 40, t1: 42, ja: "むかしむかし", zh: "很久以前" }, { t0: 43, t1: 45, ja: "終", zh: "完" }] });
  assert.deepEqual(shape(open(save(text, doc))), shape(doc).map(t => ({ ...t, segs: t.segs.sort((a, b) => a.t0 - b.t0) })));
});

test("other people's files are still split by Style, whatever is in Name", () => {
  const rows = [0, 1, 2, 3].map(i => `Dialogue: 0,0:00:0${i}.00,0:00:0${i}.90,${i % 2 ? "haru" : "优花"},第${i}句原文,0,0,0,,台词${i}`);
  const text = `[Script Info]\n\n[V4+ Styles]\n[Events]\n${rows.join("\n")}\n`;
  assert.deepEqual(shape(open(text)).map(t => t.name).sort(), ["haru", "优花"]);
  assert.deepEqual(parseAxisFile(text, "x.ass").speakers.sort(), ["haru", "优花"]);
  const doc = open(text);
  assert.equal(save(text, doc), text);
});

test("the import dialog counts the tracks as speakers, also for a source-only export", () => {
  for (const doc of [SPEAKERS, COLOURED, ONE_STYLE]) {
    const text = buildAssFrom(doc, sheet);
    const names = shape(doc).map(t => t.name);
    for (const one of [text, unmarked(text)]) assert.deepEqual(parseAxisFile(one, "x.ass").speakers, names);
  }
  const jaOnly = { ...SPEAKERS, trackMeta: { ...SPEAKERS.trackMeta, zh: lane("cn", true) },
    tracks: SPEAKERS.tracks.map(t => ({ ...t, zh: lane("cn", true) })) };
  const parsed = parseAxisFile(buildAssFrom(jaOnly, sheet), "x.ass");
  assert.equal(parsed.kind, "ja");
  assert.deepEqual(new Set(parsed.rows.map(row => row.spk)), new Set(["说话人 1", "说话人 2", "说话人 3"]));
});
