import assert from "node:assert/strict";
import test from "node:test";

import { parseAssFile } from "../src/subtitles/ass/file.ts";
import { COMMENT_TRACK, importAss } from "../src/subtitles/ass/import.ts";
import { writeImportedAss } from "../src/subtitles/ass/write.ts";
import { composeSheet } from "../src/subtitles/styles.ts";

// P7: an opened file's Comment lines, optionally in a track of their own.

const FILE = [
  "[Script Info]", "ScriptType: v4.00+", "PlayResX: 1920", "PlayResY: 1080", "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: CN,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,30,1",
  "",
  "[Events]",
  "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  "Dialogue: 0,0:00:01.00,0:00:03.00,CN,,0,0,0,,第一句",
  "Comment: 0,0:00:01.00,0:00:03.00,CN,,0,0,0,,旧译：第1句",
  "Comment: 0,0:00:04.00,0:00:05.00,CN,,0,0,0,,{\\i1}校对：这里要改",
  "Comment: 0,0:00:00.00,0:00:00.00,CN,,0,0,0,template line,{\\fad(100,100)}",
  "Dialogue: 0,0:00:06.00,0:00:07.00,CN,,0,0,0,,第二句",
  "",
].join("\r\n");

const sourceOf = imported => ({ segs: imported.segs, tracks: imported.tracks, trackMeta: imported.trackMeta, effects: [] });
const write = (f, imported) =>
  writeImportedAss(f, { passthrough: imported.passthrough }, sourceOf(imported), imported.styles, composeSheet(imported.styles));

test("by default Comment lines stay in the file only; they are counted", () => {
  const f = parseAssFile(FILE);
  const imported = importAss(f);
  assert.equal(imported.stats.comments, 2, "the template line is not a note");
  assert.equal(imported.stats.passthrough, 3);
  assert.equal(imported.tracks.length, 0);
  assert.equal(write(f, imported), FILE);
});

test("asked for, plain comments open in a hidden 注释 track and are written back as they were", () => {
  const f = parseAssFile(FILE);
  const imported = importAss(f, { comments: true });
  assert.equal(imported.stats.passthrough, 1, "only the template line");
  assert.deepEqual(imported.segs.map(seg => seg.zh), ["第一句", "第二句"], "the dialogue stays the default track");
  const notes = imported.tracks.find(track => track.name === COMMENT_TRACK);
  assert.ok(notes);
  assert.equal(notes.zh.hidden, true);
  assert.equal(notes.ja.hidden, true);
  assert.deepEqual(notes.segs.map(seg => seg.zh), ["旧译：第1句", "校对：这里要改"]);
  assert.equal(write(f, imported), FILE, "nothing changed: byte for byte");

  notes.segs[0].zh = "旧译：第一句";
  const edited = write(f, imported);
  assert.match(edited, /\r\nComment: 0,0:00:01\.00,0:00:03\.00,CN,,0,0,0,,旧译：第一句\r\n/);

  notes.zh.hidden = false;
  assert.match(write(f, imported), /\r\nDialogue: 0,0:00:04\.00,0:00:05\.00,CN,,0,0,0,,\{\\i1\}校对：这里要改\r\n/,
    "shown, a note becomes a Dialogue line");
});
