import assert from "node:assert/strict";
import test from "node:test";

import { parseEventText } from "../src/subtitles/ass/eventText.ts";
import { defaultEffectParams } from "../src/subtitles/effects.ts";
import { lintDocument } from "../src/subtitles/lint.ts";
import { composeSheet } from "../src/subtitles/styles.ts";

// P7: the check page's findings.

const sheet = composeSheet([
  "[Script Info]", "PlayResX: 1920", "PlayResY: 1080", "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: JP,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,60,1",
].join("\n"));

/** A segment whose `lang` lane is read from ASS event text */
function seg(t0, t1, lang, raw, extra = {}) {
  const ev = parseEventText(raw);
  return { t0, t1, ja: "", zh: "", [lang]: ev.plain, ass: { [lang]: { line: ev.line, inline: ev.inline } }, ...extra };
}

const lane = (style, hidden = false) => ({ hidden, style });
const sourceOf = (segs, effects = [], zhHidden = false) =>
  ({ segs, tracks: [], trackMeta: { name: "默认轨", ja: lane("JP"), zh: lane("JP", zhHidden) }, effects });
const kinds = issues => issues.map(issue => issue.kind).sort();

test("each kind of finding, and nothing on a clean line", () => {
  const segs = [
    seg(0, 1, "zh", "干净的一句"),
    seg(1, 2, "ja", "{\\k50}あ{\\k80}い"),
    { t0: 2, t1: 3, ja: "あいう", zh: "", k: [{ t0: 2, t1: 3, text: "あい" }] },
    seg(3, 4, "zh", "{\\pos(2000,50)}外面"),
    seg(4, 5, "zh", "{\\xyz1}认不出{\\rNope}的"),
    { t0: 5, t1: 6, ja: "", zh: "绑错样式", style: { zh: "Gone" } },
    { t0: 7, t1: 7, ja: "", zh: "零长" },
  ];
  const issues = lintDocument(sourceOf(segs), sheet);
  assert.deepEqual(kinds(issues), ["k-long", "k-text", "off-canvas", "raw-tag", "style", "style", "time"]);
  const long = issues.find(issue => issue.kind === "k-long");
  assert.equal(long.seg, segs[1]);
  assert.match(long.message, /0\.3 秒/);
  assert.match(issues.find(issue => issue.kind === "raw-tag").message, /\\xyz1/);
  assert.equal(issues.find(issue => issue.kind === "time").level, "warn");
});

test("hidden lanes are not checked; lines that skip a per-glyph effect are noted", () => {
  const segs = [seg(0, 1, "zh", "{\\pos(-5,0)}隐藏的"), seg(1, 2, "ja", "{\\p1}m 0 0 l 10 0 10 10{\\p0}")];
  assert.deepEqual(kinds(lintDocument(sourceOf(segs, [], true), sheet)), []);

  const fx = [{ id: "fx", templateId: "karaoke-particle", enabled: true, target: { scope: "all" },
    params: defaultEffectParams("karaoke-particle") }];
  const issues = lintDocument(sourceOf([seg(1, 2, "ja", "{\\p1}m 0 0 l 10 0 10 10{\\p0}字")], fx), sheet);
  assert.deepEqual(kinds(issues), ["no-fx"]);
  assert.match(issues[0].message, /绘图/);
});
