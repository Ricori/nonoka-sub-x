import assert from "node:assert/strict";
import test from "node:test";

import { parseEventText, serializeEventText } from "../src/subtitles/ass/eventText.ts";
import { parseAssFile } from "../src/subtitles/ass/file.ts";
import { importAss } from "../src/subtitles/ass/import.ts";
import { kFromOps, kTagOf, laneK, withKOps } from "../src/subtitles/ass/karaokeTags.ts";
import { writeImportedAss } from "../src/subtitles/ass/write.ts";
import { buildAssFrom, outputLinesOf } from "../src/subtitles/build.ts";
import { defaultEffectParams } from "../src/subtitles/effects.ts";
import { fxLineOf } from "../src/subtitles/fxLine.ts";
import { composeSheet } from "../src/subtitles/styles.ts";

// P5: the K axis read from and written as `\k` tags, and per-glyph effects on lines that
// carry their own tags.

const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-6, `${why ?? ""} 期望 ${b}，实际 ${a}`);

test("the K axis comes from the \\k tags, gaps and words before the first tag included", () => {
  const ev = parseEventText("あ{\\k20}い{\\k30}う{\\k10\\k15}え");
  const units = kFromOps(ev.plain, ev.inline, 1);
  assert.deepEqual(units.map(u => u.text), ["あ", "い", "う", "", "え"]);
  assert.deepEqual(units.map(u => [Math.round(u.t0 * 100), Math.round(u.t1 * 100)]),
    [[100, 100], [100, 120], [120, 150], [150, 160], [160, 175]]);
  assert.equal(kTagOf(ev.inline), "k");
  assert.equal(kFromOps("あい", [], 0), null, "no tags, no K axis from them");
  const kt = parseEventText("{\\kf10}あ{\\kt50\\kf20}い");
  assert.deepEqual(kFromOps(kt.plain, kt.inline, 0).map(u => [u.t0, u.t1]), [[0, 0.1], [0.5, 0.7]]);
});

test("writing a K axis as tags puts them where the words start, gaps as empty syllables", () => {
  const ev = parseEventText("{\\b1}あい う");
  const units = [
    { t0: 1.1, t1: 1.3, text: "あ" },
    { t0: 1.3, t1: 1.5, text: "い " },
    { t0: 1.6, t1: 2, text: "う" },
  ];
  const ops = withKOps(ev.plain, ev.inline, units, 1, 2, "kf");
  assert.equal(serializeEventText({ plain: ev.plain, line: ev.line, inline: ops }),
    "{\\kf10\\kf20\\b1}あ{\\kf20}い {\\kf10\\kf40}う");
  const back = kFromOps(ev.plain, ops, 1).filter(u => u.text);
  assert.deepEqual(back.map(u => [u.text, Math.round(u.t0 * 100), Math.round(u.t1 * 100)]),
    [["あ", 110, 130], ["い ", 130, 150], ["う", 160, 200]]);
  // Units cut for other words: spread evenly instead
  const spread = withKOps("あい", [], [{ t0: 0, t1: 1, text: "あいう" }], 0, 1, "k");
  assert.equal(serializeEventText({ plain: "あい", line: {}, inline: spread }), "{\\k50}あ{\\k50}い");
});

test("a lane's K axis: its tags first, the stored one for the source lane only", () => {
  const seg = { t0: 0, t1: 1, ja: "あい", zh: "你好", k: [{ t0: 0, t1: 1, text: "あい" }] };
  assert.deepEqual(laneK(seg, "ja"), seg.k);
  assert.equal(laneK(seg, "zh"), undefined);
  seg.ass = { zh: { inline: parseEventText("{\\k40}你{\\k60}好").inline } };
  assert.deepEqual(laneK(seg, "zh").map(u => u.text), ["你", "好"]);
});

const SHEET = [
  "[Script Info]", "PlayResX: 1920", "PlayResY: 1080", "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: origin,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,30,1",
  "Style: cn,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,30,1",
].join("\n");
const sheet = composeSheet(SHEET);
const lane = style => ({ hidden: false, style });
const fxBinding = (templateId, params = {}) => ({
  id: "fx", templateId, enabled: true, target: { scope: "all" },
  params: { ...defaultEffectParams(templateId), particleCount: 0, ...params },
});
const sourceOf = (seg, effects) => ({
  segs: [seg], tracks: [], trackMeta: { name: "默认轨", ja: lane("origin"), zh: lane("cn") }, effects,
});
const tagged = raw => {
  const ev = parseEventText(raw);
  return { line: ev.line, inline: ev.inline };
};
const dialogues = ass => ass.split("\n").filter(l => l.startsWith("Dialogue:"));

test("a per-glyph effect on a tagged line: each glyph wears its look, the line's tags re-timed", () => {
  const seg = {
    t0: 1, t1: 3, ja: "", zh: "你好",
    ass: { zh: { layer: 3, actor: "A", ...tagged("{\\move(100,500,300,500)\\fad(200,300)}你{\\c&H0000FF&\\fscx150}好") } },
  };
  const events = dialogues(buildAssFrom(sourceOf(seg, [fxBinding("character-particle")]), sheet));
  assert.equal(events.length, 2, "one event per glyph");
  const [first, second] = events;
  assert.match(first, /^Dialogue: 5,/, "drawn above the line's own layer");
  assert.match(first, /,A,/, "the line's Name");
  // \fad(200,300) over a 2 s line, for an event that starts with the line: same moments
  assert.match(first, /\{\\fade\(255,0,255,0,200,1700,2000\)\}/);
  assert.match(second, /\\c&H0000FF&\\fscx150\\an5\\move\(/, "the glyph's own look, then the effect's");
  const move = /\\move\((\d+),(\d+),(\d+),(\d+),(-?\d+),(-?\d+)\)/.exec(second).slice(1).map(Number);
  assert.equal(move[2] - move[0], 200, "moved as far as the line");
  assert.equal(move[3] - move[1], 0);
  assert.match(second, /\\t\(0,\d+,\\fscx150\\fscy100\\blur0\\alpha&H00&\)/, "grows back to its own scale");
});

test("the karaoke effect follows the line's \\k tags", () => {
  const seg = { t0: 1, t1: 3, ja: "あい", zh: "", ass: { ja: tagged("{\\k50}あ{\\k100}い") } };
  const source = sourceOf(seg, [fxBinding("karaoke-particle")]);
  const line = outputLinesOf(source, sheet).find(l => l.lang === "ja");
  const fx = fxLineOf(line, seg, sheet.styleMap.origin, sheet, null, null);
  assert.equal(fx.timeline.fromK, true);
  assert.deepEqual(fx.timeline.units.map(u => [u.t0, u.t1]), [[1, 1.5], [1.5, 2.5]]);
  const events = dialogues(buildAssFrom(source, sheet));
  assert.ok(events.every(e => !/\\k\d/.test(e)), "the \\k tags themselves are not on the glyphs");
});

test("lines that ask not to, drawings and lines with an Effect of their own skip the effect", () => {
  for (const ass of [
    { zh: { noFx: true, ...tagged("{\\b1}你好") } },
    { zh: { effect: "Banner;10", ...tagged("{\\b1}你好") } },
    { zh: tagged("{\\p1}m 0 0 l 10 0 10 10{\\p0}你好") },
  ]) {
    const seg = { t0: 1, t1: 3, ja: "", zh: "你好", ass };
    const events = dialogues(buildAssFrom(sourceOf(seg, [fxBinding("character-particle")]), sheet));
    assert.equal(events.length, 1, JSON.stringify(ass));
  }
});

test("an opened file under an effect keeps its line as a comment and reads back as it was", () => {
  const FILE = [
    "[Script Info]", "ScriptType: v4.00+", "PlayResX: 1920", "PlayResY: 1080", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Kara-JP,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,30,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:03.00,Kara-JP,,0,0,0,,{\\k50}あ{\\k100}い",
    "",
  ].join("\n");
  const f = parseAssFile(FILE);
  const imported = importAss(f);
  const effects = [fxBinding("karaoke-particle")];
  const source = { segs: imported.segs, tracks: imported.tracks, trackMeta: imported.trackMeta, effects };
  const out = writeImportedAss(f, { passthrough: imported.passthrough }, source, imported.styles,
    composeSheet(imported.styles));
  const lines = out.split("\n").filter(l => /^(Dialogue|Comment):/.test(l));
  assert.equal(lines[0], "Comment: 0,0:00:01.00,0:00:03.00,Kara-JP,,0,0,0,nnk-fx-src,{\\k50}あ{\\k100}い");
  assert.equal(lines.length, 3);
  assert.ok(lines.slice(1).every(l => l.startsWith("Dialogue: 2,") && l.includes(",nnk-fx,")));

  const again = importAss(parseAssFile(out));
  assert.equal(again.segs.length, 1);
  assert.equal(again.segs[0].ja, "あい");
  assert.equal(again.segs[0].ass.ja.effect, undefined, "the marker is not the line's Effect");
  assert.equal(again.stats.passthrough, 0, "the glyph events are dropped, to be made again");
});

test("\\kt-only line does not crash kFromOps; pure drawing survives build & lint; translucent shadow alpha is restored", async () => {
  const ktOnly = parseEventText("{\\kt50}Hello");
  assert.equal(kFromOps(ktOnly.plain, ktOnly.inline, 0), null);

  const drawEv = parseEventText("{\\an7\\pos(10,20)\\p1}m 0 0 l 10 0 10 10{\\p0}");
  assert.equal(drawEv.plain, "");
  const drawSeg = { t0: 1, t1: 2, ja: "", zh: "", ass: { zh: { line: drawEv.line, inline: drawEv.inline } } };
  const built = dialogues(buildAssFrom(sourceOf(drawSeg, [fxBinding("character-particle")]), sheet));
  assert.equal(built.length, 1, "pure drawing is not dropped by cuesOf/buildAssFrom");
  assert.ok(built[0].includes("m 0 0 l 10 0 10 10"));
  const { lintDocument } = await import("../src/subtitles/lint.ts");
  const issues = lintDocument(sourceOf(drawSeg, [fxBinding("character-particle")]), sheet);
  assert.ok(issues.some(i => i.kind === "no-fx"), "pure drawing triggers no-fx lint info");

  const shadowSheet = composeSheet(SHEET.replace(
    "Style: cn,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,",
    "Style: cn,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,",
  ));
  const fxEvents = dialogues(buildAssFrom(sourceOf({ t0: 1, t1: 2, ja: "", zh: "好" }, [fxBinding("character-particle")]), shadowSheet));
  assert.match(fxEvents[0], /\\alpha&H00&\\4a&H80&/, "translucent shadow alpha is restored after FX entry");
});
