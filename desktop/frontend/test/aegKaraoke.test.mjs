import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".") || /\.[a-z0-9]+$/i.test(specifier)) throw error;
      for (const extension of [".ts", ".tsx", ".js"]) {
        const url = new URL(`${specifier}${extension}`, context.parentURL);
        if (existsSync(fileURLToPath(url))) return nextResolve(url.href, context);
      }
      throw error;
    }
  },
});

const karaoke = await import("../src/aeg-editor/aegKaraoke.ts");
const { automationInput } = await import("../src/aeg-editor/aegAutomation.ts");
const { importAssDocument } = await import("../src/subtitles/sharedDocument.ts");

test("无显式 K 的 ASS 文本创建未提交的 Unicode 音节建议", () => {
  const originalText = "猫😀";
  const draft = karaoke.createAegKaraokeDraft(originalText, 1, 4);

  assert.deepEqual(draft.syllables.map(syllable => syllable.text), ["猫", "😀"]);
  assert.deepEqual(draft.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [1, 2.5], [2.5, 4],
  ]);
  assert.equal(karaoke.serializeAegKaraokeDraft(draft), "{\\k150}猫{\\k150}😀");
  assert.equal(originalText, "猫😀", "opening Karaoke does not write the suggestion into the ASS text");

  const shortWindow = karaoke.createAegKaraokeDraft("ABCDEFG", 1, 1.1);
  const committed = karaoke.serializeAegKaraokeDraft(shortWindow);
  const reloaded = karaoke.createAegKaraokeDraft(committed, 1, 1.1);
  assert.equal(reloaded.syllables.at(-1).endTime, 1.1,
    "rounding absolute boundaries preserves the exact centisecond line end across seven syllables");
});

test("原文词时间锚定字符边界；缺少可靠词时间时整句均分", () => {
  const anchored = karaoke.createAegKaraokeDraft("明日晴れ", 1, 5, [
    { word: "明日", start: 1, end: 2 },
    { word: "晴れ", start: 4, end: 4.5 },
  ]);
  assert.deepEqual(anchored.syllables.map(({ text, startTime, endTime }) => [text, startTime, endTime]), [
    ["明", 1, 1.5], ["日", 1.5, 2], ["", 2, 4],
    ["晴", 4, 4.25], ["れ", 4.25, 4.5], ["", 4.5, 5],
  ]);

  const nonUniform = karaoke.createAegKaraokeDraft("ABCDEFG", 1, 1.9, [
    { word: "AB", start: 1, end: 1.03 },
    { word: "CDEFG", start: 1.7, end: 1.9 },
  ]);
  const reloaded = karaoke.createAegKaraokeDraft(karaoke.serializeAegKaraokeDraft(nonUniform), 1, 1.9);
  assert.equal(reloaded.syllables.find(syllable => syllable.text === "C")?.startTime, 1.7,
    "cumulative centisecond durations preserve a later nonuniform word anchor");

  const unreliable = karaoke.createAegKaraokeDraft("明日晴れ", 1, 5, [
    { word: "明日", start: 1, end: 2 },
    { word: "晴", start: 4, end: 4.5 },
  ]);
  assert.deepEqual(unreliable.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [1, 2], [2, 3], [3, 4], [4, 5],
  ], "a word sequence that does not cover the original text is not used as an anchor");

  for (const invalidWords of [
    [{ word: "明日", start: 1, end: 2 }, { word: "晴れ", start: 4, end: 3 }],
    [{ word: "明日", start: 1, end: 3 }, { word: "晴れ", start: 2.5, end: 4 }],
  ]) {
    const fallback = karaoke.createAegKaraokeDraft("明日晴れ", 1, 5, invalidWords);
    assert.deepEqual(fallback.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
      [1, 2], [2, 3], [3, 4], [4, 5],
    ], "reversed or overlapping source word times fall back to sentence timing");
  }

  const leadingSpace = karaoke.createAegKaraokeDraft("{\\i1} 猫", 0, 1);
  assert.deepEqual(leadingSpace.syllables.map(syllable => syllable.text), [" ", "猫"]);
  assert.equal(karaoke.serializeAegKaraokeDraft(leadingSpace), "{\\k50}{\\i1} {\\k50}猫",
    "a leading whitespace unit keeps both its ASS formatting and exact text");
});

test("无词时间时按 CJK 字符、英语词、连续空格和邻接标点生成等时建议", () => {
  const draft = karaoke.createAegKaraokeDraft("星が  stay gold!", 2, 8);

  assert.deepEqual(draft.syllables.map(syllable => syllable.text), ["星", "が", "  ", "stay", " ", "gold!"]);
  assert.deepEqual(draft.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [7, 8],
  ], "the fallback divides the line span evenly across the text units");
  assert.equal(draft.syllables.map(syllable => syllable.text).join(""), "星が  stay gold!",
    "fallback segmentation preserves every character and the exact whitespace");
  assert.equal(karaoke.serializeAegKaraokeDraft(draft),
    "{\\k100}星{\\k100}が{\\k100}  {\\k100}stay{\\k100} {\\k100}gold!");

  const nonAscii = karaoke.createAegKaraokeDraft("café東京かな。", 0, 7);
  assert.deepEqual(nonAscii.syllables.map(syllable => syllable.text), ["café", "東", "京", "か", "な。"],
    "Latin letters with diacritics stay grouped while Japanese characters remain individually timed");

  const joinedWords = karaoke.createAegKaraokeDraft("don't re-enter l’amour", 0, 3);
  assert.deepEqual(joinedWords.syllables.map(syllable => syllable.text), ["don't", " ", "re-enter", " ", "l’amour"],
    "English apostrophes and hyphens join word units before general punctuation attachment");
});

test("同一文本偏移保留多条边界，空音节时长按原生解析规则回载", () => {
  const original = karaoke.createAegKaraokeDraft("{\\k100}AB", 0, 1);
  const oneSplit = karaoke.splitAegKaraokeSyllable(original, 0, 1);
  const repeatedSplit = karaoke.splitAegKaraokeSyllable(oneSplit, 1, 0);
  const insertedEmpty = karaoke.insertAegKaraokeEmptySyllable(oneSplit, 1);

  assert.deepEqual(repeatedSplit.syllables.map(syllable => syllable.text), ["A", "", "B"]);
  assert.deepEqual(repeatedSplit.syllables.slice(0, -1).map(syllable => syllable.endTime), [.5, .5],
    "two adjacent boundary objects can occupy the same text offset and time");
  assert.deepEqual(insertedEmpty.syllables.map(syllable => syllable.text), ["A", "", "B"],
    "the explicit empty-gap action inserts one independently addressable zero-duration boundary");
  assert.equal(karaoke.serializeAegKaraokeDraft(repeatedSplit), "{\\k50}A{\\k0}{\\k50}B");
  assert.deepEqual(karaoke.createAegKaraokeDraft(karaoke.serializeAegKaraokeDraft(repeatedSplit), 0, 1)
    .syllables.map(syllable => syllable.text), ["A", "B"],
  "a zero-duration empty interior syllable is omitted by the native-compatible parser on reload");

  const positiveEmpty = karaoke.createAegKaraokeDraft("{\\k20}A{\\k25}{\\k35}B", 0, .8);
  assert.deepEqual(positiveEmpty.syllables.map(({ text, startTime, endTime }) => [text, startTime, endTime]), [
    ["A", 0, .2], ["", .2, .45], ["B", .45, .8],
  ], "an empty syllable with positive duration is retained on load");
  const roundTrip = karaoke.createAegKaraokeDraft(karaoke.serializeAegKaraokeDraft(positiveEmpty), 0, .8);
  assert.deepEqual(roundTrip.syllables.map(({ text, startTime, endTime }) => [text, startTime, endTime]),
    positiveEmpty.syllables.map(({ text, startTime, endTime }) => [text, startTime, endTime]));

  const firstMerge = karaoke.mergeAegKaraokeSyllable(repeatedSplit, 1);
  assert.deepEqual(firstMerge.syllables.map(syllable => syllable.text), ["A", "B"],
    "merging one of two same-offset boundaries retains the other boundary");
  const secondMerge = karaoke.mergeAegKaraokeSyllable(firstMerge, 1);
  assert.deepEqual(secondMerge.syllables.map(syllable => syllable.text), ["AB"]);
});

test("已有 \\k、\\K、\\kf、\\ko 保持各自音节时长，提交沿用 Aeg 的大写 K 规范化", () => {
  const originalText = "{\\i1\\k20}歌{\\K35}う{\\kf15}よ{\\ko5}!";
  const draft = karaoke.createAegKaraokeDraft(originalText, 1, 3);

  assert.equal(draft.hasExplicitK, true);
  assert.deepEqual(draft.syllables.map(syllable => syllable.text), ["歌", "う", "よ", "!"]);
  assert.deepEqual(draft.syllables.map(syllable => syllable.tagType), ["\\k", "\\kf", "\\kf", "\\ko"]);
  assert.deepEqual(draft.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [1, 1.2], [1.2, 1.55], [1.55, 1.7], [1.7, 1.75],
  ]);
  assert.equal(karaoke.serializeAegKaraokeDraft(draft), "{\\k20}{\\i1}歌{\\kf35}う{\\kf15}よ{\\ko5}!");
  assert.equal(originalText, "{\\i1\\k20}歌{\\K35}う{\\kf15}よ{\\ko5}!",
    "loading parsed syllables leaves the saved ASS text untouched");

  const spacedTags = karaoke.createAegKaraokeDraft("{\\k 20}歌{\\kf35 }詞", 0, 1);
  assert.equal(spacedTags.hasExplicitK, true, "Aeg accepts whitespace around K tag parameters");
  assert.equal(karaoke.serializeAegKaraokeDraft(spacedTags), "{\\k20}歌{\\kf35}詞");

  const signedTags = karaoke.createAegKaraokeDraft("{\\k(+20)}歌{\\kf+35}詞", 0, 1);
  assert.equal(signedTags.hasExplicitK, true, "Aeg accepts parenthesized and explicitly positive K parameters");
  assert.deepEqual(signedTags.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [0, 0.2], [0.2, 0.55],
  ]);
  assert.equal(karaoke.serializeAegKaraokeDraft(signedTags), "{\\k20}歌{\\kf35}詞");

  const leadingSpace = karaoke.createAegKaraokeDraft("{\\k100} AB", 0, 1);
  assert.equal(leadingSpace.syllables[0].text, " AB",
    "existing K syllables retain leading whitespace in their displayed text offsets");
  assert.deepEqual(karaoke.aegKaraokeStripGlyphs(leadingSpace.syllables[0].text), [" ", "A", "B"]);
  const splitAfterA = karaoke.splitAegKaraokeSyllable(leadingSpace, 0, 2);
  assert.deepEqual(splitAfterA.syllables.map(syllable => syllable.text), [" A", "B"],
    "the displayed gap after A maps to the same ASS character offset after its leading space");
  assert.equal(karaoke.serializeAegKaraokeDraft(splitAfterA), "{\\k67} A{\\k33}B");
  assert.deepEqual(karaoke.createAegKaraokeDraft(karaoke.serializeAegKaraokeDraft(splitAfterA), 0, 1)
    .syllables.map(syllable => syllable.text), [" A", "B"],
  "leading whitespace remains on the same side of a split after serialize and reload");

  const zeroDurationWhitespace = karaoke.createAegKaraokeDraft("{\\k0} {\\k100}A", 0, 1);
  assert.deepEqual(zeroDurationWhitespace.syllables.map(syllable => syllable.text), [" ", "A"],
    "the native parser keeps a zero-duration syllable whose text contains whitespace");
});

test("Lead 调整按 Aeg SetLineTimes 裁剪音节且保留已有内部分界", () => {
  const original = karaoke.createAegKaraokeDraft("{\\k100}甲{\\k100}乙{\\k100}丙", .5, 1.5);
  const leadOut = karaoke.setAegKaraokeLineTimes(original, .5, 1.85);
  assert.deepEqual(leadOut.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [.5, 1.5], [1.5, 1.85], [1.85, 1.85],
  ], "an overlong final syllable becomes empty and the preceding syllable ends at the new line boundary");
  assert.equal(karaoke.serializeAegKaraokeDraft(leadOut), "{\\k100}甲{\\k35}乙{\\k0}丙");
  assert.deepEqual(original.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [.5, 1.5], [1.5, 2.5], [2.5, 3.5],
  ], "editing a Lead draft does not mutate the saved K proposal");

  const leadIn = karaoke.setAegKaraokeLineTimes(
    karaoke.createAegKaraokeDraft("{\\k20}甲{\\kf80}乙", .5, 1.5), .4, 1.5);
  assert.deepEqual(leadIn.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [.4, .7], [.7, 1.5],
  ], "extending Lead-in moves only the outer boundary and preserves the internal split");
});

test("Karaoke 分音、音节边界移动和合并保留 ASS 原文", () => {
  const oneSyllable = karaoke.createAegKaraokeDraft("{\\k20}歌詞", 0, 1);
  const split = karaoke.splitAegKaraokeSyllable(oneSyllable, 0, 1);
  assert.deepEqual(split.syllables.map(syllable => syllable.text), ["歌", "詞"]);
  assert.equal(karaoke.serializeAegKaraokeDraft(split), "{\\k10}歌{\\k10}詞",
    "splitting divides the old duration by UTF-8 character size as Aeg does");

  const movedTrailingFormat = karaoke.splitAegKaraokeSyllable(
    karaoke.createAegKaraokeDraft("{\\k20}歌{\\i0}", 0, 1), 0, 0);
  assert.equal(karaoke.serializeAegKaraokeDraft(movedTrailingFormat), "{\\k0}{\\k20}歌{\\i0}",
    "format tags at the split boundary move with the new syllable");

  const byteWeighted = karaoke.splitAegKaraokeSyllable(
    karaoke.createAegKaraokeDraft("{\\k20}a猫", 0, 1), 0, 1);
  assert.equal(karaoke.serializeAegKaraokeDraft(byteWeighted), "{\\k5}a{\\k15}猫",
    "duration allocation follows the native UTF-8 character weights");

  const twoSyllables = karaoke.createAegKaraokeDraft("{\\k20}歌{\\kf80}詞", 0, 1);
  const moved = karaoke.moveAegKaraokeBoundary(twoSyllables, 0, 0.347);
  assert.deepEqual(moved.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [0, 0.35], [0.35, 1],
  ], "the marker stays ordered and snaps to Aeg's centisecond timing grid");
  const merged = karaoke.mergeAegKaraokeSyllable(moved, 1);
  assert.deepEqual(merged.syllables.map(syllable => syllable.text), ["歌詞"]);
  assert.equal(karaoke.serializeAegKaraokeDraft(merged), "{\\k100}歌詞");

  const shiftedFollowing = karaoke.moveAegKaraokeBoundary(
    karaoke.createAegKaraokeDraft("{\\k20}歌{\\k30}詞{\\k50}よ", 0, 1), 0, 0.3, true);
  assert.deepEqual(shiftedFollowing.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [0, 0.3], [0.3, 0.6], [0.6, 1],
  ], "Ctrl-dragging a marker moves later markers with it");

  const escapedBreak = karaoke.splitAegKaraokeSyllable(
    karaoke.createAegKaraokeDraft("{\\k50}歌\\N詞", 0, 1), 0, 2);
  assert.equal(karaoke.serializeAegKaraokeDraft(escapedBreak), "{\\k31}歌\\N{\\k19}詞",
    "ASS hard breaks stay atomic when a split is placed around them");
  assert.deepEqual(karaoke.aegKaraokeGlyphs("歌\\N詞"), ["歌", "\\N", "詞"]);

  const splitAtStart = karaoke.splitAegKaraokeSyllable(
    karaoke.createAegKaraokeDraft("{\\k50}歌詞", 0, 1), 0, 0);
  const splitAtEnd = karaoke.splitAegKaraokeSyllable(
    karaoke.createAegKaraokeDraft("{\\k50}歌詞", 0, 1), 0, 2);
  assert.deepEqual(splitAtStart.syllables.map(({ text, startTime, endTime }) => [text, startTime, endTime]), [
    ["", 0, 0], ["歌詞", 0, 0.5],
  ], "splitting at the first character creates an empty leading syllable like Aeg");
  assert.deepEqual(splitAtEnd.syllables.map(({ text, startTime, endTime }) => [text, startTime, endTime]), [
    ["歌詞", 0, 0.5], ["", 0.5, 0.5],
  ], "splitting after the last character creates an empty trailing syllable like Aeg");

  const combiningText = "e\u0301X";
  assert.deepEqual(karaoke.aegKaraokeGlyphs(combiningText), ["e\u0301", "X"],
    "combining marks stay with their Unicode base grapheme");
  assert.equal(karaoke.serializeAegKaraokeDraft(karaoke.splitAegKaraokeSyllable(
    karaoke.createAegKaraokeDraft("{\\k20}e\u0301X", 0, 1), 0, 1)), "{\\k15}e\u0301{\\k5}X");
});

test("显式提交只写活动可编辑 Event，并在写入前记录单个撤销快照", () => {
  const document = importAssDocument("[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    + "Dialogue: 0,0:00:00.00,0:00:03.00,Default,原文,0,0,0,,原句\n"
    + "Dialogue: 0,0:00:01.00,0:00:02.00,Default,译文,0,0,0,,译句\n");
  const [original, translation] = document.events;
  const snapshots = [];
  const nextText = "{\\kf100}新句";
  const result = karaoke.commitAegKaraokeText(document, original.id, original.id, true, nextText,
    () => snapshots.push(structuredClone(document)));

  assert.equal(result.ok, true);
  assert.deepEqual(result.changes.map(event => event.id), [original.id]);
  assert.equal(snapshots.length, 1, "the history snapshot is taken before the Event mutation");
  assert.equal(snapshots[0].events[0].text, "原句");
  assert.equal(original.text, nextText);
  assert.equal(translation.text, "译句", "a selected translation Event cannot be overwritten by the active original proposal");

  const rejected = karaoke.commitAegKaraokeText(document, original.id, translation.id, true, "错写", () => snapshots.push(document));
  const readOnly = karaoke.commitAegKaraokeText(document, translation.id, translation.id, false, "只读", () => snapshots.push(document));
  assert.equal(rejected.ok, false, "a stale proposal cannot write after text focus moves to another Event");
  assert.equal(readOnly.ok, false, "read-only source references cannot become write targets");
  assert.equal(snapshots.length, 1, "rejected or read-only submissions do not add an Undo entry");
  assert.equal(translation.text, "译句");
});

test("译文没有可复用的原文词时间时按自己的句子时间初始化", () => {
  const draft = karaoke.createAegKaraokeDraft("译文", 8, 10);
  assert.deepEqual(draft.syllables.map(({ startTime, endTime }) => [startTime, endTime]), [
    [8, 9], [9, 10],
  ]);
  assert.equal(draft.hasExplicitK, false);
});

test("Automation 只读取文档中已提交的 Karaoke 标签", () => {
  const document = importAssDocument("[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    + "Dialogue: 0,0:00:01.00,0:00:03.00,Default,原文,0,0,0,,猫😀\n");
  const [event] = document.events;
  const grid = { selectedEventIDs: new Set([event.id]), activeEventID: event.id };
  const draft = karaoke.createAegKaraokeDraft(event.text, 1, 3);

  const beforeSubmission = automationInput(document, grid);
  assert.equal(beforeSubmission.lines.find(row => row._nnk_id === event.id).text, "猫😀",
    "a local editing proposal is not part of the document passed to Automation or Templater");

  const submittedText = karaoke.serializeAegKaraokeDraft(draft);
  const committed = karaoke.commitAegKaraokeText(document, event.id, event.id, true, submittedText, () => {});
  assert.equal(committed.ok, true);
  const afterSubmission = automationInput(document, grid);
  assert.equal(afterSubmission.lines.find(row => row._nnk_id === event.id).text, submittedText,
    "the shared Automation/Templater input observes the ASS text after explicit submission");
});
