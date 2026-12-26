import assert from "node:assert/strict";
import test from "node:test";

import { exportAssDocument, importAssDocument } from "../src/subtitles/sharedDocument.ts";
import { createAegGridState } from "../src/aeg-editor/aegGrid.ts";
import {
  AegFindReplacePatternError, createAegFindReplaceWorkflow, getAegFindReplaceErrorFeedback,
  registerAegFindReplaceCommands,
} from "../src/aeg-editor/aegFindReplace.ts";

function memoryStorage() {
  const values = new Map();
  return {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
  };
}

function documentWithEvents(texts) {
  return importAssDocument(`[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${texts.map((text, index) =>
    `Dialogue: 0,0:00:0${index + 1}.00,0:00:0${index + 2}.00,Default,,0,0,0,,${text}`).join("\n")}\n`);
}

function options(overrides = {}) {
  return {
    find: "needle", replace: "replacement", field: "text", limitTo: "all",
    matchCase: false, useRegex: false, ignoreComments: false, skipTags: false,
    ...overrides,
  };
}

test("Find Next walks ASS Event order, wraps, selects the raw Text match, and does not rewrite ASS", () => {
  const document = importAssDocument(`[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an8}第一行{\\unknown(保留)}\nDialogue: 0,0:00:02.00,0:00:03.00,Default,,0,0,0,,第二行\n`);
  const [first, second] = document.events;
  const grid = createAegGridState(document);
  grid.activeEventID = second.id;
  grid.selectedEventIDs = new Set([second.id]);
  const originalAss = exportAssDocument(document);
  const workflow = createAegFindReplaceWorkflow(memoryStorage());

  const result = workflow.execute("find", {
    find: "第一行", replace: "", field: "text", limitTo: "all",
    matchCase: false, useRegex: false, ignoreComments: false, skipTags: true,
  }, { document, grid, textSelection: { start: 0, end: 0 } }, "find-next");

  assert.equal(result.activeEventID, first.id, "search wraps from the final ASS Event to the first");
  assert.deepEqual(result.selectedEventIDs, new Set([first.id]));
  assert.deepEqual(result.textSelection, { eventID: first.id, start: 6, end: 9 },
    "the selected range points into raw ASS Text after the override block");
  assert.equal(exportAssDocument(document), originalAss, "a query does not normalize or otherwise rewrite ASS data");
});

test("Find Next starts after the active raw Text selection and preserves a multi-row selection", () => {
  const document = documentWithEvents(["needle first needle", "needle second"]);
  const [first, second] = document.events;
  const grid = createAegGridState(document);
  grid.activeEventID = first.id;
  grid.selectionAnchorEventID = first.id;
  grid.selectedEventIDs = new Set([first.id, second.id]);
  const workflow = createAegFindReplaceWorkflow(memoryStorage());

  const result = workflow.execute("find", options({ limitTo: "selected" }),
    { document, grid, textSelection: { start: 0, end: 6 } }, "find-next");

  assert.equal(result.activeEventID, first.id);
  assert.deepEqual(result.textSelection, { eventID: first.id, start: 13, end: 19 });
  assert.deepEqual(result.selectedEventIDs, new Set([first.id, second.id]));
});

test("Replace Next replaces only an exact selected Text match and continues from the inserted text", () => {
  const document = documentWithEvents(["needle first needle", "needle second"]);
  const [first] = document.events;
  const grid = createAegGridState(document);
  grid.activeEventID = first.id;
  grid.selectedEventIDs = new Set([first.id]);
  let historyBoundaries = 0;

  const result = createAegFindReplaceWorkflow(memoryStorage()).execute("replace", options(),
    { document, grid, textSelection: { start: 0, end: 6 }, beforeEdit: () => { historyBoundaries += 1; } }, "replace-next");

  assert.equal(result.changed, true);
  assert.equal(result.count, 1);
  assert.equal(historyBoundaries, 1);
  assert.equal(first.text, "replacement first needle");
  assert.deepEqual(result.textSelection, { eventID: first.id, start: 18, end: 24 });
});

test("non-Text Find Next starts at the next ASS Event", () => {
  const document = documentWithEvents(["first", "second"]);
  const [first, second] = document.events;
  const grid = createAegGridState(document);
  grid.activeEventID = first.id;

  const result = createAegFindReplaceWorkflow(memoryStorage()).execute("find",
    options({ find: "Default", field: "style" }), { document, grid }, "find-next");

  assert.equal(result.activeEventID, second.id);
});

test("Ignore Comments excludes Comment Events and Actor searches the actual ASS Name field", () => {
  const document = importAssDocument(`[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nComment: 0,0:00:01.00,0:00:02.00,Default,CommentActor,0,0,0,,needle\nDialogue: 0,0:00:02.00,0:00:03.00,Default,Speaker,0,0,0,fx,dialogue\n`);
  const [comment, dialogue] = document.events;
  const grid = createAegGridState(document);
  grid.activeEventID = dialogue.id;
  const workflow = createAegFindReplaceWorkflow(memoryStorage());
  const missed = workflow.execute("find", options({ ignoreComments: true }),
    { document, grid, textSelection: { start: 0, end: 0 } }, "find-next");
  assert.match(missed.message, /未找到/);

  const actor = workflow.execute("find", options({ find: "Speaker", field: "actor" }),
    { document, grid }, "find-next");
  assert.equal(actor.activeEventID, dialogue.id, "Find Next cycles through and returns to the active Event in a non-Text field");
  assert.equal(comment.kind, "Comment");
});

test("metadata Replace Next selects a later Event before replacing it", () => {
  const document = documentWithEvents(["first", "second"]);
  const [first, second] = document.events;
  first.fields.style = "Main";
  second.fields.style = "Default";
  const grid = createAegGridState(document);
  grid.activeEventID = first.id;
  grid.selectedEventIDs = new Set([first.id]);
  const workflow = createAegFindReplaceWorkflow(memoryStorage());
  const context = { document, grid };
  const search = options({ find: "Default", replace: "Sign", field: "style" });

  const found = workflow.execute("replace", search, context, "replace-next");
  assert.equal(first.fields.style, "Main");
  assert.equal(second.fields.style, "Default", "the later metadata match is only selected on the first press");
  assert.equal(found.changed, false);
  assert.equal(found.activeEventID, second.id);

  workflow.selectResult(context, found);
  const replaced = workflow.execute("replace", search, context, "replace-next");
  assert.equal(second.fields.style, "Sign", "the next press replaces the now-active metadata match");
  assert.equal(replaced.changed, true);
});

test("Replace All changes visible selected rows in one shared history boundary and keeps raw tags", () => {
  const document = documentWithEvents(["{\\an8}needle needle{\\unknown(keep)}", "needle outside"]);
  const [first, second] = document.events;
  const grid = createAegGridState(document);
  grid.activeEventID = first.id;
  grid.selectedEventIDs = new Set([first.id]);
  let historyBoundaries = 0;
  const originalAss = exportAssDocument(document);
  const workflow = createAegFindReplaceWorkflow(memoryStorage());

  const result = workflow.execute("replace", options({ limitTo: "selected", skipTags: true }),
    { document, grid, beforeEdit: () => { historyBoundaries += 1; } }, "replace-all");

  assert.equal(result.count, 2);
  assert.equal(historyBoundaries, 1);
  assert.equal(first.text, "{\\an8}replacement replacement{\\unknown(keep)}");
  assert.equal(second.text, "needle outside");
  assert.equal(first.rawValues[9], "{\\an8}needle needle{\\unknown(keep)}", "raw source fields remain available for lossless serialization");
  assert.notEqual(exportAssDocument(document), originalAss);
});

test("Regex Replace All preserves Aeg's raw-field Skip Tags behavior", () => {
  const document = documentWithEvents(["{\\foo}foo"]);
  const [event] = document.events;
  const grid = createAegGridState(document);
  const result = createAegFindReplaceWorkflow(memoryStorage()).execute("replace",
    options({ find: "foo", replace: "bar", useRegex: true, skipTags: true }),
    { document, grid }, "replace-all");

  assert.equal(result.count, 2);
  assert.equal(event.text, "{\\bar}bar");
});

test("Regex Replace All uses Skip Tags as the source eligibility gate", () => {
  const document = documentWithEvents(["{\\foo}plain"]);
  const [event] = document.events;
  const grid = createAegGridState(document);
  const result = createAegFindReplaceWorkflow(memoryStorage()).execute("replace",
    options({ find: "foo", replace: "bar", useRegex: true, skipTags: true }),
    { document, grid }, "replace-all");

  assert.equal(result.count, 0);
  assert.equal(result.changed, false);
  assert.equal(event.text, "{\\foo}plain", "tag-only regex matches do not make the Event eligible for Replace All");
});

test("metadata Replace Next replaces the active Event then selects the next matching Event", () => {
  const document = documentWithEvents(["first", "second"]);
  const [first, second] = document.events;
  first.fields.style = "Default";
  second.fields.style = "Default";
  const grid = createAegGridState(document);
  grid.activeEventID = first.id;
  grid.selectedEventIDs = new Set([first.id]);
  const result = createAegFindReplaceWorkflow(memoryStorage()).execute("replace",
    options({ find: "Default", replace: "Sign", field: "style" }),
    { document, grid }, "replace-next");

  assert.equal(first.fields.style, "Sign", "Replace Next starts by replacing the active metadata field");
  assert.equal(second.fields.style, "Default", "the next match is selected without replacing it");
  assert.equal(result.changed, true);
  assert.equal(result.activeEventID, second.id);
  assert.match(result.message, /已选中下一处/);
});

test("regex Replace All expands capture references while leaving unrelated override blocks intact", () => {
  const document = documentWithEvents(["{\\an8}alpha alpha"]);
  const [event] = document.events;
  const grid = createAegGridState(document);
  const result = createAegFindReplaceWorkflow(memoryStorage()).execute("replace",
    options({ find: "a(l)pha", replace: "[$1]", useRegex: true, skipTags: true }),
    { document, grid }, "replace-all");

  assert.equal(result.count, 2);
  assert.equal(event.text, "{\\an8}[l] [l]");
});

test("full-media search includes rows outside the original video duration", () => {
  const document = documentWithEvents(["hidden needle", "visible other"]);
  const [hidden, visible] = document.events;
  const grid = createAegGridState(document);
  grid.activeEventID = visible.id;
  const result = createAegFindReplaceWorkflow(memoryStorage()).execute("find", options(),
    { document, grid, textSelection: { start: 0, end: 0 } }, "find-next");

  assert.equal(result.activeEventID, hidden.id, "the original-media table remains searchable beyond the video's duration");
  assert.match(result.message, /已找到/);
  assert.equal(visible.id, "event-1");
});

test("invalid regex is a typed, non-mutating failure for Find Next and both Replace actions", () => {
  const storage = memoryStorage();
  storage.setItem("nonoka.aeg.find-replace.v1", JSON.stringify({
    version: 1,
    preferences: { field: "text", limitTo: "all", matchCase: false, useRegex: false, ignoreComments: false, skipTags: false },
    findHistory: ["previous find"], replaceHistory: ["previous replace"],
  }));
  const workflow = createAegFindReplaceWorkflow(storage);
  const document = documentWithEvents(["needle"]);
  const [event] = document.events;
  const grid = createAegGridState(document);
  grid.activeEventID = event.id;
  const context = { document, grid, beforeEdit: () => { throw new Error("invalid regex must not begin an edit"); } };
  const originalAss = exportAssDocument(document);
  const originalFindHistory = workflow.getHistory("find");
  const originalReplaceHistory = workflow.getHistory("replace");

  for (const [dialog, action] of [
    ["find", "find-next"],
    ["replace", "replace-next"],
    ["replace", "replace-all"],
  ]) {
    assert.throws(
      () => workflow.execute(dialog, options({ find: "[", useRegex: true }), context, action),
      error => error instanceof AegFindReplacePatternError,
      `${action} must identify the input as an invalid Find/Replace pattern`,
    );
    assert.equal(exportAssDocument(document), originalAss, `${action} must leave the ASS document unchanged`);
    assert.deepEqual(workflow.getHistory("find"), originalFindHistory, `${action} must leave Find MRU unchanged`);
    assert.deepEqual(workflow.getHistory("replace"), originalReplaceHistory, `${action} must leave Replace MRU unchanged`);
    assert.equal(workflow.getActiveOptions(), null, `${action} must not set an active search from invalid input`);
  }

  assert.deepEqual(getAegFindReplaceErrorFeedback(new AegFindReplacePatternError()), {
    message: "正则表达式无效，请检查括号、转义符等写法。", sticky: false,
  });
  assert.deepEqual(getAegFindReplaceErrorFeedback(new Error("storage unavailable")), {
    message: "查找替换失败：storage unavailable", sticky: true,
  }, "non-regex failures must keep their own category and existing sticky handling");
});

test("F3 Find Next uses only the last successfully validated regex options", () => {
  const workflow = createAegFindReplaceWorkflow(memoryStorage());
  const document = documentWithEvents(["needle", "elsewhere"]);
  const [first] = document.events;
  const grid = createAegGridState(document);
  const context = { document, grid };
  const validOptions = options({ find: "needle", useRegex: true });

  assert.equal(workflow.findNext(context), null, "F3 opens Find when there is no validated search to continue");
  workflow.execute("find", validOptions, context, "find-next");
  const lastValidOptions = workflow.getActiveOptions();
  assert.deepEqual(lastValidOptions, validOptions);
  assert.throws(() => workflow.execute("find", options({ find: "[", useRegex: true }), context, "find-next"),
    error => error instanceof AegFindReplacePatternError);
  assert.deepEqual(workflow.getActiveOptions(), lastValidOptions,
    "An invalid dialog draft must not replace the options that F3 continues");

  const f3Result = workflow.findNext(context);
  assert.equal(f3Result?.activeEventID, first.id, "F3 must continue the last valid search without surfacing a pattern error");
});

test("the actual Aeg command registrations open each dialog and route Find Next", () => {
  const document = documentWithEvents(["needle", "elsewhere"]);
  const [, event] = document.events;
  const grid = createAegGridState(document);
  grid.activeEventID = event.id;
  const context = { document, grid, textSelection: { start: 0, end: 0 } };
  const workflow = createAegFindReplaceWorkflow(memoryStorage());
  const handlers = new Map();
  const opens = [];
  const calls = [];
  let previousActiveID;
  const dispose = registerAegFindReplaceCommands(workflow, {
    register(id, handler) { handlers.set(id, handler); return () => handlers.delete(id); },
    open(mode) { opens.push(mode); },
    getContext() { return context; },
    afterAction(result) {
      previousActiveID = grid.activeEventID;
      workflow.selectResult(context, result);
      calls.push(result.message);
    },
    stopVideo() { calls.push("stop"); },
  });

  handlers.get("subtitle/find").execute();
  handlers.get("edit/find_replace").execute();
  workflow.execute("find", options(), context, "find-next");
  handlers.get("subtitle/find/next").execute();

  assert.deepEqual(opens, ["find", "replace"]);
  assert.deepEqual(calls, ["stop", "stop", "stop", "已找到匹配项。"]);
  assert.equal(previousActiveID, event.id, "the editor sees the prior active row before F3 commits the new selection");
  assert.equal(grid.activeEventID, document.events[0].id);
  dispose.forEach(stop => stop());
  assert.equal(handlers.size, 0);
});
