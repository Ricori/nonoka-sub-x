import assert from "node:assert/strict";
import test from "node:test";
import { prepareAegDirectAssImport, buildAegSharedDocument } from "../src/aeg-editor/aegDocumentFormat.ts";
import { importAssDocument } from "../src/subtitles/sharedDocument.ts";
import { DEFAULT_STYLE_SHEET } from "../src/subtitles/constants.ts";
import { addSubtitles, rowTracks } from "../src/subtitles/addTracks.ts";
import { editableAegRows } from "../src/subtitles/aegNnk.ts";
import { documentAss, documentSrt } from "../src/subtitles/document.ts";
import { openedAss, planAssOpen } from "../src/subtitles/ass/opened.ts";
import { setLaneText } from "../src/subtitles/richText.ts";
import { configureEditorSession, setLoadedDocument } from "../src/editor/session.ts";
import { docStore } from "../src/editor/store/docStore.ts";
import { selStore } from "../src/editor/store/selectionStore.ts";
import { playStore } from "../src/editor/store/playStore.ts";
import { doSave, markDirty } from "../src/editor/store/saveStore.ts";
import { mapSegs, mapDocumentTracks } from "../src/editor/lib/screenTextDoc.ts";
import { loadOpenedAss } from "../src/editor/lib/assBase.ts";
import { buildAss, buildPreviewAss } from "../src/editor/lib/assBuild.ts";
import { buildSrt } from "../src/editor/lib/srtBuild.ts";
import { splitAtPlayhead, mergeNext, deleteSegment } from "../src/editor/lib/edits.ts";
import { setStyleSheet } from "../src/editor/ass.ts";
import { fmt } from "../src/editor/utils.ts";

const ass = [
  "[Script Info]", "PlayResX: 1280", "PlayResY: 720",
  "[V4+ Styles]", "Format: Name, Fontname, Fontsize",
  "Style: Label,Arial,40", "Style: Other,Arial,30",
  "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  "Comment: 0,0:00:00.00,0:00:00.00,Label,,0,0,0,template line,NewTemplate",
  "Dialogue: 2,0:00:01.00,0:00:03.80,Label,Tom,1,2,3,,{\\b1}Hello, world{\\b0}\\Nagain",
  "Dialogue: 1,0:00:03.00,0:00:04.00,Other,Sam,0,0,0,,Second",
  "Dialogue: 1,0:00:03.00,0:00:04.00,,Sam,0,0,0,,Private",
  "[Fonts]", "fontname: foo.ttf", "abcdef", "",
].join("\r\n");

function fixture() {
  const p = prepareAegDirectAssImport(importAssDocument(ass), [], true);
  const note = p.aegDocument.events.at(-1);
  note.kind = "Comment";
  note.prefix = "Comment: ";
  return JSON.parse(JSON.stringify({
    schema: 1, video_id: "loc_roundtrip", rev: 0, title: "Aeg",
    styles: p.styles, aeg_document: p.aegDocument, subtitles: p.rows, tracks: [],
    track_meta: { name: "Default", ja: { hidden: false, style: "origin" }, zh: { hidden: false, style: "cn" } },
  }));
}

async function load(base) {
  configureEditorSession({ media: { id: base.video_id }, onSaved() {} });
  setLoadedDocument(base);
  await loadOpenedAss(base.video_id, base);
  setStyleSheet(base.styles);
  const data = editableAegRows(base);
  docStore.set({
    rev: base.rev, title: base.title, styles: base.styles, effects: [],
    segs: mapSegs(data.subtitles, true), tracks: mapDocumentTracks(data.tracks, true), trackMeta: data.track_meta,
  });
  return docStore.get().segs;
}

async function save() {
  let sent;
  markDirty();
  await doSave({ save: async (_, payload) => {
    sent = JSON.parse(JSON.stringify(payload));
    return { ...sent, rev: sent.rev + 1 };
  } });
  assert.ok(sent);
  return sent;
}

test("NNK loads raw ASS, preserves overlaps, comments and blank Style, and writes only the edited row", async () => {
  const base = fixture();
  const rows = await load(base);
  assert.deepEqual(rows.map(r => r.t1), [3.8, 4, 4]);
  assert.equal(rows[0].zh, "Hello, world\nagain");
  assert.equal(rows[2].style.zh, "");
  setLaneText(rows[1], "zh", "Edited");
  const saved = await save();
  assert.deepEqual(saved.aeg_document, base.aeg_document);
  assert.equal(saved.subtitles[0].zh, base.subtitles[0].zh);
  assert.deepEqual(saved.subtitles.map(r => r.t1), [3.8, 4, 4]);
  assert.deepEqual(buildAegSharedDocument(saved).document.events.map(e => e.text),
    ["NewTemplate", base.subtitles[0].zh, "Edited", "Private"]);
});

test("same-time duplicates keep their own track, event order and empty Style across an edit", async () => {
  const base = fixture();
  const pair = base.subtitles.splice(1);
  pair[0].zh = pair[1].zh = "Same text";
  const track = { id: "guest", name: "Guest", segs: pair,
    ja: { hidden: true, style: "origin" }, zh: { hidden: false, style: "cn" } };
  base.tracks.push(track);
  const events = base.aeg_document.events;
  [events[2], events[3]] = [events[3], events[2]];
  await load(base);
  const [first, note] = docStore.get().tracks[0].segs;
  setLaneText(first, "zh", "Only this one");
  setLaneText(first, "ja", "New side");
  assert.equal(note.t1, 4);
  const saved = await save();
  const reopened = buildAegSharedDocument(saved).document;
  assert.deepEqual(reopened.events.slice(2).map(e => [e.kind, e.text, e.fields.style]), [
    ["Comment", "Same text", ""], ["Dialogue", "Only this one", "Other"], ["Dialogue", "New side", "origin"],
  ]);
  assert.equal(saved.tracks[0].id, "guest");
  assert.equal(saved.aeg_document.events.at(-1).segment_id, first.id);
  assert.doesNotMatch(documentAss(saved), /Dialogue: .*New side/);
  assert.equal(documentSrt(saved, "ja"), "");
});

test("NNK deletion, insertion, repeated saves and Aeg reopen preserve row and event identity", async () => {
  const base = fixture();
  const rows = await load(base);
  selStore.set({ curTrack: -1, sel: 1, selSet: new Set([rows[1]]) });
  deleteSegment();
  rows.push({ t0: 5, t1: 6, ja: "New original", zh: "New translation" });
  const first = await save();
  const second = await save();
  const id = first.subtitles.at(-1).id;
  assert.ok(id);
  assert.equal(second.subtitles.at(-1).id, id);
  assert.deepEqual(first.aeg_document, second.aeg_document);
  assert.equal(first.aeg_document.events.some(e => e.segment_id === base.subtitles[1].id), false);
  assert.deepEqual(first.aeg_document.events.filter(e => e.segment_id === id).map(e => e.side), ["ja", "zh"]);
  const reopened = buildAegSharedDocument(second).document;
  assert.deepEqual(reopened.events.map(e => e.text),
    ["NewTemplate", base.subtitles[0].zh, "Private", "New original", "New translation"]);
  assert.equal(reopened.nodes.filter(n => n.kind === "event").length, reopened.events.length);
});

test("NNK splitting and merging preserve ASS order, actor, layer, inline tags and timing", async () => {
  const base = fixture();
  const rows = await load(base);
  selStore.set({ curTrack: -1, sel: 0, selSet: new Set([rows[0]]) });
  playStore.set({ t: 2 });
  splitAtPlayhead();
  const split = await save();
  const events = buildAegSharedDocument(split).document.events;
  assert.equal(events.length, 5);
  assert.equal(events[1].id, base.aeg_document.events[1].id);
  assert.equal(events[2].fields.name, "Tom");
  assert.equal(events[2].fields.layer, "2");
  assert.equal(events[2].fields.start, "0:00:02.00");
  assert.ok(events[2].text.includes("\\b1"));
  assert.notEqual(split.subtitles[0].id, split.subtitles[1].id);
  mergeNext();
  const merged = await save();
  assert.equal(merged.aeg_document.events.length, 4);
  assert.equal(merged.subtitles[0].t1, 3.8);
  assert.equal(buildAegSharedDocument(merged).document.events[1].id, events[1].id);
});

test("editor preview, ASS and SRT and batch export use current Aeg data even with stale ass_import", async () => {
  const base = fixture();
  const old = ass.replace("NewTemplate", "OldTemplate");
  const ref = { sha: "123456789abcdef0", encoding: "utf-8", bom: false, file: "old.ass", passthrough: [[0, 0]] };
  base.ass_import = ref;
  [base.aeg_document.events[1], base.aeg_document.events[2]] = [base.aeg_document.events[2], base.aeg_document.events[1]];
  await load(base);
  for (const text of [documentAss(base, "", undefined, {}, openedAss(old, ref)), buildAss(), buildPreviewAss()]) {
    assert.match(text, /NewTemplate/);
    assert.doesNotMatch(text, /OldTemplate/);
    assert.match(text, /Comment: .*,,Private/);
    assert.doesNotMatch(text, /Dialogue: .*Private/);
    assert.ok(text.includes("{\\b1}Hello"));
    assert.ok(text.indexOf("Second") < text.indexOf("Hello"));
    assert.ok(text.includes("fontname: foo.ttf"));
  }
  for (const srt of [documentSrt(base, "zh"), buildSrt("zh")]) {
    assert.doesNotMatch(srt, /Private|Template|\\N|\\b1/);
    assert.match(srt, /Hello, world.*\nagain/);
  }
  base.track_meta.zh.hidden = true;
  assert.doesNotMatch(documentAss(base), /^Dialogue:/m);
  assert.equal(documentSrt(base, "zh"), "");
});

test("editing the ASS style table and a tagged line in NNK keeps the Aeg nodes resolvable", async () => {
  const base = fixture();
  const rows = await load(base);
  setLaneText(rows[0], "zh", "Hello, Alice\nagain");
  docStore.set({ styles: base.styles.replace("Style: Other,", "Style: Renamed,") });
  rows[1].style.zh = "Renamed";
  const saved = await save();
  const reopened = buildAegSharedDocument(saved).document;
  assert.ok(reopened.events[1].text.includes("\\b1"));
  assert.ok(reopened.events[1].text.includes("\\Nagain"));
  assert.equal(reopened.events[2].fields.style, "Renamed");
  assert.match(documentAss(saved), /Style: Renamed,/);
});

test("imported ASS output includes the derived speaker style and leaves stored styles unchanged", () => {
  const source = DEFAULT_STYLE_SHEET + "\n" + ass.slice(ass.indexOf("[Events]"));
  const p = planAssOpen("sample.ass", { text: source, encoding: "utf-8", bom: false });
  p.document.tracks.push({ id: "diar2", name: "s2", zh: { hidden: false, style: "cn" },
    ja: { hidden: true, style: "origin" }, segs: [{ t0: 5, t1: 6, ja: "", zh: "speaker2" }] });
  for (const render of [true, false]) {
    const text = documentAss(p.document, "", undefined, { render }, openedAss(source, p.ass));
    assert.match(text, /Style: cn s2 1E4E8C,.*&H008C4E1E/);
    assert.match(text, /Dialogue: .*cn s2 1E4E8C,.*speaker2/);
    assert.doesNotMatch(p.document.styles, /1E4E8C/);
    assert.equal(p.document.tracks.at(-1).zh.style, "cn");
  }
});

test("centisecond display agrees with ASS at decimal boundaries and minute rollover", () => {
  assert.deepEqual([1.2, 0.29, 0.58, 59.999, -1].map(fmt), ["00:01.20", "00:00.29", "00:00.58", "01:00.00", "00:00.00"]);
});

test("NNK save skips positioned OCR tracks, sanitizes Actor/Effect commas, preserves aeg_source_reference, and refreshes split bindings", async () => {
  const base = fixture();
  base.subtitles[0].aeg_source_reference = { text: "detached ja", lowConfidence: true };
  base.tracks.push({
    id: "ocr1",
    name: "文字识别 1",
    source: { kind: "screen-text", task: "t1", region: "r1", label: "r1", hash: "abc" },
    ja: { hidden: true, style: null },
    zh: { hidden: false, style: "文字识别 1", output: true },
    hja: 56, hzh: 56,
    segs: [{ id: "ocr-seg-1", t0: 1, t1: 2, ja: "看板", zh: "招牌", pos: { x: 0.5, y: 0.2, an: 8 } }],
  });
  const rows = await load(base);
  rows[0].ass.zh = { ...rows[0].ass.zh, actor: "Tom, Jr\nLine", effect: "fx,1\n2" };
  selStore.set({ curTrack: -1, sel: 0, selSet: new Set([rows[0]]) });
  playStore.set({ t: 2 });
  splitAtPlayhead();
  const afterSplit = await save();
  assert.equal(afterSplit.aeg_document.events.some(e => e.segment_id === "ocr-seg-1"), false);
  assert.equal(afterSplit.subtitles[0].aeg_source_reference?.text, "detached ja");
  assert.equal(afterSplit.tracks[0].zh.output, true);
  assert.doesNotMatch(afterSplit.aeg_document.events[1].fields.name, /[,\r\n]/);
  assert.doesNotMatch(afterSplit.aeg_document.events[1].fields.effect, /[,\r\n]/);

  // Delete the parent row, save, then split the child: child must retain a valid src binding.
  selStore.set({ curTrack: -1, sel: 0, selSet: new Set([docStore.get().segs[0]]) });
  deleteSegment();
  await save();
  selStore.set({ curTrack: -1, sel: 0, selSet: new Set([docStore.get().segs[0]]) });
  playStore.set({ t: 2.8 });
  splitAtPlayhead();
  const afterSecondSplit = await save();
  const grandchild = buildAegSharedDocument(afterSecondSplit).document.events[2];
  assert.equal(grandchild.fields.layer, "2");
});

test("batch export honors aeg_document.show_original === false and openAegForNnk tolerates raw Dialogue before Format:", () => {
  const base = fixture();
  base.subtitles[0].ja = "Hidden original";
  base.aeg_document.events.push({
    id: "ja-0", kind: "Dialogue", prefix: "Dialogue: ", ending: "\r\n",
    format: base.aeg_document.events[1].format,
    fields: { ...base.aeg_document.events[1].fields },
    segment_id: base.subtitles[0].id, side: "ja",
  });
  const lastEventNodeIdx = base.aeg_document.nodes.findLastIndex(n => n.kind === "event");
  base.aeg_document.nodes.splice(lastEventNodeIdx + 1, 0, { kind: "event", eventId: "ja-0", ending: "\r\n" });
  base.aeg_document.show_original = false;
  assert.doesNotMatch(documentAss(base), /Dialogue: .*Hidden original/);
  assert.equal(documentSrt(base, "ja"), "");

  // Raw Dialogue line appearing before Format: in [Events] stays passthrough.
  const eventsIdx = base.aeg_document.nodes.findIndex(n => n.kind === "raw" && /^\s*\[events\]/i.test(n.text));
  base.aeg_document.nodes.splice(eventsIdx + 1, 0, {
    kind: "raw", text: "Dialogue: 0,0:00:00.00,0:00:01.00,Label,,0,0,0,,PreFormatRaw", ending: "\r\n",
  });
  const exported = documentAss(base);
  assert.match(exported, /PreFormatRaw/);
  assert.match(exported, /Hello, world/);
});

test("adding tracks binds both new languages without modifying existing Aeg events", () => {
  const base = fixture();
  const original = structuredClone(base);
  const added = rowTracks([{ t0: 5, t1: 6, ja: "Original", zh: "Translation" }]);
  const saved = addSubtitles(base, base.styles, added, "extra.srt");
  assert.deepEqual(base, original);
  const id = saved.tracks.at(-1).segs[0].id;
  assert.ok(id);
  const events = saved.aeg_document.events;
  assert.deepEqual(events.slice(0, original.aeg_document.events.length), original.aeg_document.events);
  assert.deepEqual(events.filter(event => event.segment_id === id).map(event => event.side).sort(), ["ja", "zh"]);
  const reopened = buildAegSharedDocument(saved).document;
  assert.deepEqual(reopened.events.slice(-2).map(event => event.text).sort(), ["Original", "Translation"]);
});
