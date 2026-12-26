import assert from "node:assert/strict";
import test from "node:test";

import {
  assTextSelectionForNnk, nnkTextSelectionForAss,
  hasConflictingAssTextRotation, hasPostTextAssRotation, projectAssTextForNnk, replaceAssTextFromNnk, replaceAssTextPosition, replaceAssTextStyleOverride, uniformAssTextOverrides,
} from "../src/subtitles/assTextProjection.ts";
import { parseSimpleAssStyleText } from "../src/subtitles/assTextStyles.ts";
import { applyAssTextOverrides } from "../src/subtitles/assTextOverrides.ts";

test("fixed Aeg plain blocks define the clean text and retain whole-Event modifiers", () => {
  const raw = "{\\b1}{\\an5}你好\\N第二行{\\b0}";
  assert.deepEqual(projectAssTextForNnk(raw), {
    text: "你好\n第二行", scope: "uniform", displayable: true, editable: true,
  });
  assert.equal(replaceAssTextFromNnk(raw, "早上好\n晚上好"), "{\\b1}{\\an5}早上好\\N晚上好{\\b0}");
  assert.equal(replaceAssTextFromNnk(raw, "你好\n第二行"), raw, "未修改的正文可逐字保留 ASS Text");
});

test("one valid static position stays hidden and survives whole-text or Style-tag edits", () => {
  const raw = "{\\an9\\pos(320.25,-10.5)\\fs40}字幕";
  assert.deepEqual(projectAssTextForNnk(raw), {
    text: "字幕", scope: "uniform", displayable: true, editable: true,
  });
  assert.deepEqual(uniformAssTextOverrides(raw), { an: "9", fs: "40" },
    "position is an Event coordinate, not a derived Style field");
  assert.deepEqual(parseSimpleAssStyleText(raw)?.position, {
    x: 320.25, y: -10.5, xRaw: "320.25", yRaw: "-10.5",
  });
  assert.equal(replaceAssTextFromNnk(raw, "新字幕"), "{\\an9\\pos(320.25,-10.5)\\fs40}新字幕");
  assert.equal(replaceAssTextStyleOverride(raw, "fontsize", 48), "{\\fs48}{\\an9\\pos(320.25,-10.5)}字幕");
  assert.equal(replaceAssTextPosition(raw, { x: 321.25, y: -9.5 }), "{\\an9\\pos(321.25,-9.5)\\fs40}字幕");
  assert.equal(replaceAssTextPosition("{\\an9}字幕", { x: 10, y: 20 }), "{\\pos(10,20)}{\\an9}字幕");
  assert.equal(replaceAssTextStyleOverride("字幕{\\pos(320.25,-10.5)}", "angle", 15),
    "{\\frz15}字幕{\\pos(320.25,-10.5)}",
    "an Event position after visible text remains intact when an unrelated whole-line rotation is edited");
  const spaced = "{ \\an9   \\pos(320.25,-10.5)  \\fs40 }字幕";
  assert.equal(replaceAssTextPosition(spaced, { x: 321.25, y: -9.5 }),
    "{ \\an9   \\pos(321.25,-9.5)  \\fs40 }字幕",
    "position writes preserve the exact whitespace and bytes of every neighboring tag");
  assert.equal(replaceAssTextPosition("{\\an9\\pos(320.25,-10.50)}字幕", { x: 320.25, y: -10.5 }),
    "{\\an9\\pos(320.25,-10.50)}字幕", "equal numeric positions keep their source precision");
});

test("malformed or repeated Event positions remain outside the safe projection", () => {
  for (const raw of ["{\\pos(1,)}字", "{\\pos(NaN,2)}字", "{\\pos(1,2)\\pos(3,4)}字", "{\\pos(1,2)}字{\\pos(3,4)}"]) {
    assert.equal(projectAssTextForNnk(raw).editable, false, raw);
    assert.equal(parseSimpleAssStyleText(raw), null, raw);
    assert.equal(replaceAssTextPosition(raw, { x: 5, y: 6 }), null, raw);
  }
  assert.deepEqual(parseSimpleAssStyleText("{\\pos(+3.2e1,-1.05E+1)}字")?.position, {
    x: 32, y: -10.5, xRaw: "+3.2e1", yRaw: "-1.05E+1",
  }, "valid float signs and exponents stay within the static-position subset");
});

test("scope follows visible formatting changes and unchanged ASS escapes stay verbatim", () => {
  const softBreakAndSpace = "{\\b1}甲\\n乙\\h丙{\\b0}";
  const clean = "甲\n乙\u00a0丙";
  assert.deepEqual(projectAssTextForNnk(softBreakAndSpace), {
    text: clean, scope: "uniform", displayable: true, editable: true,
  });
  assert.equal(replaceAssTextFromNnk(softBreakAndSpace, clean), softBreakAndSpace,
    "an unchanged clean body must not normalize ASS soft breaks or hard spaces");

  const redundantBold = "{\\b1}甲{\\b1}乙{\\b0}";
  assert.equal(projectAssTextForNnk(redundantBold).scope, "uniform",
    "repeating the active bold value does not create a local span");
  assert.equal(replaceAssTextFromNnk(redundantBold, "新正文"), "{\\b1}{\\b1}新正文{\\b0}",
    "a whole-Event edit retains internal override blocks");

  const midEventAlignment = "你{\\an5}好";
  assert.equal(projectAssTextForNnk(midEventAlignment).scope, "uniform",
    "alignment applies to the Event even when its override block is between visible characters");
  assert.equal(replaceAssTextFromNnk(midEventAlignment, "再见"), "{\\an5}再见",
    "a whole-Event edit retains an alignment tag found inside the visible body");
});

test("local Karaoke and mixed spans display clean text but reject whole-body replacement", () => {
  for (const raw of [
    "a{\\b1}bc{\\b0}d",
    "{\\k20}日{\\k30}本語",
    "一{\\i1}二{\\i0}三",
  ]) {
    const projection = projectAssTextForNnk(raw);
    assert.equal(projection.displayable, true);
    assert.equal(projection.editable, false);
    assert.equal(replaceAssTextFromNnk(raw, projection.text), raw,
      "an unchanged visible body is a safe no-op even when its span is read-only");
    assert.equal(replaceAssTextFromNnk(raw, "替换整句"), null);
  }
});

test("closed unknown or damaged blocks remain visible-only and drawing blocks are not projected", () => {
  const complex = projectAssTextForNnk("{\\t(0,100,\\clip(0,0,10,10)}未绑定损坏");
  assert.deepEqual(complex, { text: "未绑定损坏", scope: "unsupported", displayable: true, editable: false });
  assert.equal(replaceAssTextFromNnk("{\\vendor(1)}正文", "替换"), null);

  const drawing = projectAssTextForNnk("{\\p1}m 0 0 l 5 5{\\p0}正文");
  assert.equal(drawing.displayable, false);
  assert.equal(drawing.editable, false);
});

test("override tag names stay case-sensitive while explicit uppercase Karaoke remains local", () => {
  const mixedCaseBold = "{\\B1}a{\\b1}b";
  assert.deepEqual(projectAssTextForNnk(mixedCaseBold), {
    text: "ab", scope: "unsupported", displayable: true, editable: false,
  });
  assert.equal(replaceAssTextFromNnk(mixedCaseBold, "xy"), null,
    "an unknown uppercase tag must not be treated as supported lowercase bold");

  const uppercaseKaraoke = projectAssTextForNnk("{\\K20}日{\\K30}本");
  assert.deepEqual(uppercaseKaraoke, {
    text: "日本", scope: "local", displayable: true, editable: false,
  });
});

test("uniform validated static tags project as one row override and resolve over the parent Style", () => {
  const raw = "{\\fs40\\1c&H0000FF&\\1a&H40&\\bord2}星空";
  assert.deepEqual(projectAssTextForNnk(raw), {
    text: "星空", scope: "uniform", displayable: true, editable: true,
  });
  const overrides = uniformAssTextOverrides(raw);
  assert.deepEqual(overrides, { fs: "40", "1c": "&H0000FF&", "1a": "&H40&", bord: "2" });
  assert.deepEqual(applyAssTextOverrides({
    fontsize: "30", primarycolour: "&H00FFFFFF", outline: "1",
  }, overrides), {
    fontsize: "40", primarycolour: "&H400000FF", outline: "2",
  });

  const local = "{\\fs30}甲{\\fs40}乙";
  assert.equal(projectAssTextForNnk(local).editable, false);
  assert.equal(uniformAssTextOverrides(local), null);
  assert.equal(projectAssTextForNnk("{\\b700}字").scope, "unsupported");
});

test("one-property Text edits preserve other tags and clear only that property", () => {
  const raw = "{\\fs40\\1c&H0000FF&\\1a&H20&\\b1}星{\\b0}空";
  const sized = replaceAssTextStyleOverride(raw, "fontsize", 48);
  assert.equal(sized, "{\\fs48}{\\1c&H0000FF&\\1a&H20&\\b1}星{\\b0}空");
  const clearedColor = replaceAssTextStyleOverride(sized, "primarycolour", null);
  assert.equal(clearedColor, "{\\fs48}{\\b1}星{\\b0}空");
  assert.equal(projectAssTextForNnk(clearedColor).text, "星空");
  assert.equal(replaceAssTextStyleOverride("{\\vendor(1)}字", "fontsize", 48), null,
    "unknown source tags must block writes instead of being dropped");
});

test("whole-line alignment stays event-wide across glyphs and can be edited or cleared alone", () => {
  const raw = "甲{\\an9}乙";
  assert.deepEqual(projectAssTextForNnk(raw), {
    text: "甲乙", scope: "uniform", displayable: true, editable: true,
  });
  const overrides = uniformAssTextOverrides(raw);
  assert.deepEqual(overrides, { an: "9" });
  assert.equal(applyAssTextOverrides({ alignment: "2", fontsize: "30" }, overrides).alignment, "9");

  const withFont = "{\\fs40}甲{\\an9}乙";
  assert.equal(replaceAssTextStyleOverride(withFont, "alignment", 7), "{\\an7}{\\fs40}甲乙");
  assert.equal(replaceAssTextStyleOverride(withFont, "alignment", null), "{\\fs40}甲乙");
  assert.equal(uniformAssTextOverrides("甲{\\an7}乙{\\an7}丙")?.an, "7",
    "repeating the same event alignment does not create a glyph-local span");
  assert.equal(uniformAssTextOverrides("甲{\\an7}乙{\\an9}丙"), null,
    "conflicting event alignment values stay outside the supported editor subset");
});

test("static Z rotation is exposed only when it has one effective value across visible text", () => {
  const raw = "{\\fr15\\fs40}旋转";
  assert.deepEqual(projectAssTextForNnk(raw), {
    text: "旋转", scope: "uniform", displayable: true, editable: true,
  });
  const overrides = uniformAssTextOverrides(raw);
  assert.deepEqual(overrides, { frz: "15", fs: "40" });
  assert.equal(hasConflictingAssTextRotation(raw), false);
  assert.equal(applyAssTextOverrides({ angle: "0", fontsize: "30" }, overrides).angle, "15");
  assert.equal(replaceAssTextStyleOverride(raw, "angle", -22), "{\\frz-22}{\\fs40}旋转");
  assert.equal(replaceAssTextStyleOverride(raw, "angle", null), "{\\fs40}旋转");

  for (const [wholeLine, angle] of [["{\\frz.5}半度", "0.5"], ["{\\fr-.5}负半度", "-0.5"]]) {
    assert.equal(projectAssTextForNnk(wholeLine).scope, "uniform", wholeLine);
    assert.deepEqual(uniformAssTextOverrides(wholeLine), { frz: angle }, wholeLine);
    assert.equal(parseSimpleAssStyleText(wholeLine)?.staticOverrides?.frz, angle, wholeLine);
  }

  const rotationAfterBreak = "\\N{\\frz30}rotated";
  assert.equal(projectAssTextForNnk(rotationAfterBreak).scope, "unsupported");
  assert.equal(uniformAssTextOverrides(rotationAfterBreak), null);
  assert.equal(hasPostTextAssRotation(rotationAfterBreak), true);
  const rotationBeforeBreak = "{\\frz30}\\Nrotated";
  assert.equal(projectAssTextForNnk(rotationBeforeBreak).scope, "uniform");
  assert.deepEqual(uniformAssTextOverrides(rotationBeforeBreak), { frz: "30" });
  assert.equal(replaceAssTextStyleOverride(rotationBeforeBreak, "angle", 45), "{\\frz45}\\Nrotated");
  assert.equal(replaceAssTextStyleOverride(rotationBeforeBreak, "angle", null), "\\Nrotated");

  const repeatedAlias = "{\\fr15}甲{\\frz15}乙";
  assert.equal(projectAssTextForNnk(repeatedAlias).scope, "unsupported");
  assert.equal(uniformAssTextOverrides(repeatedAlias), null);
  assert.equal(hasPostTextAssRotation(repeatedAlias), true);

  const middle = "AAA{\\frz45} BBB";
  assert.equal(projectAssTextForNnk(middle).scope, "unsupported");
  assert.equal(uniformAssTextOverrides(middle), null);
  assert.equal(parseSimpleAssStyleText(middle)?.staticOverrides, null);
  assert.equal(hasConflictingAssTextRotation(middle), true);

  const inheritedRotation = { inheritedAngle: 45 };
  assert.equal(projectAssTextForNnk(middle, inheritedRotation).scope, "unsupported");
  assert.equal(projectAssTextForNnk(middle, inheritedRotation).editable, false);
  assert.equal(uniformAssTextOverrides(middle, inheritedRotation), null);
  assert.equal(parseSimpleAssStyleText(middle, inheritedRotation)?.staticOverrides, null);
  assert.equal(hasConflictingAssTextRotation(middle, inheritedRotation), false,
    "matching glyph angles still do not make a post-text tag whole-line");
  assert.equal(hasPostTextAssRotation(middle), true);
  assert.equal(replaceAssTextFromNnk(middle, "AAA BBB!", inheritedRotation), null);
  assert.equal(replaceAssTextStyleOverride(middle, "angle", 15, inheritedRotation), null);

  const conflicting = "{\\fr15}甲{\\frz16}乙";
  assert.equal(projectAssTextForNnk(conflicting).scope, "unsupported");
  assert.equal(uniformAssTextOverrides(conflicting), null);
  assert.equal(hasPostTextAssRotation(conflicting), true);

  const suffix = "AAA BBB{\\frz45}";
  assert.equal(projectAssTextForNnk(suffix).scope, "unsupported");
  assert.equal(uniformAssTextOverrides(suffix), null);
  assert.equal(parseSimpleAssStyleText(suffix)?.staticOverrides, null);
  assert.equal(hasPostTextAssRotation(suffix), true);
  assert.equal(replaceAssTextFromNnk(suffix, "AAA BBB!"), null);
  assert.equal(replaceAssTextStyleOverride(suffix, "angle", null), null,
    "the unsupported suffix stays in its original Event for Aeg");
  assert.equal(replaceAssTextStyleOverride(suffix, "angle", 15), null);

  const activeAndTrailing = "{\\frz30}AAA BBB{\\frz45}";
  assert.equal(projectAssTextForNnk(activeAndTrailing).scope, "unsupported");
  assert.equal(uniformAssTextOverrides(activeAndTrailing), null);
  assert.equal(replaceAssTextStyleOverride(activeAndTrailing, "angle", null), null);
  for (const rawUnsupported of [
    "{\\frx15}三维 X", "{\\fry15}三维 Y", "{\\org(10,20)}原点", "{\\t(0,100,\\frz15)}动画",
  ]) {
    assert.equal(projectAssTextForNnk(rawUnsupported).scope, "unsupported", rawUnsupported);
  }
});

test("an unmatched opening brace follows Aeg plain-text behavior", () => {
  const malformed = "{\\b1损坏";
  assert.deepEqual(projectAssTextForNnk(malformed), {
    text: malformed, scope: "plain", displayable: true, editable: true,
  });
  assert.equal(replaceAssTextFromNnk(malformed, "修正后的正文"), "修正后的正文");
});

test("clean and raw selections map across override blocks and ASS line breaks", () => {
  const raw = "{\\b1}你好\\N第二行{\\b0}";
  assert.deepEqual(assTextSelectionForNnk(raw, 1, 4), {
    start: raw.indexOf("好"), end: raw.indexOf("第") + 1,
  });
  const rawSelection = { start: raw.indexOf("第"), end: raw.indexOf("行") + 1 };
  assert.deepEqual(nnkTextSelectionForAss(raw, rawSelection.start, rawSelection.end), { start: 3, end: 6 });
});
