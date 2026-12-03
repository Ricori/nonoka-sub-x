import assert from "node:assert/strict";
import test from "node:test";

import { serializePieces, tokenizeBlock, tokenizeEventText } from "../src/subtitles/ass/tokenize.ts";
import { formatToken, TAGS, tag, tokenOf } from "../src/subtitles/ass/tags.ts";
import { parseEventText, serializeEventText } from "../src/subtitles/ass/eventText.ts";

// The tokenizer must cover every character, whatever the input looks like
const SAMPLES = [
  "",
  "plain words",
  "{\\an8\\pos(960,100)}顶部 {\\c&H0000FF&}红{\\r}字",
  "{\\t(0,500,\\fs80\\clip(0,0,10,10))\\fn Arial Black \\b1}x",
  "{comment only}text{\\k20}ka{\\k30}ra",
  "{\\p1}m 0 0 l 100 0 100 100{\\p0}after",
  "unclosed {\\b1 brace",
  "{\\t(\\fs20}missing paren",
  "a\\Nb\\nc\\hd\\\\N {{nested}",
  "{\\xyz12\\fs 20\\c&hff&}odd spellings",
  "{}{\\}empty blocks",
];

test("tokenize → serialize is the identity", () => {
  for (const s of SAMPLES) assert.equal(serializePieces(tokenizeEventText(s)), s, s);
});

test("tag names take the longest match, as libass does", () => {
  const names = tokenizeBlock("\\fscx120\\fsc\\fsp2\\fs40\\blur3\\bord2\\be1\\b1\\iclip(m 0 0)\\i1\\fade(1,2,3,4,5,6,7)\\fad(1,2)\\an5\\alpha&H80&\\a6\\kf20\\K10\\k5\\pbo3\\pos(1,2)\\p1\\shad1\\s1")
    .map(item => item.name);
  assert.deepEqual(names, ["fscx", "fsc", "fsp", "fs", "blur", "bord", "be", "b", "iclip", "i", "fade", "fad",
    "an", "alpha", "a", "kf", "K", "k", "pbo", "pos", "p", "shad", "s"]);
});

test("arguments keep backslashes inside parentheses", () => {
  const [t, fn] = tokenizeBlock("\\t(0,500,\\fs80\\1c&H00FF00&)\\fnMS Gothic");
  assert.equal(t.name, "t");
  assert.equal(t.args, "(0,500,\\fs80\\1c&H00FF00&)");
  assert.equal(fn.args, "MS Gothic");
});

test("known tags parse into values and write back the same", () => {
  const cases = {
    "\\pos(960.5,540)": [960.5, 540],
    "\\move(0,0,100,100,0,500)": [0, 0, 100, 100, 0, 500],
    "\\fad(200,300)": [200, 300],
    "\\an7": 7,
    "\\fs48": 48,
    "\\fs+5": { rel: 5 },
    "\\bord": null,
    "\\1c&H0000FF&": "#ff0000",
    "\\c&HFFFFFF&": "#ffffff",
    "\\3a&H80&": 0x80,
    "\\clip(10,20,300,400)": { rect: [10, 20, 300, 400] },
    "\\iclip(2,m 0 0 l 10 0 10 10)": { scale: 2, path: "m 0 0 l 10 0 10 10" },
    "\\fnArial": "Arial",
    "\\rAlt": "Alt",
    "\\k25": 25,
  };
  for (const [raw, value] of Object.entries(cases)) {
    const token = tokenOf(tokenizeBlock(raw)[0]);
    assert.equal(token.k, "tag", raw);
    assert.deepEqual(token.v, value, raw);
    assert.equal(token.raw, undefined, raw);
    assert.equal(formatToken(token), raw);
  }
});

test("odd spellings stay editable and are written back as they came", () => {
  const token = tokenOf(tokenizeBlock("\\c&hff&")[0]);
  assert.equal(token.k, "tag");
  assert.equal(token.v, "#ff0000");
  assert.equal(formatToken(token), "\\c&hff&");
  // a changed value is written our way
  assert.equal(formatToken(tag("c", "#00ff00")), "\\c&H00FF00&");
});

test("arguments we do not understand are kept raw", () => {
  for (const raw of ["\\pos(1)", "\\an12", "\\xyz", "\\fsabc", "\\t(no tags)"]) {
    const token = tokenOf(tokenizeBlock(raw)[0]);
    assert.equal(token.k, "raw", raw);
    assert.equal(formatToken(token), raw);
  }
});

test("\\t holds its own tags", () => {
  const token = tokenOf(tokenizeBlock("\\t(0,500,0.5,\\fs80\\frz30)")[0]);
  assert.equal(token.k, "tag");
  assert.equal(token.v.t1, 0);
  assert.equal(token.v.t2, 500);
  assert.equal(token.v.accel, 0.5);
  assert.deepEqual(token.v.tags.map(t => [t.n, t.v]), [["fs", 80], ["frz", 30]]);
  assert.equal(formatToken(token), "\\t(0,500,0.5,\\fs80\\frz30)");
  assert.equal(formatToken(tokenOf(tokenizeBlock("\\t(\\alpha&HFF&)")[0])), "\\t(\\alpha&HFF&)");
});

test("every registered tag has a definition with a scope", () => {
  for (const [name, def] of TAGS) {
    assert.equal(def.name, name);
    assert.ok(def.scope === "line" || def.scope === "inline");
  }
});

test("event text splits into words, line tags and inline ops", () => {
  const ev = parseEventText("{\\an8\\pos(960,100)\\b1}顶部{\\c&H0000FF&}红{\\r}字\\N下一行{\\pos(1,1)}");
  assert.equal(ev.plain, "顶部红字\n下一行");
  assert.equal(ev.line.align.v, 8);
  assert.deepEqual(ev.line.position.v, [960, 100]);   // the first \pos wins
  assert.deepEqual(ev.inline.map(op => [op.at, op.tags.map(formatToken).join("")]),
    [[0, "\\b1"], [2, "\\c&H0000FF&"], [3, "\\r"]]);
});

test("the last \\clip wins, the first \\fad wins", () => {
  const ev = parseEventText("{\\fad(100,100)\\clip(0,0,1,1)}a{\\fade(1,2,3,4,5,6,7)\\iclip(0,0,2,2)}b");
  assert.equal(ev.line.fade.n, "fad");
  assert.equal(ev.line.clip.n, "iclip");
});

test("drawings ride on their op, not in the words", () => {
  const ev = parseEventText("{\\p1}m 0 0 l 10 0{\\p0}text");
  assert.equal(ev.plain, "text");
  assert.equal(ev.inline[0].draw, "m 0 0 l 10 0");
  assert.equal(serializeEventText(ev), "{\\p1}m 0 0 l 10 0{\\p0}text");
});

test("event text written back renders the same", () => {
  const cases = [
    ["plain", "plain"],
    ["{\\an8}top", "{\\an8}top"],
    ["a{\\b1}b{\\b0}c", "a{\\b1}b{\\b0}c"],
    ["x{\\pos(1,2)}y", "{\\pos(1,2)}xy"],
    ["{\\b1}{\\i1}z", "{\\b1\\i1}z"],
    ["one\\Ntwo\\nthree\\hfour", "one\\Ntwo\\nthree\\hfour"],
    ["{note\\k20}ka{\\k30}ra", "{note\\k20}ka{\\k30}ra"],
  ];
  for (const [raw, written] of cases) assert.equal(serializeEventText(parseEventText(raw)), written, raw);
});

test("typed braces and backslashes cannot become tags or breaks", () => {
  const ev = { plain: "a{b}c \\N d", line: {}, inline: [] };
  const written = serializeEventText(ev);
  assert.equal(written, "a(b}c \\⁠N d");
  assert.equal(parseEventText(written).plain, "a(b}c \\⁠N d");
});
