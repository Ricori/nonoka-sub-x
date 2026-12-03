import assert from "node:assert/strict";
import test from "node:test";

import { parseAxisFile } from "../src/subtitles/assAxis.ts";
import { parseAssFile } from "../src/subtitles/ass/file.ts";
import { axisAssBinding } from "../src/subtitles/ass/opened.ts";
import { writeImportedAss } from "../src/subtitles/ass/write.ts";
import { composeSheet } from "../src/subtitles/styles.ts";

// An empty axis as a timer leaves it: a template, a positioned line, a duplicate of it, a note.
const FILE = [
  "[Script Info]",
  "PlayResX: 1920",
  "PlayResY: 1080",
  "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: Default,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,40,1",
  "",
  "[Events]",
  "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  "Comment: 0,0:00:00.00,0:00:00.00,Default,,0,0,0,template line,{\\fad(100,100)}",
  "Dialogue: 0,0:00:01.00,0:00:03.00,Default,Haru,0,0,0,,{\\an8}",
  "Dialogue: 0,0:00:01.00,0:00:03.00,Default,Haru,0,0,0,,",
  "Dialogue: 0,0:00:04.00,0:00:06.00,Default,,0,0,0,,轴过头了",
  "",
].join("\r\n");

const decoded = { text: FILE, encoding: "utf-8", bom: false };

test("axis rows remember the first event of each line", () => {
  const parsed = parseAxisFile(FILE, "ep01.ass");
  assert.equal(parsed.kind, "empty");
  assert.deepEqual(parsed.rows.map(r => [r.t0, r.t1, r.src]), [[1, 3, "e1"], [4, 6, "e3"]]);
});

test("an empty axis binds each row's translation to its event; the rest stays in the file", () => {
  const { rows } = parseAxisFile(FILE, "ep01.ass");
  const bound = axisAssBinding("ep01.ass", decoded, rows, "empty");
  assert.deepEqual(bound.file.passthrough, [[0, 0], [2, 2]]);
  assert.equal(bound.rows[0].bind.lang, "zh");
  assert.equal(bound.rows[0].bind.style, "Default");
  assert.equal(bound.rows[0].bind.lane.actor, "Haru");
  assert.equal(bound.rows[0].bind.lane.line.align.n, "an");
  assert.match(bound.file.styles, /PlayResX: 1920/);
});

test("the run's result goes back into the file: translation in the event, source after it", () => {
  const { rows } = parseAxisFile(FILE, "ep01.ass");
  const bound = axisAssBinding("ep01.ass", decoded, rows, "empty");
  // What conform_to_axis makes of a run (src/nonoka_x/axis.py _bind_to_event)
  const result = [["おはよう", "早上好"], ["元気", "还好"]];
  const segs = bound.rows.map((row, i) => ({
    t0: row.t0, t1: row.t1, ja: result[i][0], zh: result[i][1],
    ass: { zh: row.bind.lane }, style: { zh: row.bind.style },
  }));
  const source = {
    segs, tracks: [], effects: [],
    trackMeta: { name: "默认轨", ja: { hidden: false, style: "origin" }, zh: { hidden: false, style: "cn" } },
  };
  const styles = bound.file.styles;
  const out = writeImportedAss(parseAssFile(FILE), { passthrough: bound.file.passthrough }, source, styles,
    composeSheet(styles));
  const events = out.split("\r\n").filter(line => /^(Dialogue|Comment):/.test(line));
  assert.deepEqual(events, [
    "Comment: 0,0:00:00.00,0:00:00.00,Default,,0,0,0,template line,{\\fad(100,100)}",
    "Dialogue: 0,0:00:01.00,0:00:03.00,Default,Haru,0,0,0,,{\\an8}早上好",
    "Dialogue: 0,0:00:01.00,0:00:03.00,origin,Haru,0,0,0,,おはよう",
    // the duplicate could not be told apart from the first: it stays as it was
    "Dialogue: 0,0:00:01.00,0:00:03.00,Default,Haru,0,0,0,,",
    "Dialogue: 0,0:00:04.00,0:00:06.00,Default,,0,0,0,,还好",
    "Dialogue: 0,0:00:04.00,0:00:06.00,origin,,0,0,0,,元気",
  ]);
  assert.ok(out.includes("\r\nStyle: origin,"));
});
