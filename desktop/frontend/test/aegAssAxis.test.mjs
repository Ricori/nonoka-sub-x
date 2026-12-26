import assert from "node:assert/strict";
import test from "node:test";

import {
  createAssAxisSource, parseAssDocumentAxis, taskAxisForRequest,
} from "../src/subtitles/assAxis.ts";
import { importAssDocument } from "../src/subtitles/sharedDocument.ts";

const ass = (events, format = "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text") =>
  `[Script Info]\nScriptType: v4.00+\n\n[Events]\n${format}\n${events.join("\n")}\n`;

const dialogue = (start, end, style, text) => `Dialogue: 0,${start},${end},${style},,0,0,0,,${text}`;

test("ASS task rows split only after the native grouped classifier chooses the default kind", () => {
  const document = importAssDocument(ass([
    dialogue("0:00:01.00", "0:00:02.00", "JP", "こんにちは"),
    dialogue("0:00:01.00", "0:00:02.00", "CN", "你好"),
    ...["第一句", "第二句", "第三句", "第四句"].map(text =>
      dialogue("0:00:03.00", "0:00:04.00", "CN", text)),
  ]));

  const imported = parseAssDocumentAxis(document);
  const source = createAssAxisSource(document, { preserveSourceIdentity: true });
  const ordinaryNnkRows = createAssAxisSource(document).forKind("ja").rows;
  const taskRows = source.forKind("ja");

  assert.equal(imported.kind, "bi",
    "native grouping combines the same-time group before calculating the 30% signal");
  assert.equal(taskRows.rows.length, 6,
    "the actual rows are built from each source Event after classification");
  assert.equal(source.nativeParse.rows.length, 2,
    "the classifier summary keeps the native two-row grouped count");
  assert.equal(taskRows.parts.length, taskRows.rows.length,
    "custom source rows and their recolumning parts stay index-aligned");
  assert.equal(taskRows.sourceAssTexts?.length, taskRows.rows.length,
    "custom source rows and raw ASS text stay index-aligned");
  assert.deepEqual(taskRows.rows.map(row => row.source_ass_event_id), document.eventOrder,
    "same-time source Events retain their original event order");
  assert.ok(taskRows.rows.every(row => typeof row.id === "string" && row.id),
    "each local ASS source row has an identity before the result is projected");
  assert.equal(new Set(taskRows.rows.map(row => row.id)).size, taskRows.rows.length,
    "same-time source Events receive distinct row identities");
  assert.ok(ordinaryNnkRows.every(row => !row.id),
    "ordinary NNK axes keep native row identity local to the imported ASS");
  assert.deepEqual(ordinaryNnkRows.map(row => [row.source_ass_event_id, row.source_ass_style]),
    document.eventOrder.map((id, index) => [id, document.events[index].fields.style]),
    "ordinary empty and Japanese axes retain their existing ASS Event and Style metadata");
  assert.deepEqual(taskRows.rows.map(row => row.id), source.forKind("ja").rows.map(row => row.id),
    "changing task kind on the same parsed source keeps each local row identity");
  assert.deepEqual(taskRows.rows.map(row => row.id), createAssAxisSource(importAssDocument(ass([
    dialogue("0:00:01.00", "0:00:02.00", "JP", "こんにちは"),
    dialogue("0:00:01.00", "0:00:02.00", "CN", "你好"),
    ...["第一句", "第二句", "第三句", "第四句"].map(text =>
      dialogue("0:00:03.00", "0:00:04.00", "CN", text)),
  ])), { preserveSourceIdentity: true }).forKind("ja").rows.map(row => row.id),
  "reopening the same ASS source recreates the same local row identities");
  const requestAxis = taskAxisForRequest({ kind: taskRows.kind, rows: taskRows.rows });
  assert.ok(requestAxis.rows.every(row => !row.id && !row.source_ass_event_id && !row.source_ass_style),
    "local row identity and ASS metadata remain outside the NNK request");
});

test("ambiguous same-time bilingual Events stay separate and Japanese task rows keep IDs and Styles", () => {
  const document = importAssDocument(ass([
    dialogue("0:00:01.00", "0:00:02.00", "JP A", "こんにちは"),
    dialogue("0:00:01.00", "0:00:02.00", "JP B", "おはよう"),
    dialogue("0:00:01.00", "0:00:02.00", "CN", "你好"),
  ]));

  const ambiguous = parseAssDocumentAxis(document, "bi").rows;
  const japanese = createAssAxisSource(document, { preserveSourceIdentity: true }).forKind("ja").rows;

  assert.equal(ambiguous.length, 3);
  assert.equal(ambiguous.some(row => row.ass_event_ids?.ja && row.ass_event_ids?.zh), false,
    "two Japanese candidates make timestamp-only pairing ambiguous");
  assert.deepEqual(japanese.map(row => [row.t0, row.t1, row.ja, row.source_ass_event_id, row.source_ass_style]), [
    [1, 2, "こんにちは", "event-0", "JP A"],
    [1, 2, "おはよう", "event-1", "JP B"],
    [1, 2, "你好", "event-2", "CN"],
  ], "a selected Japanese axis keeps every Event as an independent task row");
});

test("task request axes omit local ASS row identity, Style, and Aeg extension metadata", () => {
  const axis = {
    kind: "ja",
    filename: "source.ass",
    aeg_import: true,
    aeg_document: { schema: 1, body_format: "ass", events: [], nodes: [] },
    source_styles: "[V4+ Styles]\nStyle: Main,Arial\n",
    rows: [{
      id: "aeg-row-4", t0: 1, t1: 2, ja: "こんにちは", zh: "", spk: "Private ASS Style",
      source_ass_event_id: "event-4", source_ass_style: "Main",
    }],
  };

  assert.deepEqual(taskAxisForRequest(axis), {
    kind: "ja",
    filename: "source.ass",
    rows: [{ t0: 1, t1: 2, ja: "こんにちは", zh: "", spk: "" }],
  }, "source ASS IDs and Styles remain local and never enter the FineSub task request");
});

test("only the Aeg Japanese ASS request uses native same-start duration order", () => {
  const axis = {
    kind: "ja",
    filename: "source.ass",
    aeg_import: true,
    rows: [
      { id: "long", source_ass_event_id: "event-long", t0: 1, t1: 3, ja: "long", zh: "", spk: "Blue" },
      { id: "short", source_ass_event_id: "event-short", t0: 1, t1: 2, ja: "short", zh: "", spk: "Red" },
    ],
  };

  assert.deepEqual(taskAxisForRequest(axis, { nativeAssEventOrder: true }).rows.map(row => [row.t0, row.t1, row.ja, row.spk]), [
    [1, 2, "short", ""],
    [1, 3, "long", ""],
  ]);
  assert.deepEqual(axis.rows.map(row => row.id), ["long", "short"], "local source order is not mutated");
});
