import assert from "node:assert/strict";
import test from "node:test";

import { parseEventText, serializeEventText } from "../src/subtitles/ass/eventText.ts";
import { parseAssFile } from "../src/subtitles/ass/file.ts";
import { importAss } from "../src/subtitles/ass/import.ts";
import { rescaleLane, rescalePath, rescaleToken, resampleOf } from "../src/subtitles/ass/rescale.ts";
import { tokenizeBlock } from "../src/subtitles/ass/tokenize.ts";
import { formatToken, tokenOf } from "../src/subtitles/ass/tags.ts";
import { writeImportedAss } from "../src/subtitles/ass/write.ts";
import { parseSheet } from "../src/subtitles/styles.ts";
import { resampleStyleText } from "../src/subtitles/styleEdit.ts";
import { composeSheet } from "../src/subtitles/styles.ts";

// P7: resampling a script to another PlayRes scales what is written in PlayRes pixels.

const one = text => tokenOf(tokenizeBlock(text)[0]);
const scaled = (text, s) => formatToken(rescaleToken(one(text), s));

test("positions and clips scale by their axis; sizes and borders by the height", () => {
  const s = resampleOf({ x: 640, y: 360 }, { x: 1920, y: 1080 });
  assert.equal(scaled("\\pos(100,50)", s), "\\pos(300,150)");
  assert.equal(scaled("\\move(10,20,30,40,100,900)", s), "\\move(30,60,90,120,100,900)", "the times stay");
  assert.equal(scaled("\\org(1,2)", s), "\\org(3,6)");
  assert.equal(scaled("\\clip(0,0,100,50)", s), "\\clip(0,0,300,150)");
  assert.equal(scaled("\\iclip(m 0 0 l 10 0 10 5)", s), "\\iclip(m 0 0 l 30 0 30 15)");
  assert.equal(scaled("\\fs20", s), "\\fs60");
  assert.equal(scaled("\\fs+2", s), "\\fs+6");
  assert.equal(scaled("\\bord2.5", s), "\\bord7.5");
  assert.equal(scaled("\\xshad1", s), "\\xshad3");
  assert.equal(scaled("\\blur1", s), "\\blur3");
  assert.equal(scaled("\\be1", s), "\\be1", "\\be is a count of passes");
  assert.equal(scaled("\\fscx120", s), "\\fscx120", "same shape: no stretch");
  assert.equal(scaled("\\t(0,500,\\fs30\\bord1\\frz10)", s), "\\t(0,500,\\fs90\\bord3\\frz10)");
});

test("an aspect change keeps glyphs square (libass); unchanged tokens keep their spelling", () => {
  const s = resampleOf({ x: 384, y: 288 }, { x: 1920, y: 1080 });
  assert.equal(scaled("\\fscx100", s), "\\fscx100", "no stretch: libass draws square pixels");
  assert.equal(scaled("\\fsp1", s), "\\fsp3.75", "spacing is sized like text");
  assert.equal(scaled("\\xbord2", s), "\\xbord7.5");
  assert.equal(scaled("\\pos(192,144)", s), "\\pos(960,540)");
  const token = one("\\frz  10");
  assert.equal(rescaleToken(token, s), token);
  const bare = one("\\fs");
  assert.equal(rescaleToken(bare, s), bare, "a reset has no value to scale");
});

test("a lane's tags, drawings and margins are scaled", () => {
  const s = resampleOf({ x: 1280, y: 720 }, { x: 1920, y: 1080 });
  const ev = parseEventText("{\\an7\\pos(10,20)\\p1}m 0 0 l 100 0 100 50{\\p0}字");
  const lane = rescaleLane({ line: ev.line, inline: ev.inline, margin: [10, 20, 30] }, s);
  assert.equal(serializeEventText({ plain: ev.plain, line: lane.line, inline: lane.inline }),
    "{\\an7\\pos(15,30)\\p1}m 0 0 l 150 0 150 75{\\p0}字");
  assert.deepEqual(lane.margin, [15, 30, 45]);
  assert.equal(rescalePath("m 0 0 b 1 2 3 4 5 6", 2, 3), "m 0 0 b 2 6 6 12 10 18");
});

const STYLES = [
  "[Script Info]", "PlayResX: 384", "PlayResY: 288", "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,1,0,1,2,1,2,10,10,10,1",
  "",
].join("\n");

test("the style sheet is resampled line by line, PlayRes rewritten, built-ins in use written out", () => {
  const { text, normalised } = resampleStyleText(STYLES, { x: 384, y: 288 }, { x: 1920, y: 1080 }, ["cn"]);
  assert.equal(normalised, false);
  const sheet = parseSheet(text);
  assert.deepEqual(sheet.playRes, { x: 1920, y: 1080 });
  const d = sheet.fields.Default;
  assert.equal(d.fontsize, "75");
  assert.equal(d.outline, "7.5");
  assert.equal(d.shadow, "3.75");
  assert.equal(d.spacing, "3.75");
  assert.equal(d.marginl, "50");
  assert.equal(d.marginv, "38");
  assert.equal(d.scalex, "100", "ScaleX kept: libass does not stretch glyphs");
  assert.equal(d.fontname, "Arial");
  assert.ok(sheet.fields.cn, "a built-in style in use is written so it scales too");
  assert.equal(sheet.fields.cn.fontsize, "262.5");
  assert.equal(sheet.fields.origin, undefined, "one not in use is left out");

  const noInfo = resampleStyleText(STYLES.split("\n").slice(4).join("\n"), { x: 1920, y: 1080 }, { x: 1280, y: 720 });
  assert.deepEqual(parseSheet(noInfo.text).playRes, { x: 1280, y: 720 });
});

test("an opened file resampled writes the new PlayRes and the scaled lines", () => {
  const FILE = [
    ...STYLES.split("\n").slice(0, 3).map(l => l === "PlayResY: 288" ? "ScriptType: v4.00+\nPlayResY: 288" : l),
    ...STYLES.split("\n").slice(3, -1),
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\pos(192,144)}字幕",
    "Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,不动",
    "",
  ].join("\n");
  const f = parseAssFile(FILE);
  const imported = importAss(f);
  const s = resampleOf({ x: 384, y: 288 }, { x: 1920, y: 1080 });
  for (const seg of [...imported.segs, ...imported.tracks.flatMap(track => track.segs)]) {
    for (const lang of ["ja", "zh"]) if (seg.ass?.[lang]) seg.ass[lang] = rescaleLane(seg.ass[lang], s);
  }
  const styles = resampleStyleText(imported.styles, { x: 384, y: 288 }, { x: 1920, y: 1080 }).text;
  const source = { segs: imported.segs, tracks: imported.tracks, trackMeta: imported.trackMeta, effects: [] };
  const out = writeImportedAss(f, { passthrough: imported.passthrough }, source, styles, composeSheet(styles));
  assert.match(out, /^\[Script Info\]\nPlayResX: 1920\nScriptType: v4\.00\+\nPlayResY: 1080\n/);
  assert.match(out, /\{\\pos\(960,540\)\}字幕/);
  assert.match(out, /Style: Default,Arial,75,/);
  assert.match(out, /Dialogue: 0,0:00:04\.00,0:00:05\.00,Default,,0,0,0,,不动/);
});

test("resampling rescales passthrough Dialogue events, respects ScaledBorderAndShadow: no, and handles scientific paths", () => {
  const sNoBorder = resampleOf({ x: 384, y: 288 }, { x: 1920, y: 1080 }, false);
  assert.equal(scaled("\\bord2", sNoBorder), "\\bord2", "ScaledBorderAndShadow: no keeps \\bord unscaled");
  assert.equal(scaled("\\fs20", sNoBorder), "\\fs75", "font size still scales");
  assert.equal(rescalePath("m 1e-2 2 l 10 20", 2, 3), "m 0.02 6 l 20 60");

  const FILE = [
    "[Script Info]", "PlayResX: 1280", "PlayResY: 720", "ScaledBorderAndShadow: yes", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Arial,40,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,10,20,30,fx,{\\pos(100,200)\\fs40}pass",
    "Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,template,{\\pos(100,200)}tpl",
    "",
  ].join("\n");
  const f = parseAssFile(FILE);
  const imported = importAss(f);
  const styles = resampleStyleText(imported.styles, { x: 1280, y: 720 }, { x: 1920, y: 1080 }).text;
  const source = { segs: imported.segs, tracks: imported.tracks, trackMeta: imported.trackMeta, effects: [] };
  const out = writeImportedAss(f, { passthrough: imported.passthrough }, source, styles, composeSheet(styles));
  assert.ok(out.includes("Dialogue: 0,0:00:01.00,0:00:02.00,Default,,15,30,45,fx,{\\pos(150,300)\\fs60}pass"));
  assert.ok(out.includes("Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,template,{\\pos(100,200)}tpl"));
});
