import assert from "node:assert/strict";
import test from "node:test";

import { buildAssFrom } from "../src/subtitles/build.ts";
import { defaultEffectParams } from "../src/subtitles/effects.ts";
import { clearEventCache } from "../src/subtitles/eventCache.ts";
import { composeSheet } from "../src/subtitles/styles.ts";

// P7: a rebuild reuses the events of lines that did not change, and never serves stale ones.

const STYLES = [
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: JP,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,60,1",
  "Style: CN,Arial,70,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1",
].join("\n");

const lane = style => ({ hidden: false, style });
const particles = [{
  id: "fx", templateId: "karaoke-particle", enabled: true, target: { scope: "all" },
  params: defaultEffectParams("karaoke-particle"),
}];
const sourceOf = (segs, effects = particles) =>
  ({ segs, tracks: [], trackMeta: { name: "默认轨", ja: lane("JP"), zh: lane("CN") }, effects });
const segs = () => [
  { t0: 0, t1: 2, ja: "これはテストです", zh: "这是测试" },
  { t0: 2, t1: 4, ja: "二つ目の台詞", zh: "第二句" },
];

test("a cached rebuild writes what a fresh build writes, and an edit reaches the output", () => {
  const sheet = composeSheet(STYLES);
  const list = segs();
  clearEventCache();
  const first = buildAssFrom(sourceOf(list), sheet);
  assert.equal(buildAssFrom(sourceOf(list), sheet), first);

  const edited = [list[0], { ...list[1], zh: "改过的第二句" }];
  const cached = buildAssFrom(sourceOf(edited), sheet);
  clearEventCache();
  assert.equal(cached, buildAssFrom(sourceOf(edited), sheet));
  assert.notEqual(cached, first);
  assert.match(cached, /改/);
});

test("changing the effect, the times or the sheet is never served from the cache", () => {
  const sheet = composeSheet(STYLES);
  const list = segs();
  clearEventCache();
  buildAssFrom(sourceOf(list), sheet);

  const plain = buildAssFrom(sourceOf(list, []), sheet);
  clearEventCache();
  assert.equal(plain, buildAssFrom(sourceOf(list, []), sheet));

  const moved = [{ ...list[0], t0: 0.5 }, list[1]];
  const cachedMoved = buildAssFrom(sourceOf(moved), sheet);
  clearEventCache();
  assert.equal(cachedMoved, buildAssFrom(sourceOf(moved), sheet));

  const bigger = composeSheet(STYLES.replace("Style: CN,Arial,70", "Style: CN,Arial,90"));
  const cachedBigger = buildAssFrom(sourceOf(list), bigger);
  clearEventCache();
  assert.equal(cachedBigger, buildAssFrom(sourceOf(list), bigger));
});
