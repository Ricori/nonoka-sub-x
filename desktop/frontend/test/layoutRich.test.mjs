import assert from "node:assert/strict";
import test from "node:test";

import { layoutBlock } from "../src/subtitles/layout.ts";
import { buildAssFrom } from "../src/subtitles/build.ts";
import { composeSheet } from "../src/subtitles/styles.ts";
import { DEFAULT_STYLE_SHEET } from "../src/subtitles/constants.ts";
import { parseEventText } from "../src/subtitles/ass/eventText.ts";
import { layoutRich, richAssText } from "../src/subtitles/ass/layoutRich.ts";
import { resolveRuns, stateTagsAt } from "../src/subtitles/ass/resolve.ts";
import { formatToken } from "../src/subtitles/ass/tags.ts";
import { fontsInEventText, fontsInOps } from "../src/subtitles/ass/fonts.ts";

// layoutRich is layout.ts with tags: per-run font and size, \q, \pos/\move/\an, event margins
// and \frz. Without tags it must agree with layoutBlock to the pixel -- the selection box of
// an untagged line may not move when it starts going through here.

const sheet = composeSheet(DEFAULT_STYLE_SHEET);
const { x: X, y: Y } = sheet.playRes;

const styleAt = (align, over = {}) => ({
  name: "T", font: "方正准圆_GBK", size: 70,
  c1: "&H00FFFFFF", c3: "&H00000000", c4: "&H00000000",
  bold: 0, italic: 0, scx: 100, scy: 100, sp: 0,
  outline: 2, shadow: 2, align, ml: 40, mr: 60, mv: 30, ...over,
});

const near = (actual, expected, why) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, (why ?? "") + " 期望 " + expected + "，实际 " + actual);

const laneOf = raw => {
  const ev = parseEventText(raw);
  return { plain: ev.plain, lane: { line: ev.line, inline: ev.inline } };
};

const rich = (raw, style, opts = {}) => {
  const { plain, lane } = laneOf(raw);
  return { plain, lane, layout: layoutRich(plain, lane, style, sheet, { wrapStyle: 1, ...opts }) };
};

test("an untagged lane lays out exactly as layoutBlock", () => {
  const long = "这是一句很长很长的字幕，长到一行放不下，所以要折成好几行来显示才行";
  for (const align of [1, 2, 3, 5, 7, 9]) {
    for (const text of ["你好世界", long, "上一行\n下一行"]) {
      const style = styleAt(align, { lineSpacing: align === 5 ? 12 : 0 });
      const want = layoutBlock(text, style, sheet);
      const got = layoutRich(text, undefined, style, sheet, { wrapStyle: 1 }).block;
      assert.equal(got.lines.length, want.lines.length, text);
      got.lines.forEach((line, i) => {
        assert.equal(line.text, want.lines[i].text);
        near(line.left, want.lines[i].left, "left");
        near(line.top, want.lines[i].top, "top");
        near(line.width, want.lines[i].width, "width");
      });
      near(got.height, want.height, "height");
      near(got.content.left, want.content.left, "content.left");
    }
  }
});

test("a bigger run widens its glyphs and makes its line taller", () => {
  const style = styleAt(2);
  const plain = rich("你好世界", style).layout.block;
  const big = rich("你好{\\fs140}世界", style).layout.block;
  near(big.lines[0].advances[2], plain.lines[0].advances[2] * 2, "advance");
  near(big.lines[0].advances[0], plain.lines[0].advances[0], "the first run keeps its size");
  near(big.height, 140, "line height");
  const rel = rich("你好{\\fs+10}世界", style).layout.block;
  near(rel.height, 80, "\\fs+10");
});

test("\\pos anchors the block at the point the way \\an says", () => {
  const style = styleAt(2);
  const { layout } = rich("{\\an7\\pos(100,200)}你好", style);
  assert.equal(layout.positioned, true);
  near(layout.block.content.left, 100);
  near(layout.block.top, 200);
  const bottom = rich("{\\pos(500,600)}你好", style).layout.block;
  near(bottom.content.left + bottom.content.width / 2, 500, "an2 centre");
  near(bottom.top + bottom.height, 600, "an2 bottom");
  const legacy = rich("{\\a6\\pos(500,600)}你好", style).layout;
  assert.equal(legacy.align, 8, "\\a6 is \\an8");
  near(legacy.block.top, 600);
});

test("\\move is where it is at the asked moment", () => {
  const style = styleAt(7);
  const at = ms => rich("{\\move(0,0,200,100,0,1000)}字", style, { atMs: ms }).layout.block.content;
  near(at(0).left, 0);
  near(at(500).left, 100);
  near(at(500).top, 50);
  near(at(2000).left, 200, "after t2 it stays at the end");
  const whole = rich("{\\move(0,0,200,0)}字", style, { atMs: 250, durationMs: 1000 }).layout.block.content;
  near(whole.left, 50, "no times: over the whole event");
});

test("\\q2 does not wrap and takes \\n as a break; the file's WrapStyle is the default", () => {
  const style = styleAt(2);
  const long = "这是一句很长很长的字幕，长到一行放不下，所以要折成好几行来显示才行";
  assert.ok(rich(long, style).layout.textLines.length > 1);
  assert.equal(rich("{\\q2}" + long, style).layout.textLines.length, 1);
  assert.equal(rich(long, style, { wrapStyle: 2 }).layout.textLines.length, 1);
  assert.equal(rich("{\\q2}一\\n二", style).layout.textLines.length, 2);
  assert.equal(rich("一\\n二", style).layout.textLines.length, 1, "\\n is a space when wrapping");
});

test("\\q0 evens out the lines, upper wider; \\q3 lower wider", () => {
  const style = styleAt(2, { ml: 0, mr: 0 });
  const words = Array.from({ length: 40 }, () => "word").join(" ");
  const greedy = rich(words, style).layout.block.lines.map(l => l.width);
  const smart = rich("{\\q0}" + words, style).layout.block.lines.map(l => l.width);
  const lower = rich("{\\q3}" + words, style).layout.block.lines.map(l => l.width);
  assert.equal(smart.length, greedy.length);
  assert.ok(greedy[0] - greedy[greedy.length - 1] > smart[0] - smart[smart.length - 1], "q0 is more even than q1");
  assert.ok(smart[0] >= smart[1], "q0: upper line wider");
  assert.ok(lower[lower.length - 1] >= lower[lower.length - 2], "q3: lower line wider");
});

test("event margins override the style's when set", () => {
  const style = styleAt(1);
  const { plain, lane } = laneOf("你好");
  const own = layoutRich(plain, { ...lane, margin: [300, 0, 200] }, style, sheet, { wrapStyle: 1 }).block;
  near(own.lines[0].left, 300);
  near(own.top + own.height, Y - 200);
  const zero = layoutRich(plain, { ...lane, margin: [0, 0, 0] }, style, sheet, { wrapStyle: 1 }).block;
  near(zero.lines[0].left, style.ml, "zero means the style's");
  assert.ok(X > 0);
});

test("\\frz turns about \\org, or about the anchor point", () => {
  const style = styleAt(2);
  assert.equal(rich("你好", style).layout.rotation, null);
  assert.deepEqual(rich("{\\frz30\\org(10,20)}你好", style).layout.rotation, { deg: 30, x: 10, y: 20 });
  assert.deepEqual(rich("{\\frz30\\pos(500,600)}你好", style).layout.rotation, { deg: 30, x: 500, y: 600 });
  const angled = rich("你好", style, { angle: 15 }).layout.rotation;
  assert.equal(angled.deg, 15, "the style's Angle");
  assert.equal(rich("{\\frx20}你好", style).layout.approximate, true);
  assert.equal(rich("你{\\frz10}好", style).layout.approximate, true, "mixed \\frz");
  assert.equal(rich("{\\t(\\fs90)}你好", style).layout.approximate, true);
  assert.equal(rich("{\\frz10}你好", style).layout.approximate, false);
});

test("runs follow \\r, \\rName, \\fs+ and \\t at a moment", () => {
  const style = styleAt(2);
  const other = Object.values(sheet.styleMap).find(s => s.size !== 70 && s.size !== 40 && s.size !== 75);
  const { plain, lane } = laneOf(`{\\fs40}一{\\r}二{\\fs+5}三{\\r${other.name}}四`);
  const runs = resolveRuns(plain, lane.inline, style, sheet).runs;
  assert.deepEqual(runs.map(r => r.style.size), [40, 70, 75, other.size]);
  const t = laneOf("{\\t(0,1000,\\fs170)}字");
  const half = resolveRuns(t.plain, t.lane.inline, style, sheet, { atMs: 500 }).runs[0].style.size;
  near(half, 120);
  const unevaluated = resolveRuns(t.plain, t.lane.inline, style, sheet).runs[0].style.size;
  assert.equal(unevaluated, 70, "\\t is not assumed done");
  const bold = laneOf("{\\b1\\i1}字");
  const st = resolveRuns(bold.plain, bold.lane.inline, style, sheet).runs[0].style;
  assert.equal(st.weight, 700);
  assert.equal(st.italic, true);
});

test("richAssText puts \\N where layout broke and keeps tags in their words", () => {
  const style = styleAt(2);
  const long = "这是一句很长很长的字幕，长到一行放不下，所以要折成好几行{\\c&H0000FF&}来显示才行";
  const { plain, lane, layout } = rich("{\\an8}" + long, style);
  assert.ok(layout.textLines.length > 1);
  const text = richAssText(plain, lane, layout);
  assert.ok(text.startsWith("{\\an8}"), text);
  assert.ok(text.includes("\\N"), text);
  assert.equal(parseEventText(text).plain.replace(/\n/g, ""), plain);
  assert.ok(text.includes("{\\c&H0000FF&}来"), text);
});

test("a break right at a tag opens the next line with it", () => {
  const style = styleAt(2);
  const { plain, lane, layout } = rich("上一行{\\i1}\\N下一行", style);
  assert.equal(richAssText(plain, lane, layout), "上一行\\N{\\i1}下一行");
});

test("line spacing restores the look after the spacer instead of a bare \\r", () => {
  const style = styleAt(2, { lineSpacing: 20 });
  const { plain, lane, layout } = rich("{\\fs60\\c&H0000FF&}上一行\\N下一行", style);
  const text = richAssText(plain, lane, layout);
  assert.equal(text,
    "{\\fs60\\c&H0000FF&}上一行\\N{\\fs20\\fscy100\\bord0\\shad0\\alpha&HFF&}\\h\\N{\\r\\fs60\\c&H0000FF&}下一行");
  const state = stateTagsAt(lane.inline, plain.length).map(formatToken).join("");
  assert.equal(state, "\\fs60\\c&H0000FF&");
});

test("fonts a line asks for by itself: \\fn names and the fonts of \\r styles", () => {
  const styles = { Sign: { ...styleAt(2), font: "思源黑体" } };
  const raw = "{\\fnArial\\b1}a{\\rSign}b{\\r}c{\\fn 微软雅黑 }d{note \\fnNo}";
  assert.deepEqual([...fontsInEventText(raw, styles)].sort(), ["Arial", "No", "微软雅黑", "思源黑体"].sort());
  const ev = parseEventText(raw);
  assert.deepEqual([...fontsInOps(ev.inline, styles)].sort(), ["Arial", "No", "微软雅黑", "思源黑体"].sort());
  assert.equal(fontsInEventText("plain", styles).size, 0);
});

test("a native lane with its own tags is written with them, the track fade only where it has none", () => {
  const fade = { id: "f", templateId: "fade", enabled: true, target: { scope: "all" }, params: { inMs: 100, outMs: 100 } };
  const tagged = (raw, extra = {}) => {
    const ev = parseEventText(raw);
    return { line: ev.line, inline: ev.inline, ...extra };
  };
  const src = {
    segs: [
      { t0: 1, t1: 2, ja: "", zh: "你好", ass: { zh: tagged("{\\an8}你{\\b1}好", { layer: 3, margin: [5, 6, 7] }) } },
      { t0: 3, t1: 4, ja: "", zh: "再见", ass: { zh: tagged("{\\fad(1,2)}再见") } },
      { t0: 5, t1: 6, ja: "", zh: "照旧" },
    ],
    tracks: [],
    trackMeta: { name: "默认轨", ja: { hidden: true, style: "origin" }, zh: { hidden: false, style: "cn" } },
    effects: [fade],
  };
  const events = buildAssFrom(src, sheet).split("\n").filter(line => line.startsWith("Dialogue:"));
  assert.deepEqual(events, [
    "Dialogue: 3,0:00:01.00,0:00:02.00,cn,默认轨,5,6,7,,{\\an8\\fad(100,100)}你{\\b1}好",
    "Dialogue: 0,0:00:03.00,0:00:04.00,cn,默认轨,0,0,0,,{\\fad(1,2)}再见",
    "Dialogue: 0,0:00:05.00,0:00:06.00,cn,默认轨,0,0,0,,{\\fad(100,100)}照旧",
  ]);
});

test("lineSpacing preserves head \\t across lines 2+ and does not duplicate \\fs+10 at breaks; \\frz0 overrides style Angle", () => {
  const spacedStyle = styleAt(2, { lineSpacing: 10 });
  const ev1 = parseEventText("{\\t(0,500,\\fs80)}第一行\\N第二行");
  const lay1 = layoutRich(ev1.plain, ev1, spacedStyle, sheet, { wrapStyle: 1 });
  const text1 = richAssText(ev1.plain, ev1, lay1);
  assert.match(text1, /\\N\{\\r\\t\(0,500,\\fs80\)\}第二行$/, "line 2 restores \\t after spacer \\r");

  const ev2 = parseEventText("第一行\\N{\\fs+10}第二行");
  const lay2 = layoutRich(ev2.plain, ev2, spacedStyle, sheet, { wrapStyle: 1 });
  const text2 = richAssText(ev2.plain, ev2, lay2);
  assert.equal((text2.match(/\\fs\+10/g) ?? []).length, 1, "\\fs+10 is not emitted twice at the break");

  const ev3 = parseEventText("{\\frz0}水平");
  const lay3 = layoutRich(ev3.plain, ev3, spacedStyle, sheet, { angle: 30 });
  assert.equal(lay3.rotation?.deg, 0, "\\frz0 explicitly overrides non-zero style Angle");
});
