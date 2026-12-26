import assert from "node:assert/strict";
import test from "node:test";
import {
  getAegAssCallTip, highlightAegAssText, isAegKaraokeTemplateLine,
} from "../src/aeg-editor/lib/aegAssSyntax.ts";

function styled(text, templateLine = false) {
  return highlightAegAssText(text, templateLine).ranges.map(range => ({
    type: range.type,
    text: text.slice(range.start, range.end),
  }));
}

function callTip(text, cursor, templateLine = false) {
  const { tokens } = highlightAegAssText(text, templateLine);
  return getAegAssCallTip(tokens, text, cursor);
}

test("Aeg 3.4.2 syntax styles ordinary text, hard breaks, and closed override tags", () => {
  assert.deepEqual(styled("Hi\\Nthere\\n\\h\\H{\\b1}bold{\\unknown x}"), [
    { type: "normal", text: "Hi" },
    { type: "line-break", text: "\\N" },
    { type: "normal", text: "there" },
    { type: "line-break", text: "\\n\\h" },
    { type: "normal", text: "\\H" },
    { type: "override", text: "{" },
    { type: "punctuation", text: "\\" },
    { type: "tag", text: "b" },
    { type: "parameter", text: "1" },
    { type: "override", text: "}" },
    { type: "normal", text: "bold" },
    { type: "override", text: "{" },
    { type: "punctuation", text: "\\" },
    { type: "tag", text: "unknown" },
    { type: "normal", text: " " },
    { type: "parameter", text: "x" },
    { type: "override", text: "}" },
  ]);
});

test("Aeg 3.4.2 styles override comments, drawing ranges, and error boundaries", () => {
  assert.deepEqual(styled("abc{def}ghi"), [
    { type: "normal", text: "abc" },
    { type: "override", text: "{" },
    { type: "comment", text: "def" },
    { type: "override", text: "}" },
    { type: "normal", text: "ghi" },
  ]);
  assert.deepEqual(styled("{\\p1}m 10 10{\\p0}done"), [
    { type: "override", text: "{" },
    { type: "punctuation", text: "\\" },
    { type: "tag", text: "p" },
    { type: "parameter", text: "1" },
    { type: "override", text: "}" },
    { type: "drawing", text: "m 10 10" },
    { type: "override", text: "{" },
    { type: "punctuation", text: "\\" },
    { type: "tag", text: "p" },
    { type: "parameter", text: "0" },
    { type: "override", text: "}" },
    { type: "normal", text: "done" },
  ]);
  assert.deepEqual(styled("{{}}"), [
    { type: "override", text: "{" },
    { type: "error", text: "{" },
    { type: "override", text: "}" },
    { type: "normal", text: "}" },
  ]);
  assert.deepEqual(styled("{\\b1"), [{ type: "normal", text: "{\\b1" }]);
});

test("Aeg 3.4.2 Karaoke templates and variables only receive template styles on template lines", () => {
  assert.equal(isAegKaraokeTemplateLine("Comment", "template syl"), true);
  assert.equal(isAegKaraokeTemplateLine("comment", "Template"), true);
  assert.equal(isAegKaraokeTemplateLine("Comment", " template"), false);
  assert.equal(isAegKaraokeTemplateLine("Dialogue", "template"), false);
  assert.deepEqual(styled("{\\pos(!x + 1!, $y)}!$name!", true), [
    { type: "override", text: "{" },
    { type: "punctuation", text: "\\" },
    { type: "tag", text: "pos" },
    { type: "punctuation", text: "(" },
    { type: "karaoke-template", text: "!x + 1!" },
    { type: "punctuation", text: "," },
    { type: "normal", text: " " },
    { type: "karaoke-variable", text: "$y" },
    { type: "punctuation", text: ")" },
    { type: "override", text: "}" },
    { type: "karaoke-template", text: "!$name!" },
  ]);
  assert.deepEqual(styled("!$name!", false), [{ type: "normal", text: "!$name!" }]);
});

test("Aeg 3.4.2 call tips follow the tag and current parameter with its overload", () => {
  assert.deepEqual(callTip("{\\b1}hello", 3), {
    text: "\\bWeight", tagStart: 2, highlightStart: 2, highlightEnd: 8,
  });
  assert.deepEqual(callTip("{\\pos(100,100)}hello", 3), {
    text: "\\pos(X,Y)", tagStart: 2, highlightStart: 5, highlightEnd: 6,
  });
  assert.deepEqual(callTip("{\\pos(100,100)}hello", 10), {
    text: "\\pos(X,Y)", tagStart: 2, highlightStart: 7, highlightEnd: 8,
  });
  assert.deepEqual(callTip("{\\clip(1, m)}", 3), {
    text: "\\clip(Scale,Command)", tagStart: 2, highlightStart: 6, highlightEnd: 11,
  });
  assert.deepEqual(callTip("{\\clip(m)}", 3), {
    text: "\\clip(Command)", tagStart: 2, highlightStart: 6, highlightEnd: 13,
  });
});

test("Aeg 3.4.2 call tips hide outside known tag ranges and preserve UTF-16 caret offsets", () => {
  assert.equal(callTip("hello", 2), null);
  assert.equal(callTip("{\\b1}hello", 6), null);
  assert.equal(callTip("{\\pos(1,2", 4), null, "unclosed override tags are normalized to plain text");
  assert.equal(callTip("{\\foo(1,2)}", 3), null);
  assert.equal(callTip("{\\toolong(1)}", 3), null);
  assert.equal(callTip("{\\pos(1,2,3)}", 15), null);

  const text = "😀{\\pos(100,100)}";
  const tip = callTip(text, text.indexOf("100") + 5);
  assert.deepEqual(tip, {
    text: "\\pos(X,Y)", tagStart: 4, highlightStart: 7, highlightEnd: 8,
  });
});

test("ASS highlighting is a lossless projection, including unknown tags, drawings, and Unicode", () => {
  const text = "字幕😀{\\futureTag(foo)}{\\p1}m 0 0{\\p0}tail{\\unclosed";
  const { ranges } = highlightAegAssText(text);
  assert.equal(ranges.map(range => text.slice(range.start, range.end)).join(""), text);
  assert.ok(ranges.some(range => range.type === "drawing" && text.slice(range.start, range.end) === "m 0 0"));
  assert.ok(ranges.some(range => range.type === "normal" && text.slice(range.start, range.end) === "tail{\\unclosed"));
});
