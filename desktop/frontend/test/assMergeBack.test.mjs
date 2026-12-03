import assert from "node:assert/strict";
import test from "node:test";

import { parseEventText, serializeEventText } from "../src/subtitles/ass/eventText.ts";
import { mergeAssBack } from "../src/subtitles/ass/mergeBack.ts";

// P7: a plugin that saves lines without their `ass` field gets it put back.

function seg(t0, t1, raw, src) {
  const ev = parseEventText(raw);
  return { t0, t1, ja: "", zh: ev.plain, ass: { zh: { src, line: ev.line, inline: ev.inline } } };
}

const textOf = s => serializeEventText({ plain: s.zh, line: s.ass.zh.line ?? {}, inline: s.ass.zh.inline ?? [] });

test("lines matched by time get their ASS back, tags moved with edited words", () => {
  const stored = {
    subtitles: [seg(1, 2, "{\\pos(10,20)}你好{\\c&H0000FF&}世界", "e0"), seg(3, 4, "{\\b1}第二句", "e1")],
    tracks: [{ id: "t1", segs: [seg(5, 6, "{\\i1}轨道", "e2")] }],
  };
  const incoming = {
    rev: 3,
    subtitles: [
      { t0: 1, t1: 2, ja: "", zh: "您好世界" },       // words edited
      { t0: 3.5, t1: 4, ja: "", zh: "第二句" },        // time moved, same words, same place
      { t0: 9, t1: 10, ja: "", zh: "新加的" },          // new
    ],
    tracks: [{ id: "t1", segs: [{ t0: 5, t1: 6, ja: "", zh: "轨道" }] }],
  };
  const out = mergeAssBack(stored, incoming);
  assert.equal(out.rev, 3);
  assert.equal(out.subtitles[0].ass.zh.src, "e0");
  assert.equal(textOf(out.subtitles[0]), "{\\pos(10,20)}您好{\\c&H0000FF&}世界");
  assert.equal(out.subtitles[1].ass.zh.src, "e1");
  assert.equal(out.subtitles[2].ass, undefined);
  assert.equal(out.tracks[0].segs[0].ass.zh.src, "e2");
});

test("a line that says ass itself is left alone, and each stored line is used once", () => {
  const stored = { subtitles: [seg(1, 2, "{\\b1}一", "e0")] };
  const incoming = {
    subtitles: [{ t0: 1, t1: 2, zh: "一", ass: null }, { t0: 1, t1: 2, zh: "一" }, { t0: 1, t1: 2, zh: "一" }],
  };
  const out = mergeAssBack(stored, incoming);
  assert.equal(out.subtitles[0].ass, null);
  assert.equal(out.subtitles[1].ass.zh.src, "e0");
  assert.equal(out.subtitles[2].ass, undefined);

  const untouched = { subtitles: [{ t0: 1, t1: 2, zh: "一" }] };
  assert.equal(mergeAssBack({ subtitles: [{ t0: 1, t1: 2, zh: "一" }] }, untouched).subtitles, untouched.subtitles);
});
