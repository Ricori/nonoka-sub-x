import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { importAssDocument, exportAssDocument } from "../src/subtitles/sharedDocument.ts";
import {
  aegShiftTimesPreferences, applyAegShiftPlan, createAegShiftTimesPlan,
  commitAegShiftTimesPlan, createAegShiftTimesWorkflow, loadAegShiftHistoryPreferences,
  registerAegShiftTimesCommand,
} from "../src/aeg-editor/aegShiftTimes.ts";
import {
  aegCommandState, aegShortcutFocusForElement, executeAegCommand,
  registerAegCommandHandler, resolveAegShortcut,
} from "../src/aeg-editor/aegCommands.ts";

const defaultOptions = {
  unit: "time", amount: "0:00:01.00", frameAmount: "1", direction: "forward",
  scope: "all", fields: "both",
};

const source = `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Vendor, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,vendor-a,{\\k20}甲\nComment: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,vendor-b,{\\K30}乙\nDialogue: 0,0:00:00.10,0:00:00.20,Default,,0,0,0,,vendor-c,{\\pos(1,2)}丙\n`;

async function loadDialog() {
  const componentPath = fileURLToPath(new URL("../src/aeg-editor/components/AegShiftTimesDialog.tsx", import.meta.url));
  const sourceText = await readFile(componentPath, "utf8");
  const stubs = {
    "../aegEventFields.ts": "export const aegTimeInputKeyAction=()=>({type:'none'}); export const aegTimePasteValue=()=>null; export const applyAegTimePaste=()=>false;",
    "../aegTimeContextMenu.ts": "export const copyAegTimeToClipboard=()=>{}; export const showAegTimeContextMenu=()=>{};",
    "../aegShiftTimes.ts": "export const aegShiftFrameTableAvailable=times=>!!times?.length; export const aegShiftHistoryLabel=entry=>entry.filename; export const loadAegShiftHistoryPreferences=current=>current;",
  };
  const compiled = ts.transpileModule(sourceText, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText.replace(/(from\s+)(["'])([^"']+)\2/g, (_match, prefix, quote, specifier) => {
    const resolved = stubs[specifier]
      ? `data:text/javascript;base64,${Buffer.from(stubs[specifier]).toString("base64")}`
      : specifier.startsWith(".")
        ? pathToFileURL(resolve(dirname(componentPath), specifier)).href
        : import.meta.resolve(specifier);
    return `${prefix}${quote}${resolved}${quote}`;
  });
  return import("data:text/javascript;base64," + Buffer.from(compiled).toString("base64"));
}

test("time shift plans the complete ASS event order, including Comments, and preserves untouched fields", () => {
  const document = importAssDocument(source);
  const plan = createAegShiftTimesPlan(document, [], new Set(), defaultOptions, null);

  assert.deepEqual(plan.updates.map(update => update.eventID), document.eventOrder);
  assert.deepEqual(plan.updates.map(update => [update.start, update.end]), [
    ["0:00:02.00", "0:00:03.00"],
    ["0:00:04.00", "0:00:05.00"],
    ["0:00:01.10", "0:00:01.20"],
  ]);
  applyAegShiftPlan(document, plan);
  const serialized = exportAssDocument(document);
  assert.match(serialized, /Comment: 0,0:00:04\.00,0:00:05\.00,Default,,0,0,0,,vendor-b,\{\\K30\}乙/);
  assert.match(serialized, /vendor-a,\{\\k20\}甲/);
  assert.match(serialized, /vendor-c,\{\\pos\(1,2\)\}丙/);
});

test("Selected rows keeps non-contiguous selection; Selection onward starts at the earliest ASS row", () => {
  const document = importAssDocument(source);
  const [first, comment, third] = document.eventOrder;

  const selected = createAegShiftTimesPlan(document, [], new Set([first, third]), {
    ...defaultOptions, scope: "selected",
  }, null);
  assert.deepEqual(selected.updates.map(update => update.eventID), [first, third]);
  assert.deepEqual(selected.selectionBlocks, [{ start: 1, end: 1 }, { start: 3, end: 3 }]);

  const onward = createAegShiftTimesPlan(document, [], new Set([comment]), {
    ...defaultOptions, scope: "onward",
  }, null);
  assert.deepEqual(onward.updates.map(update => update.eventID), [comment, third]);
});

test("Start-only time shifts do not clamp End, and zero time is the source no-op", () => {
  const document = importAssDocument(source);
  const id = document.eventOrder[0];
  const plan = createAegShiftTimesPlan(document, [], new Set([id]), {
    ...defaultOptions, amount: "0:00:03.00", scope: "selected", fields: "start",
  }, null);
  assert.deepEqual(plan.updates, [{ eventID: id, start: "0:00:04.00" }]);
  assert.equal(plan.noOp, false);

  const noOp = createAegShiftTimesPlan(document, [], new Set([id]), {
    ...defaultOptions, amount: "0:00:00.00", scope: "selected",
  }, null);
  assert.equal(noOp.noOp, true);
  assert.deepEqual(noOp.updates, []);
});

test("one validated shift plan records one undo boundary; time zero skips it and frame zero keeps it", () => {
  const document = importAssDocument(source);
  const id = document.eventOrder[0];
  let historyBoundaries = 0;
  let afterCommitCalls = 0;
  const timeZero = createAegShiftTimesPlan(document, [], new Set([id]), {
    ...defaultOptions, amount: "0:00:00.00", scope: "selected",
  }, null);
  assert.equal(commitAegShiftTimesPlan(document, timeZero, () => { historyBoundaries++; }, () => { afterCommitCalls++; }), false);
  assert.equal(historyBoundaries, 0);
  assert.equal(afterCommitCalls, 0);

  const frameZero = createAegShiftTimesPlan(document, [], new Set([id]), {
    ...defaultOptions, unit: "frames", frameAmount: "0", scope: "selected",
  }, [0, .1, .2]);
  const before = exportAssDocument(document);
  assert.equal(commitAegShiftTimesPlan(document, frameZero, () => { historyBoundaries++; }, () => { afterCommitCalls++; }), true);
  assert.equal(historyBoundaries, 1);
  assert.equal(afterCommitCalls, 1);
  assert.notEqual(exportAssDocument(document), before);
  assert.match(exportAssDocument(document), /Dialogue: 0,0:00:00\.95,0:00:01\.95,Default/);
});

test("frame shifts use real CFR and VFR frame timestamps and extrapolate beyond the table", () => {
  const document = importAssDocument(source);
  const [first, comment, third] = document.eventOrder;
  const cfr = createAegShiftTimesPlan(document, [], new Set([third]), {
    ...defaultOptions, unit: "frames", frameAmount: "1", scope: "selected",
  }, [0, .1, .2]);
  assert.deepEqual(cfr.updates, [{ eventID: third, start: "0:00:00.15", end: "0:00:00.25" }]);

  const vfr = createAegShiftTimesPlan(document, [], new Set([third]), {
    ...defaultOptions, unit: "frames", frameAmount: "1", scope: "selected",
  }, [0, .04, .1, .18]);
  assert.deepEqual(vfr.updates, [{ eventID: third, start: "0:00:00.14", end: "0:00:00.27" }]);

  const beyond = createAegShiftTimesPlan(document, [], new Set([first]), {
    ...defaultOptions, unit: "frames", frameAmount: "2", scope: "selected", fields: "both",
  }, [0, .1, .2]);
  assert.deepEqual(beyond.updates, [{ eventID: first, start: "0:00:01.15", end: "0:00:02.15" }]);
});

test("linked bilingual events shift once together and update only shared time on the projection", () => {
  const document = importAssDocument(`[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\k20}原文\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\K30}译文\n`);
  const [original, translation] = document.eventOrder;
  const segment = {
    id: "segment-1", t0: 1, t1: 2, ja: "{\\k20}原文", zh: "{\\K30}译文",
    k: [{ start: 0, end: 20 }], words: [{ text: "原文", start: 1, end: 2 }],
    ass_event_ids: { ja: original, zh: translation },
  };
  const plan = createAegShiftTimesPlan(document, [segment], new Set([translation]), defaultOptions, null);

  assert.deepEqual(plan.updates.map(update => update.eventID), [original, translation]);
  assert.deepEqual(plan.segmentUpdates, [{ segment, t0: 2, t1: 3 }]);
  applyAegShiftPlan(document, plan);
  assert.deepEqual([segment.t0, segment.t1], [2, 3]);
  assert.deepEqual(segment.k, [{ start: 0, end: 20 }]);
  assert.deepEqual(segment.words, [{ text: "原文", start: 1, end: 2 }]);
  assert.deepEqual(document.events.map(event => [event.fields.start, event.fields.end]), [
    ["0:00:02.00", "0:00:03.00"], ["0:00:02.00", "0:00:03.00"],
  ]);
});

test("linked time disagreement and invalid frame values fail before any document write", () => {
  const document = importAssDocument(`[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,原文\nDialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,译文\n`);
  const [original, translation] = document.eventOrder;
  const segment = { t0: 1, t1: 2, ass_event_ids: { ja: original, zh: translation } };
  const before = exportAssDocument(document);
  assert.throws(() => createAegShiftTimesPlan(document, [segment], new Set([original]), defaultOptions, null), /关联.*时间/);
  assert.equal(exportAssDocument(document), before);
  assert.throws(() => createAegShiftTimesPlan(document, [], new Set([original]), {
    ...defaultOptions, unit: "frames", frameAmount: "很多",
  }, [0, .04, .08]), /帧数/);
  assert.equal(exportAssDocument(document), before);
});

test("history preferences persist, newest entries stay first, Clear is immediate, and double-click loads parameters only", () => {
  const values = new Map();
  const storage = {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
    removeItem(key) { values.delete(key); },
  };
  const workflow = createAegShiftTimesWorkflow(storage);
  assert.deepEqual(workflow.getPreferences(), aegShiftTimesPreferences);
  workflow.savePreferences({ ...aegShiftTimesPreferences, amount: "0:00:12.30", direction: "forward" });
  for (let index = 0; index < 55; index++) workflow.saveHistory({
    filename: `subtitle-${index}`, unit: "frames", amount: String(index), direction: "backward",
    fields: "both", scope: "all", selectionBlocks: [],
  });

  const reloaded = createAegShiftTimesWorkflow(storage);
  assert.equal(reloaded.getHistory().length, 50);
  assert.equal(reloaded.getHistory()[0].filename, "subtitle-54");
  assert.equal(reloaded.getPreferences().amount, "0:00:12.30");
  const loaded = loadAegShiftHistoryPreferences(reloaded.getPreferences(), reloaded.getHistory()[0], {
    hasSelection: true, hasFrameTable: true,
  });
  assert.equal(loaded.unit, "frames");
  assert.equal(loaded.frameAmount, "54");
  assert.equal(loaded.direction, "backward");
  assert.equal(reloaded.getHistory()[0].selectionBlocks.length, 0);
  assert.equal(reloaded.clearHistory(), true);
  assert.equal(createAegShiftTimesWorkflow(storage).getHistory().length, 0);
});

test("the public time/shift command opens the modeless dialog and its focus scope keeps app shortcuts routed", async () => {
  let opened = 0;
  const dispose = registerAegShiftTimesCommand(
    (id, handler) => registerAegCommandHandler(id, handler),
    () => { opened++; },
    () => true,
  );
  try {
    assert.equal(aegCommandState("time/shift").enabled, true);
    await executeAegCommand("time/shift");
    assert.equal(opened, 1);
    const active = {
      id: "", tagName: "INPUT", isContentEditable: false,
      closest: selector => selector === ".aeg-shift-times-dialog" ? {} : null,
      getAttribute: () => null,
    };
    const focus = aegShortcutFocusForElement(active);
    assert.equal(focus, "shift-times-dialog");
    assert.equal(resolveAegShortcut({ key: "i", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }, focus), "time/shift");
    for (const [key, shiftKey] of [["z", false], ["y", false], ["z", true]]) {
      assert.equal(resolveAegShortcut({ key, ctrlKey: true, metaKey: false, shiftKey, altKey: false }, focus), null,
        "Shift Times input history must not be routed to the subtitle document");
    }
    for (const key of ["a", "c", "v", "x"]) {
      assert.equal(resolveAegShortcut({ key, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }, focus), null,
        `Ctrl+${key.toUpperCase()} should remain native in Shift Times inputs`);
    }
  } finally {
    dispose();
  }
  assert.equal(aegCommandState("time/shift").enabled, false);
});

test("the modeless dialog exposes the documented Chinese controls", async () => {
  const { AegShiftTimesDialog } = await loadDialog();
  const markup = renderToStaticMarkup(createElement(AegShiftTimesDialog, {
    preferences: aegShiftTimesPreferences,
    history: [], hasSelection: true, frameTimes: [0, .04, .08], filename: "字幕.ass",
    onPreferencesPersist() {}, onClearHistory() { return true; }, onApply() { return { status: "applied" }; },
    onClose() {}, onHelp() {},
  }));

  for (const label of [
    "平移时间", "时间：", "帧：", "延后", "提前", "全部行", "所选行", "从选择行向后",
    "开始和结束时间", "仅开始时间", "仅结束时间", "历史记录", "清空", "确定", "取消", "帮助",
  ]) assert.ok(markup.includes(label), `visible UI should contain ${label}`);
  assert.match(markup, /aria-modal="false"/);
});
