import assert from "node:assert/strict";
import test from "node:test";

import {
  applyAutomationOutput, automationControlColumnCount, automationControlPlacement, automationInput,
  automationOutputChangesDocument, parseAutomationOutput,
} from "../src/aeg-editor/aegAutomation.ts";
import {
  buildAegSharedDocument, commonStylesForAegDocument, saveAegDocumentExtension,
  serializeAegSharedSegment,
} from "../src/aeg-editor/aegDocumentFormat.ts";
import {
  exportAssDocument, importAssDocument, insertAssEventCopiesAtOrder, setAssEventKind, setAssEventOrder,
} from "../src/subtitles/sharedDocument.ts";
import { automationTextExtents, resetFontMetrics } from "../src/subtitles/metrics.ts";

const fixture = `[Script Info]\nTitle: Keep this metadata\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, VendorStyle\nStyle: Main,Arial,48,keep-style\n\n[Aegisub Extradata]\nData: 9,keep-extradata\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, VendorFlag, Text\nDialogue: 2,0:00:01.00,0:00:02.00,Main,Actor,0010,0020,0030,,keep-one,first line\nComment: 3,0:00:02.00,0:00:03.00,Main,,0000,0000,0000,,keep-two,second line\n`;

const headerRows = input => input.lines.filter(row => row.class === "info" || row.class === "style");
const eventRows = input => input.lines.filter(row => row.class === "dialogue" || row.class === "comment");
const eventRow = (lines, id) => lines.find(row => row._nnk_id === id);
const tableIndex = (lines, id) => lines.findIndex(row => row._nnk_id === id) + 1;

test("Automation output parser rejects incomplete envelopes and non-record rows", () => {
  const valid = { lines: [{ class: "info", key: "Title", value: "Test" }], selection: [1], active: 1, undoPoint: "macro" };
  assert.deepEqual(parseAutomationOutput(valid), valid);
  assert.throws(() => parseAutomationOutput({ ...valid, lines: [null] }), /结果格式无效/);
  assert.throws(() => parseAutomationOutput({ ...valid, lines: [[]] }), /结果格式无效/);
  assert.throws(() => parseAutomationOutput({ ...valid, selection: [1.5] }), /结果格式无效/);
  assert.throws(() => parseAutomationOutput({ ...valid, undoPoint: null }), /结果格式无效/);
});

test("Automation text extents match Aegisub scaling and character-cell font sizing", async () => {
  const previousDocument = globalThis.document;
  let ascentRatio = 0.8;
  let descentRatio = 0.2;
  const context = {
    font: "",
    measureText(text) {
      const cssSize = Number(this.font.match(/([\d.]+)px/)?.[1] ?? 10);
      const sizeScale = cssSize / 10;
      return {
        width: (text === "AV" ? 8 : text.length * 5) * sizeScale,
        fontBoundingBoxAscent: cssSize * ascentRatio,
        fontBoundingBoxDescent: cssSize * descentRatio,
      };
    },
  };
  globalThis.document = {
    baseURI: "http://localhost/",
    createElement: () => ({ getContext: () => context }),
    fonts: { add() {}, load: async () => [] },
  };
  resetFontMetrics();
  try {
    const metrics = await automationTextExtents({
      fontname: "Fixture Font", fontsize: 10, scale_x: 125, scale_y: 200, spacing: 1,
    }, "AV");
    assert.deepEqual(metrics, { width: 15, height: 20, descent: 4, extlead: 0 });
    const supplementary = await automationTextExtents({
      fontname: "Fixture Font", fontsize: 10, scale_x: 125, scale_y: 200, spacing: 1,
    }, "😀");
    assert.equal(supplementary.width, 15, "Windows Aegisub adds spacing per UTF-16 code unit");
    const kerning = await automationTextExtents({
      fontname: "Fixture Font", fontsize: 10, scale_x: 125, scale_y: 200, spacing: 0,
    }, "AV");
    assert.equal(kerning.width, 10, "zero spacing keeps the whole-string kerning measurement");

    ascentRatio = 0.6;
    const characterCell = await automationTextExtents({
      fontname: "Fixture Font", fontsize: 10, scale_x: 100, scale_y: 100, spacing: 0,
    }, "A");
    assert.deepEqual(characterCell, { width: 6.25, height: 10, descent: 2.5, extlead: 0 });
    assert.match(context.font, /12\.5px/, "CSS em size is normalized to Aegisub's requested cell height");
  } finally {
    resetFontMetrics();
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("Automation receives selected ASS Events in document order with Aeg time and metadata aliases", () => {
  const document = importAssDocument(fixture);
  const [firstID, secondID] = document.eventOrder;
  const input = automationInput(document, {
    selectedEventIDs: new Set([secondID]), activeEventID: firstID,
  });

  assert.deepEqual(input.selection, [4]);
  assert.equal(input.active, 3);
  assert.deepEqual(input.lines.slice(0, 2).map(row => row.class), ["info", "style"]);
  assert.equal(input.lines[0].key, "Title");
  assert.equal(input.lines[0].value, "Keep this metadata");
  assert.equal(input.lines[1].name, "Main");
  assert.equal(input.lines[1].vendorstyle, "keep-style");
  const [first, second] = eventRows(input);
  assert.equal(first.class, "dialogue");
  assert.equal(first.comment, false);
  assert.equal(first.start_time, 1000);
  assert.equal(second.comment, true);
  assert.equal(first.actor, "Actor");
  assert.equal(first.vendorflag, "keep-one");
});

test("Automation-created Events use returned fields after reorder, paste, and reopen", () => {
  const source = importAssDocument(`[Script Info]\nTitle: Event order\n\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Main,Arial\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 2,0:00:01.00,0:00:02.00,Main,Actor,0010,0020,0030,,first line\nFormat: Start, End, Style, VendorFlag, Text\n[Events]\nDialogue: 0:00:02.00,0:00:03.00,Main,second,second line\n`);
  const rows = { subtitles: [], tracks: [], track_meta: null };
  const automationRows = { segs: [], tracks: [], trackMeta: null };
  const saveAndReopen = (document, videoID) => {
    const saved = {
      schema: 1, video_id: videoID, title: "", source: "", fp: null, rev: 0,
      subtitles: [], tracks: [], track_meta: null,
      styles: commonStylesForAegDocument(document),
      aeg_document: saveAegDocumentExtension(document, rows),
      projection: { schema: 1, mode: "final" },
    };
    return buildAegSharedDocument(saved).document;
  };
  const noOpInput = automationInput(source, { selectedEventIDs: new Set(), activeEventID: null });
  const noOp = applyAutomationOutput(source, {
    lines: [...headerRows(noOpInput), ...eventRows(noOpInput)], selection: [], active: 0, undoPoint: "no-op",
  }, automationRows);
  assert.equal(automationOutputChangesDocument(source, automationRows, noOp), false,
    "Lua integer values equivalent to the source must not normalize raw Margin spelling or dirty the document");

  const identical = importAssDocument(`[Script Info]\nTitle: Identical Events\n\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Main,Arial\n\n[Events]\nFormat: Start, End, Style, Text\nDialogue: 0:00:01.00,0:00:02.00,Main,same line\nDialogue: 0:00:01.00,0:00:02.00,Main,same line\n`);
  const identicalInput = automationInput(identical, { selectedEventIDs: new Set(), activeEventID: null });
  const [identicalFirstID, identicalSecondID] = identical.eventOrder;
  const identicalReorder = applyAutomationOutput(identical, {
    lines: [...headerRows(identicalInput), ...eventRows(identicalInput).reverse().map(row => ({ ...row }))],
    selection: [], active: 0, undoPoint: "swap identical Events",
  }, automationRows);
  assert.deepEqual(identicalReorder.document.events, identical.events,
    "the duplicate rows retain identical Event data while their IDs keep their identity");
  assert.equal(exportAssDocument(identicalReorder.document), exportAssDocument(identical),
    "the source-node ASS serialization cannot reveal an order-only change of identical Events");
  assert.deepEqual(identicalReorder.document.eventOrder, [identicalSecondID, identicalFirstID]);
  assert.equal(automationOutputChangesDocument(identical, automationRows, identicalReorder), true,
    "the macro commit predicate detects a table reorder even when duplicate Event data and ASS text are identical");
  assert.deepEqual(saveAndReopen(identicalReorder.document, "identical-events-reordered").eventOrder,
    [identicalSecondID, identicalFirstID], "the sole persisted events[] order survives save and reopen");

  const [firstID, secondID] = source.eventOrder;
  setAssEventOrder(source, [secondID, firstID]);
  const copiedSource = source.events.find(event => event.id === secondID);
  assert.ok(copiedSource);
  const [pasted] = insertAssEventCopiesAtOrder(source, 0, [copiedSource]);
  const pastedID = pasted.id;
  const reopened = saveAndReopen(source, "automation-order-after-paste");
  assert.deepEqual(reopened.eventOrder, [pastedID, secondID, firstID]);
  assert.deepEqual(reopened.events.map(event => event.id), reopened.eventOrder,
    "the runtime Event collection follows the sole persisted events[] order");
  assert.deepEqual(reopened.eventOrder.map(id => reopened.events.find(event => event.id === id)?.fields.vendorflag),
    ["second", "second", undefined], "paste, table order, and source Event slots survive save and reopen");

  const input = automationInput(reopened, { selectedEventIDs: new Set(), activeEventID: null });
  const updatedExistingRows = eventRows(input).map(row => ({ ...row }));
  updatedExistingRows[0].layer = 9;
  const hiddenFieldOnly = applyAutomationOutput(reopened, {
    lines: [...headerRows(input), ...updatedExistingRows], selection: [], active: 0, undoPoint: "hidden Layer only",
  }, automationRows);
  assert.equal(hiddenFieldOnly.document.events.find(event => event.id === pastedID)?.fields.layer, "9");
  assert.equal(exportAssDocument(hiddenFieldOnly.document), exportAssDocument(reopened),
    "Layer is absent from this Event's Format, so its change does not alter serialized ASS columns");
  assert.equal(automationOutputChangesDocument(reopened, automationRows, hiddenFieldOnly), true,
    "the public macro commit predicate detects a required core-field change without relying on another edit");

  const inserted = {
    class: "dialogue", comment: false, layer: 7, start_time: 4250, end_time: 5750,
    style: "Main", actor: "script actor", margin_l: 12, margin_r: 13, margin_t: 14,
    effect: "fx", vendorflag: "script custom", text: "script returned",
  };
  const output = { lines: [...headerRows(input), ...updatedExistingRows, inserted], selection: [], active: 0, undoPoint: "append dialogue" };
  const applied = applyAutomationOutput(reopened, output, automationRows);
  const createdID = applied.orderedIDs.at(-1);
  const created = applied.document.events.find(event => event.id === createdID);
  assert.ok(created);
  assert.deepEqual({
    layer: created.fields.layer, start: created.fields.start, end: created.fields.end,
    style: created.fields.style, actor: created.fields.name,
    marginl: created.fields.marginl, marginr: created.fields.marginr, marginv: created.fields.marginv,
    effect: created.fields.effect,
    vendorflag: created.fields.vendorflag, text: created.text,
  }, {
    layer: "7", start: "0:00:04.25", end: "0:00:05.75", style: "Main", actor: "script actor",
    marginl: "12", marginr: "13", marginv: "14",
    effect: "fx", vendorflag: "script custom", text: "script returned",
  });
  assert.deepEqual(created.format, ["Start", "End", "Style", "VendorFlag", "Text"],
    "the new Event uses the Format active at its append slot");
  assert.equal(created.fields.effect, "fx",
    "LuaAssFile core fields remain available even when the active Format omits Effect");
  assert.equal(applied.segs.length, 0, "an fx Event omitted from Format must not become a shared subtitle row");
  assert.equal(applied.document.events.find(event => event.id === pastedID)?.fields.layer, "9",
    "a script-updated required field is retained even when it is absent from that Event's Format");
  const invalid = { ...inserted };
  delete invalid.style;
  assert.throws(() => applyAutomationOutput(reopened, {
    ...output, lines: [...headerRows(input), ...updatedExistingRows, invalid],
  }, automationRows), /字段“style”缺失或无效（需要 string）/,
  "LuaAssFile rejects a new Event with a missing required field instead of borrowing it from a source row");
  assert.throws(() => applyAutomationOutput(reopened, {
    ...output, lines: [...headerRows(input), ...updatedExistingRows, { ...inserted, class: "comment", comment: true }],
  }, automationRows), /发现未识别类型的字幕行：comment/,
  "LuaAssFile accepts Comment through class=dialogue and rejects class=comment");
  const savedAndReopened = saveAndReopen(applied.document, "automation-added-row");
  const reopenedAdded = savedAndReopened.events.find(event => event.id === createdID);
  assert.equal(reopenedAdded?.text, "script returned");
  assert.equal(reopenedAdded?.fields.vendorflag, "script custom");
  assert.equal(reopenedAdded?.fields.effect, "fx");
  assert.equal(savedAndReopened.events.find(event => event.id === pastedID)?.fields.layer, "9");
  assert.deepEqual([reopenedAdded?.fields.layer, reopenedAdded?.fields.name,
    reopenedAdded?.fields.marginl, reopenedAdded?.fields.marginr, reopenedAdded?.fields.marginv],
  ["7", "script actor", "12", "13", "14"]);
});

test("Automation applies new official Style rows before the existing ASS Styles", () => {
  const document = importAssDocument(`[Script Info]\nTitle: Template styles\nPlayResX: 384\nPlayResY: 288\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Main,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,1,2,10,10,10,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Main,Speaker,0,0,0,,line\n`);
  const [eventID] = document.eventOrder;
  const input = automationInput(document, { selectedEventIDs: new Set([eventID]), activeEventID: eventID });
  const originalStyle = input.lines.find(row => row.class === "style");
  const generatedStyle = { ...originalStyle, name: "Main-furigana", fontsize: 24, outline: 1, shadow: 0 };
  delete generatedStyle._nnk_id;
  const outputLines = [
    ...headerRows(input).filter(row => row.class === "info"),
    generatedStyle,
    originalStyle,
    ...eventRows(input),
  ];
  const selectedIndex = tableIndex(outputLines, eventID);
  const result = applyAutomationOutput(document, {
    lines: outputLines, selection: [selectedIndex], active: selectedIndex, undoPoint: "apply karaoke template",
  }, { segs: [], tracks: [], trackMeta: null });
  const exported = exportAssDocument(result.document);

  assert.deepEqual(result.document.styles.map(style => style.fields.name), ["Main-furigana", "Main"]);
  assert.equal(result.document.nodes.filter(node => node.kind === "style")[0].styleId, result.document.styles[0].id);
  assert.match(exported, /Style: Main-furigana,Arial,24,/);
  assert.deepEqual(result.selectedIDs, [eventID]);
  assert.equal(result.activeID, eventID);
});

test("Automation output edits real Events, reorders and inserts lines while preserving unknown ASS data", () => {
  const document = importAssDocument(fixture);
  const input = automationInput(document, { selectedEventIDs: new Set(), activeEventID: null });
  const header = headerRows(input);
  const [firstLine, secondLine] = eventRows(input);
  const edited = { ...firstLine, text: "edited, text", actor: "New Actor", start_time: 3250 };
  const inserted = { ...edited, _nnk_id: undefined, class: "dialogue", comment: true, actor: "Actor", start_time: 1000, text: "inserted" };
  delete inserted._nnk_id;

  const result = applyAutomationOutput(document, {
    lines: [...header, inserted, edited, secondLine], selection: [header.length + 2], active: header.length + 1, undoPoint: "Automation edit",
  }, { segs: [], tracks: [], trackMeta: null });
  const exported = exportAssDocument(result.document);

  assert.equal(result.document.eventOrder.length, 3);
  assert.equal(result.document.events.find(event => event.id === result.orderedIDs[1]).fields.name, "New Actor");
  assert.equal(result.document.events.find(event => event.id === result.orderedIDs[1]).fields.start, "0:00:03.25");
  assert.deepEqual(result.selectedIDs, [result.orderedIDs[1]]);
  assert.equal(result.activeID, result.orderedIDs[0]);
  assert.match(exported, /Title: Keep this metadata/);
  assert.match(exported, /Style: Main,Arial,48,keep-style/);
  assert.match(exported, /Data: 9,keep-extradata/);
  assert.match(exported, /Comment: 2,0:00:01\.00,0:00:02\.00,Main,Actor,10,20,30,,keep-one,inserted/);
  assert.match(exported, /Dialogue: 2,0:00:03\.25,0:00:02\.00,Main,New Actor,0010,0020,0030,,keep-one,edited, text/);
  assert.match(exported, /Comment: 3,0:00:02\.00,0:00:03\.00,Main,,0000,0000,0000,,keep-two,second line/);
});

test("Automation-created Dialogue becomes a new shared default-track side", () => {
  const document = importAssDocument(fixture);
  const input = automationInput(document, { selectedEventIDs: new Set(), activeEventID: null });
  const [firstID, secondID] = document.eventOrder;
  const inserted = {
    ...eventRow(input.lines, firstID),
    _nnk_id: undefined,
    class: "dialogue",
    comment: false,
    start_time: 4250,
    end_time: 5750,
    text: "Automation 新行",
  };
  delete inserted._nnk_id;
  const lines = [...headerRows(input), inserted, ...eventRows(input)];
  const result = applyAutomationOutput(document, {
    lines, selection: [], active: 0, undoPoint: "create ordinary dialogue",
  }, { segs: [], tracks: [], trackMeta: null });
  const eventID = result.orderedIDs[0];
  const [row] = result.segs;

  assert.ok(row);
  assert.deepEqual([row.t0, row.t1, row.ja, row.zh], [4.25, 5.75, "", "Automation 新行"]);
  assert.deepEqual(row.ass_event_ids, { zh: eventID });
  assert.equal(result.tracks.length, 0);

  const trackMeta = result.trackMeta ?? {
    name: "默认轨", ja: { hidden: false, style: null }, zh: { hidden: false, style: null },
  };
  const sharedRows = { subtitles: result.segs, tracks: result.tracks, track_meta: trackMeta };
  const savedAeg = saveAegDocumentExtension(result.document, sharedRows);
  const saved = {
    schema: 1, video_id: "automation-shared", title: "", source: "", fp: null, rev: 0,
    subtitles: result.segs.map(serializeAegSharedSegment), tracks: [], track_meta: trackMeta,
    styles: commonStylesForAegDocument(result.document), aeg_document: savedAeg,
    projection: { schema: 1, mode: "final" },
  };
  const reopened = buildAegSharedDocument(saved).document;
  const reopenedEvent = reopened.events.find(event => event.id === eventID);
  assert.equal(reopenedEvent.text, row.zh,
    "the reloaded Dialogue body comes from the common subtitle side rather than a duplicate extension value");
  const storedEvent = savedAeg.events.find(event => event.id === eventID);
  assert.equal(Object.hasOwn(storedEvent, "text"), false);
  assert.equal(Object.hasOwn(storedEvent.fields, "text"), false);
});

test("Automation time values are milliseconds and Comment is a Dialogue with the comment flag", () => {
  const document = importAssDocument(fixture);
  const [dialogueID, commentID] = document.eventOrder;
  const input = automationInput(document, { selectedEventIDs: new Set(), activeEventID: null });
  const rows = input.lines.map(row => ({ ...row }));
  const dialogueRow = eventRow(rows, dialogueID);
  const commentRow = eventRow(rows, commentID);
  dialogueRow.start_time = 2500;
  dialogueRow.comment = true;
  commentRow.comment = false;
  const result = applyAutomationOutput(document, {
    lines: rows, selection: [], active: 0, undoPoint: "",
  }, { segs: [], tracks: [], trackMeta: null });

  const dialogue = result.document.events.find(event => event.id === dialogueID);
  const comment = result.document.events.find(event => event.id === commentID);
  assert.equal(dialogue.kind, "Comment");
  assert.equal(dialogue.fields.start, "0:00:02.50");
  assert.equal(comment.kind, "Dialogue");
});

test("Automation time changes propagate to an explicitly paired Comment and survive save/reopen", () => {
  const document = importAssDocument(`[V4+ Styles]\nFormat: Name, Fontname\nStyle: Main,Arial\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Main,,0,0,0,,source\nDialogue: 0,0:00:01.00,0:00:02.00,Main,,0,0,0,,translation\n`);
  const [jaID, zhID] = document.eventOrder;
  const original = document.events.find(event => event.id === jaID);
  const translation = document.events.find(event => event.id === zhID);
  assert.ok(original && translation);
  setAssEventKind(document, zhID, "Comment");
  const segment = {
    id: "automation-comment-pair", t0: 1, t1: 2, ja: original.text, zh: translation.text,
    ass_event_ids: { ja: jaID, zh: zhID },
  };
  const trackMeta = {
    name: "default", ja: { hidden: false, style: null }, zh: { hidden: false, style: null },
  };
  const input = automationInput(document, { selectedEventIDs: new Set([jaID]), activeEventID: jaID });
  const lines = input.lines.map(row => ({ ...row }));
  const editedOriginal = eventRow(lines, jaID);
  editedOriginal.start_time = 1500;
  editedOriginal.end_time = 2500;
  const selectedIndex = tableIndex(lines, jaID);
  const result = applyAutomationOutput(document, {
    lines, selection: [selectedIndex], active: selectedIndex, undoPoint: "change paired time",
  }, { segs: [segment], tracks: [], trackMeta });

  const comment = result.document.events.find(event => event.id === zhID);
  assert.equal(comment.kind, "Comment");
  assert.deepEqual([comment.fields.start, comment.fields.end], ["0:00:01.50", "0:00:02.50"]);
  assert.deepEqual([result.segs[0].t0, result.segs[0].t1], [1.5, 2.5]);

  const savedRows = { subtitles: result.segs, tracks: result.tracks, track_meta: result.trackMeta ?? trackMeta };
  const extension = saveAegDocumentExtension(result.document, {
    ...savedRows, styles: commonStylesForAegDocument(result.document),
  });
  const reopened = buildAegSharedDocument({
    ...savedRows,
    styles: commonStylesForAegDocument(result.document),
    aeg_document: extension,
  }).document;
  const reopenedComment = reopened.events.find(event => event.id === zhID);
  assert.equal(reopenedComment.kind, "Comment");
  assert.deepEqual([reopenedComment.fields.start, reopenedComment.fields.end], ["0:00:01.50", "0:00:02.50"]);
});

test("Automation dynamic controls retain their declared grid positions and spans", () => {
  const controls = [
    { class: "label", label: "Percent:", x: 2, y: 0, width: 1, height: 1 },
    { class: "edit", name: "Percent", value: "100", x: 3, y: 0, width: 1, height: 1 },
  ];
  assert.deepEqual(automationControlPlacement(controls[0]), { column: 3, row: 1, columnSpan: 1, rowSpan: 1 });
  assert.deepEqual(automationControlPlacement(controls[1]), { column: 4, row: 1, columnSpan: 1, rowSpan: 1 });
  assert.equal(automationControlColumnCount(controls), 4);
});

test("Automation updates bilingual shared rows and cascades deletion", () => {
  const document = importAssDocument(`[Script Info]\nTitle: Bilingual\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: Main,Arial,48\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Main,,0,0,0,,original\nDialogue: 0,0:00:01.00,0:00:02.00,Main,,0,0,0,,translation\n`);
  const [jaID, zhID] = document.eventOrder;
  const segment = {
    id: "segment-bilingual", t0: 1, t1: 2, ja: "original", zh: "translation",
    ass_event_ids: { ja: jaID, zh: zhID }, k: [{ start: 0, end: 100 }], words: [{ text: "original" }], low_conf: true,
  };
  const projection = { segs: [segment], tracks: [], trackMeta: null };
  const input = automationInput(document, { selectedEventIDs: new Set([jaID]), activeEventID: jaID });
  const editedLines = input.lines.map(row => ({ ...row }));
  const editedJa = eventRow(editedLines, jaID);
  editedJa.text = "changed original";
  editedJa.start_time = 2500;
  editedJa.end_time = 4000;
  const edited = applyAutomationOutput(document, {
    lines: editedLines, selection: [tableIndex(editedLines, jaID)], active: tableIndex(editedLines, jaID), undoPoint: "",
  }, projection);

  const [updatedSegment] = [...edited.segs, ...edited.tracks.flatMap(track => track.segs)];
  assert.equal(updatedSegment.ja, "changed original");
  assert.equal(updatedSegment.zh, "translation");
  assert.equal(updatedSegment.t0, 2.5);
  assert.equal(updatedSegment.t1, 4);
  assert.equal(updatedSegment.low_conf, undefined);
  assert.deepEqual(updatedSegment.k, [{ start: 0, end: 100 }]);
  assert.deepEqual(updatedSegment.words, [{ text: "original" }]);
  assert.equal(edited.document.events.find(event => event.id === zhID).fields.start, "0:00:02.50");
  assert.equal(edited.document.events.find(event => event.id === zhID).fields.end, "0:00:04.00");

  const deletedTranslation = applyAutomationOutput(document, {
    lines: [...headerRows(input), eventRow(input.lines, jaID)],
    selection: [tableIndex([...headerRows(input), eventRow(input.lines, jaID)], jaID)],
    active: tableIndex([...headerRows(input), eventRow(input.lines, jaID)], jaID), undoPoint: "",
  }, projection);
  assert.equal(deletedTranslation.document.eventOrder.length, 0);
  assert.equal(deletedTranslation.segs.length + deletedTranslation.tracks.reduce((count, track) => count + track.segs.length, 0), 0);
});

test("A no-op Automation macro preserves existing track identity and metadata", () => {
  const document = importAssDocument(fixture);
  const [eventID] = document.eventOrder;
  const projection = {
    segs: [],
    tracks: [{
      id: "custom-effects-track", name: "Custom effects",
      ja: { hidden: true, style: "JP" }, zh: { hidden: false, style: "Main" },
      hja: 57, hzh: 63,
      segs: [{ id: "custom-segment", t0: 1, t1: 2, ja: "", zh: "first line", ass_event_ids: { zh: eventID } }],
    }],
    trackMeta: null,
  };
  const input = automationInput(document, { selectedEventIDs: new Set([eventID]), activeEventID: eventID });
  const selectedIndex = tableIndex(input.lines, eventID);
  const result = applyAutomationOutput(document, {
    lines: input.lines.map(line => ({ ...line })), selection: [selectedIndex], active: selectedIndex, undoPoint: "",
  }, projection);

  assert.deepEqual(result.segs, projection.segs);
  assert.deepEqual(result.tracks, projection.tracks);
});

test("An Automation text edit preserves its custom track identity and lane metadata", () => {
  const document = importAssDocument(fixture);
  const [eventID] = document.eventOrder;
  const segment = { id: "custom-segment", t0: 1, t1: 2, ja: "", zh: "first line", ass_event_ids: { zh: eventID } };
  const projection = {
    segs: [],
    tracks: [{
      id: "custom-effects-track", name: "Custom effects",
      ja: { hidden: true, style: "JP" }, zh: { hidden: false, style: "Main" },
      hja: 57, hzh: 63, segs: [segment],
    }],
    trackMeta: null,
  };
  const input = automationInput(document, { selectedEventIDs: new Set([eventID]), activeEventID: eventID });
  const lines = input.lines.map(line => ({ ...line }));
  eventRow(lines, eventID).text = "changed line";
  const selectedIndex = tableIndex(lines, eventID);
  const result = applyAutomationOutput(document, {
    lines, selection: [selectedIndex], active: selectedIndex, undoPoint: "",
  }, projection);

  assert.equal(result.tracks[0].id, "custom-effects-track");
  assert.equal(result.tracks[0].name, "Custom effects");
  assert.deepEqual(result.tracks[0].ja, { hidden: true, style: "JP" });
  assert.deepEqual(result.tracks[0].zh, { hidden: false, style: "Main" });
  assert.equal(result.tracks[0].hja, 57);
  assert.equal(result.tracks[0].hzh, 63);
  assert.equal(result.tracks[0].segs[0].zh, "changed line");
});

test("An Automation text edit keeps default-track rows on the default track", () => {
  const document = importAssDocument(fixture);
  const [eventID] = document.eventOrder;
  const segment = { id: "default-segment", t0: 1, t1: 2, ja: "", zh: "first line", ass_event_ids: { zh: eventID } };
  const projection = {
    segs: [segment], tracks: [],
    trackMeta: {
      name: "Default lane",
      ja: { hidden: true, style: "JP" }, zh: { hidden: false, style: "Main" },
    },
  };
  const input = automationInput(document, { selectedEventIDs: new Set([eventID]), activeEventID: eventID });
  const lines = input.lines.map(line => ({ ...line }));
  eventRow(lines, eventID).text = "changed line";
  const selectedIndex = tableIndex(lines, eventID);
  const result = applyAutomationOutput(document, {
    lines, selection: [selectedIndex], active: selectedIndex, undoPoint: "",
  }, projection);

  assert.equal(result.segs.length, 1);
  assert.equal(result.segs[0].id, "default-segment");
  assert.equal(result.segs[0].zh, "changed line");
  assert.deepEqual(result.tracks, []);
  assert.equal(result.trackMeta?.name, "Default lane");
});

test("An Automation timing overlap updates the shared row in place and keeps track configuration", () => {
  const document = importAssDocument(fixture.replace(
    "Comment: 3,0:00:02.00,0:00:03.00,Main,,0000,0000,0000,,keep-two,second line",
    "Dialogue: 3,0:00:03.00,0:00:04.00,Main,Actor,0000,0000,0000,,keep-two,second line",
  ));
  const [firstID, secondID] = document.eventOrder;
  const projection = {
    segs: [
      { id: "first-segment", t0: 1, t1: 2, ja: "", zh: "first line", ass_event_ids: { zh: firstID } },
      { id: "second-segment", t0: 3, t1: 4, ja: "", zh: "second line", ass_event_ids: { zh: secondID } },
    ],
    tracks: [],
    trackMeta: {
      name: "Default lane",
      ja: { hidden: true, style: "JP" }, zh: { hidden: false, style: "Main" },
    },
  };
  const input = automationInput(document, { selectedEventIDs: new Set([secondID]), activeEventID: secondID });
  const lines = input.lines.map(line => ({ ...line }));
  const selectedLine = eventRow(lines, secondID);
  selectedLine.start_time = 1500;
  selectedLine.end_time = 2500;
  const selectedIndex = tableIndex(lines, secondID);
  const result = applyAutomationOutput(document, {
    lines, selection: [selectedIndex], active: selectedIndex, undoPoint: "",
  }, projection);

  assert.deepEqual(result.segs.map(segment => segment.id), ["first-segment", "second-segment"]);
  assert.deepEqual(result.tracks, []);
  assert.equal(result.segs[1].t0, 1.5);
  assert.equal(result.segs[1].t1, 2.5);
  assert.deepEqual(result.trackMeta, projection.trackMeta,
    "Aeg edits the shared row's time without repartitioning the NNK default track");
});

test("An Automation edit preserves unrelated shared rows and the default track settings", () => {
  const document = importAssDocument(fixture);
  const [eventID] = document.eventOrder;
  const projection = {
    segs: [
      { id: "bound-segment", t0: 1, t1: 2, ja: "", zh: "first line", ass_event_ids: { zh: eventID } },
      { id: "unsafe-segment", t0: 1.25, t1: 1.75, ja: "", zh: "retained", ass_event_ids: {} },
    ],
    tracks: [],
    trackMeta: {
      name: "Default lane",
      ja: { hidden: true, style: "JP" }, zh: { hidden: false, style: "Main" },
    },
  };
  const input = automationInput(document, { selectedEventIDs: new Set([eventID]), activeEventID: eventID });
  const lines = input.lines.map(line => ({ ...line }));
  eventRow(lines, eventID).text = "changed line";
  const selectedIndex = tableIndex(lines, eventID);
  const result = applyAutomationOutput(document, {
    lines, selection: [selectedIndex], active: selectedIndex, undoPoint: "",
  }, projection);

  assert.deepEqual(result.segs.map(segment => segment.id), ["bound-segment", "unsafe-segment"]);
  assert.equal(result.segs[0].zh, "changed line");
  assert.equal(result.tracks.length, 0);
  assert.deepEqual(result.trackMeta, projection.trackMeta);
  assert.deepEqual(
    [result.segs[1].id, result.segs[1].t0, result.segs[1].t1, result.segs[1].ja, result.segs[1].zh],
    [projection.segs[1].id, projection.segs[1].t0, projection.segs[1].t1, projection.segs[1].ja, projection.segs[1].zh],
    "an unbound common row keeps its identity, timing, and body",
  );
});

test("An Automation Style edit keeps the custom track and stores a common row Style override", () => {
  const document = importAssDocument(fixture);
  const [eventID] = document.eventOrder;
  const projection = {
    segs: [],
    tracks: [{
      id: "custom-effects-track", name: "Custom effects",
      ja: { hidden: true, style: "JP" }, zh: { hidden: false, style: "Main" },
      hja: 57, hzh: 63,
      segs: [{ id: "custom-segment", t0: 1, t1: 2, ja: "", zh: "first line", ass_event_ids: { zh: eventID } }],
    }],
    trackMeta: null,
  };
  const input = automationInput(document, { selectedEventIDs: new Set([eventID]), activeEventID: eventID });
  const lines = input.lines.map(line => ({ ...line }));
  eventRow(lines, eventID).style = "ChangedStyle";
  const selectedIndex = tableIndex(lines, eventID);
  const result = applyAutomationOutput(document, {
    lines, selection: [selectedIndex], active: selectedIndex, undoPoint: "",
  }, projection);

  assert.equal(result.tracks.length, 1);
  assert.equal(result.tracks[0].id, "custom-effects-track");
  assert.equal(result.tracks[0].zh.style, "Main");
  assert.deepEqual(result.tracks[0].segs[0].style, { zh: "ChangedStyle" });
  assert.equal(result.tracks[0].segs[0].ass_event_ids.zh, eventID);
});
