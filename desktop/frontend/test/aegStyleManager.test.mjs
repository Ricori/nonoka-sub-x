import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createFrontendSsrServer, loadFrontendReact } from "./helpers/viteSsr.mjs";
import { importAssDocument, exportAssDocument } from "../src/subtitles/sharedDocument.ts";
import { readAssText } from "../src/subtitles/readAssText.ts";
import {
  deleteAegStyleDefinition, renameAegStyleDefinition, copyAegStyleDefinition,
  createAegStyleDefinition, updateAegStyleDefinition, reorderAegStyleDefinitions,
  aegStyleRenameHasReferences, aegStyleStorageName, setAegStyleStorageName, normalizeAegStyleEditorFields,
  parseAegStyleClipboard, serializeAegStyleClipboard, buildAegStylePreviewAss, resolveAegStylePreviewViewport, newAegStyleFields,
  completeAegStyleEditorFields, getAegSystemFontBytes, getAegSystemFontFamilies, AEG_STYLE_ENCODING_OPTIONS,
  adjustAegStyleNumber, canAdjustAegStyleNumber, formatAegStyleNumberDisplay,
} from "../src/aeg-editor/aegStyleManager.ts";
import {
  DEFAULT_AEG_STYLE_EDITOR_PREFERENCES, parseAegStyleEditorPreferences,
} from "../src/aeg-editor/aegStyleEditorPreferences.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

test("ASS file import decodes BOM text, UTF-8, and legacy GBK", async () => {
  const fileOf = values => {
    const bytes = Uint8Array.from(values);
    return { arrayBuffer: async () => bytes.buffer };
  };
  assert.equal(await readAssText(fileOf([0xef, 0xbb, 0xbf, 0x41, 0x53, 0x53])), "ASS");
  assert.equal(await readAssText(fileOf([0xff, 0xfe, 0x41, 0x00, 0x53, 0x00, 0x53, 0x00])), "ASS");
  assert.equal(await readAssText(fileOf([0xfe, 0xff, 0x00, 0x41, 0x00, 0x53, 0x00, 0x53])), "ASS");
  assert.equal(await readAssText(fileOf([0x41, 0x53, 0x53])), "ASS");
  assert.equal(await readAssText(fileOf([0xd6, 0xd0, 0xce, 0xc4])), "中文");
});

test("an unedited numeric Style survives Apply and reopen with its original ASS values", () => {
  const source = `[V4+ Styles]\nFormat: Name, Fontname, Outline, Shadow, ScaleX, ScaleY, Angle, Spacing\nStyle: Main,Arial,2.34567890123456789,0.050000000000000007,100.125,99.875,0.000000000000000123,0.1234567890123456789\n`;
  const document = importAssDocument(source);
  const initialFields = completeAegStyleEditorFields(document.styles[0].fields);
  const applied = updateAegStyleDefinition(document, document.styles[0].id, initialFields);
  const saved = exportAssDocument(applied);
  const reopenedFields = completeAegStyleEditorFields(importAssDocument(saved).styles[0].fields);

  for (const key of ["outline", "shadow", "scalex", "scaley", "angle", "spacing"]) {
    assert.equal(reopenedFields[key], initialFields[key], `${key} retains its original ASS string after Apply/reopen`);
  }
  assert.match(saved, /100\.125,99\.875,0\.1234567890123456789,0\.000000000000000123,1,2\.34567890123456789,0\.050000000000000007/);
});

test("deleting a document Style keeps Event.Style and reset-tag references intact", () => {
  const source = `[V4+ Styles]\nFormat: Name, Fontname, Fontsize, VendorFlag\nStyle: Main,Arial,48,keep-me\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Main,,0,0,0,,{\\rMain\\pos(10,20)\\future(keep)}text\n`;
  const document = importAssDocument(source);
  const updated = deleteAegStyleDefinition(document, document.styles[0].id);

  assert.equal(exportAssDocument(updated), `[V4+ Styles]\nFormat: Name, Fontname, Fontsize, VendorFlag\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Main,,0,0,0,,{\\rMain\\pos(10,20)\\future(keep)}text\n`);
  assert.equal(exportAssDocument(document), source, "the source snapshot remains usable by Cancel and Undo");
});

test("renaming a used document Style can update Event.Style and exact reset tags", () => {
  const source = `[V4+ Styles]\nFormat: Name, Fontname, Fontsize, VendorFlag\nStyle: Main,Arial,48,keep-me\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Main,,0,0,0,,{\\rMain\\pos(10,20)\\future(keep)}text\nComment: 0,0:00:02.00,0:00:03.00,Other,,0,0,0,,{\\rMain}comment\n`;
  const document = importAssDocument(source);
  const result = renameAegStyleDefinition(document, document.styles[0].id, "Main New", "update");

  assert.deepEqual(result.changedEventIDs, ["event-0"]);
  assert.equal(exportAssDocument(result.document), source
    .replace("Style: Main,Arial", "Style: Main New,Arial")
    .replace(",Main,,0,0,0,,{\\rMain\\pos", ",Main New,,0,0,0,,{\\rMain New\\pos")
    .replace("{\\rMain}comment", "{\\rMain New}comment"));
});

test("selected installed font faces yield font bytes for the draft preview", async () => {
  const fontBytes = await getAegSystemFontBytes([
    { family: "Arial", blob: async () => ({ arrayBuffer: async () => Uint8Array.from([1, 2]).buffer }) },
    { family: "Arial", blob: async () => ({ arrayBuffer: async () => Uint8Array.from([3]).buffer }) },
    { family: "Noto Sans", blob: async () => ({ arrayBuffer: async () => Uint8Array.from([4]).buffer }) },
  ], " arial ");
  assert.deepEqual(fontBytes.map(bytes => [...bytes]), [[1, 2], [3]]);
  assert.deepEqual(await getAegSystemFontBytes([{ family: "Arial" }], "Arial"), []);
});

test("Style name normalization precedes duplicate checks and Yes reference updates", () => {
  const source = `[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Main,Arial,48

[Events]
Format: Layer, Start, End, Style, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Main,{\\rMain\\future(a,b)}text, with comma
`;
  const document = importAssDocument(source);
  const styleID = document.styles[0].id;
  assert.equal(aegStyleRenameHasReferences(document, styleID, "New,Style"), true);
  const renamed = renameAegStyleDefinition(document, styleID, "New,Style", "update");

  assert.equal(renamed.document.styles[0].fields.name, "New;Style");
  assert.equal(renamed.document.events[0].fields.style, "New;Style");
  assert.equal(renamed.document.events[0].text, "{\\rNew;Style\\future(a,b)}text, with comma");
  assert.deepEqual(renamed.changedEventIDs, ["event-0"]);

  const kept = renameAegStyleDefinition(document, styleID, "New,Style", "keep");
  assert.equal(kept.document.styles[0].fields.name, "New;Style");
  assert.equal(kept.document.events[0].fields.style, "Main");
  assert.equal(kept.document.events[0].text, "{\\rMain\\future(a,b)}text, with comma");
  assert.equal(renameAegStyleDefinition(document, styleID, "New,Style", "cancel"), null);

  const collision = importAssDocument(`[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Main,Arial,48
Style: New;Style,Arial,48
`);
  const mainID = collision.styles[0].id;
  assert.throws(() => renameAegStyleDefinition(collision, mainID, "New,Style", "update"), /New;Style/);
  assert.throws(() => updateAegStyleDefinition(collision, mainID, { name: "New,Style" }), /New;Style/);
});

test("editing a partial custom Format fills Aeg defaults and preserves vendor columns", () => {
  const document = importAssDocument(`[V4+ Styles]
Format: Name, Fontname, VendorFlag
Style: Main,Arial,keep-me
`);
  const style = document.styles[0];
  const fields = completeAegStyleEditorFields(style.fields);

  assert.equal(fields.fontsize, "48");
  assert.equal(fields.marginl, "10");
  assert.equal(fields.borderstyle, "1");
  const updated = updateAegStyleDefinition(document, style.id, fields);
  assert.ok(updated.styles[0].format.some(field => field.toLowerCase() === "fontsize"));
  assert.equal(updated.styles[0].fields.vendorflag, "keep-me");
  assert.match(exportAssDocument(updated), /Style: Main,Arial,48,/);
  assert.match(exportAssDocument(updated), /keep-me/);
});

test("catalog Apply stays in memory and switching catalogs reloads the saved snapshot", async t => {
  const server = await createFrontendSsrServer(t, { root });
  const { aegStyleCatalogStore, applyAegStyleCatalogInMemory, reloadAegStyleCatalogFromSaved } =
    await server.ssrLoadModule("/src/aeg-editor/store/aegStyleCatalogStore.ts");
  const savedCatalogs = { A: "saved A", B: "saved B" };
  aegStyleCatalogStore.set({ catalogs: { ...savedCatalogs }, savedCatalogs: { ...savedCatalogs }, selected: "A", loaded: true });

  applyAegStyleCatalogInMemory("A", "applied but not saved");
  assert.equal(aegStyleCatalogStore.get().catalogs.A, "applied but not saved");
  assert.equal(aegStyleCatalogStore.get().savedCatalogs.A, "saved A");

  const selected = reloadAegStyleCatalogFromSaved("B");
  assert.deepEqual(selected, savedCatalogs);
  assert.equal(aegStyleCatalogStore.get().catalogs.A, "saved A", "switching away discards cancelled Apply changes");
  assert.equal(aegStyleCatalogStore.get().selected, "B");
});

test("auto-selecting a document catalog persists the saved snapshot without cancelled Apply data", async t => {
  const server = await createFrontendSsrServer(t, { root });
  const [{ aegStyleCatalogStore, applyAegStyleCatalogInMemory, persistAegStyleCatalogSelection }, { desktopPreferences }] =
    await Promise.all([
      server.ssrLoadModule("/src/aeg-editor/store/aegStyleCatalogStore.ts"),
      server.ssrLoadModule("/src/bridge/preferences.ts"),
    ]);
  const priorState = aegStyleCatalogStore.get();
  const originalSave = desktopPreferences.save;
  const savedCatalogs = { A: "saved A", B: "saved B" };
  const writes = [];
  t.after(() => {
    desktopPreferences.save = originalSave;
    aegStyleCatalogStore.set(priorState);
  });
  aegStyleCatalogStore.set({ catalogs: { ...savedCatalogs }, savedCatalogs: { ...savedCatalogs }, selected: "A", loaded: true });
  applyAegStyleCatalogInMemory("A", "applied but cancelled");
  desktopPreferences.save = async patch => {
    writes.push(structuredClone(patch));
    return {};
  };

  await persistAegStyleCatalogSelection("B");

  assert.deepEqual(writes, [{ aegStyleCatalogs: savedCatalogs, aegStyleCatalog: "B" }]);
  assert.deepEqual(aegStyleCatalogStore.get().catalogs, savedCatalogs);
  assert.equal(aegStyleCatalogStore.get().selected, "B");
});

test("catalog persistence serializes a pending Apply before a later catalog selection", async t => {
  const server = await createFrontendSsrServer(t, { root });
  const [{ aegStyleCatalogStore, saveAegStyleCatalogs, persistAegStyleCatalogSelection }, { desktopPreferences }] = await Promise.all([
    server.ssrLoadModule("/src/aeg-editor/store/aegStyleCatalogStore.ts"),
    server.ssrLoadModule("/src/bridge/preferences.ts"),
  ]);
  const priorState = aegStyleCatalogStore.get();
  const originalSave = desktopPreferences.save;
  const savedCatalogs = { A: "saved A", B: "saved B" };
  const writes = [];
  let releaseFirstSave;
  t.after(() => {
    desktopPreferences.save = originalSave;
    aegStyleCatalogStore.set(priorState);
  });
  aegStyleCatalogStore.set({ catalogs: { ...savedCatalogs }, savedCatalogs: { ...savedCatalogs }, selected: "A", loaded: true });
  desktopPreferences.save = async patch => {
    writes.push(structuredClone(patch));
    if (writes.length === 1) await new Promise(resolve => { releaseFirstSave = resolve; });
    return {};
  };

  const applySave = saveAegStyleCatalogs({ ...savedCatalogs, A: "applied A" }, "A");
  const switchSave = persistAegStyleCatalogSelection("B");
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(writes.length, 1, "the later selection waits for the pending Apply save");
  releaseFirstSave();
  await Promise.all([applySave, switchSave]);

  assert.deepEqual(writes.map(write => write.aegStyleCatalog), ["A", "B"]);
  assert.deepEqual(writes[1].aegStyleCatalogs, { A: "applied A", B: "saved B" },
    "catalog selection must use the latest saved content after earlier queued writes complete");
  assert.deepEqual(aegStyleCatalogStore.get().catalogs, { A: "applied A", B: "saved B" });
  assert.equal(aegStyleCatalogStore.get().selected, "B");
});

test("style preview serializes the full draft and leaves ASS override tags to libass", () => {
  const fields = { ...newAegStyleFields(), scalex: "125", scaley: "85", angle: "17", spacing: "2.5" };
  const ass = buildAegStylePreviewAss(fields, "第一行\\N{\\i1}斜体\\i\n第二行");
  assert.match(ass, /Style: Default,Arial,48,/);
  assert.match(ass, /,125,85,2\.5,17,1,2,2,5,0,0,0,1/);
  assert.match(ass, /,,\{\\q2\}第一行\\N\{\\i1\}斜体\\i\\N第二行/);
});

test("wide style preview keeps its libass PlayRes ratio matched to the live viewport", () => {
  const viewport = resolveAegStylePreviewViewport(448, 144, 1.5);
  assert.deepEqual(viewport, { width: 672, height: 216, playResX: 1120, playResY: 360 });
  assert.equal(viewport.width / viewport.height, viewport.playResX / viewport.playResY);
  const ass = buildAegStylePreviewAss(newAegStyleFields(), "Aegisub", viewport.playResX, viewport.playResY);
  assert.match(ass, /PlayResX: 1120\nPlayResY: 360/);
  assert.deepEqual(resolveAegStylePreviewViewport(0, 0), { width: 640, height: 360, playResX: 640, playResY: 360 });
});

test("renaming a used Style rebuilds the affected NNK lane from the shared ASS Event", async t => {
  const server = await createFrontendSsrServer(t, { root });
  const [docModule, projectionModule] = await Promise.all([
    server.ssrLoadModule("/src/aeg-editor/store/docStore.ts"),
    server.ssrLoadModule("/src/aeg-editor/document-adapter.ts"),
  ]);
  const source = `[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: Main,Arial,48\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Main,,0,0,0,,字幕\n`;
  const document = importAssDocument(source);
  const eventID = document.eventOrder[0];
  const initialTracks = (await server.ssrLoadModule("/src/subtitles/sharedDocument.ts"))
    .projectAssToNnkTracks(document).map(track => ({ ...track, hja: 44, hzh: 44 }));
  const sourceTrack = initialTracks.find(track => track.segs.some(segment =>
    Object.values(segment.ass_event_ids ?? {}).includes(eventID)));
  docModule.docStore.set({ segs: [], tracks: initialTracks, trackMeta: null, effects: [], assDocument: document });

  const renamed = renameAegStyleDefinition(document, document.styles[0].id, "Renamed", "update");
  assert.deepEqual(renamed.changedEventIDs, [eventID]);
  docModule.docStore.set({ assDocument: renamed.document });
  projectionModule.syncAegDocumentToSharedRows(renamed.document);

  const projected = docModule.docStore.get().tracks.find(track =>
    track.segs.some(segment => Object.values(segment.ass_event_ids ?? {}).includes(eventID)));
  assert.equal(renamed.document.events[0].fields.style, "Renamed");
  assert.equal(projected?.id, sourceTrack?.id, "the shared row stays in its existing track");
  assert.equal(projected?.name, sourceTrack?.name, "the NNK track name remains configuration");
  assert.equal(projected?.zh.style, sourceTrack?.zh.style, "the NNK lane Style remains configuration");
  assert.equal(projected?.segs.find(segment => Object.values(segment.ass_event_ids ?? {}).includes(eventID))
    ?.style?.zh, "Renamed", "the common row owns the edited per-side Style");
});

test("the catalog metadata round trips in Script Info while preserving unrelated ASS nodes", () => {
  const source = `[Script Info]\r\nTitle: retain\r\n\r\n[V4+ Styles]\r\nFormat: Name, Fontname\r\nStyle: Main,Arial\r\n`;
  const document = importAssDocument(source);
  const selected = setAegStyleStorageName(document, "Dubbing");
  const reopened = importAssDocument(exportAssDocument(selected));

  assert.equal(aegStyleStorageName(reopened), "Dubbing");
  assert.match(exportAssDocument(reopened), /Title: retain\r\nAegisub Style Storage: Dubbing\r\n\r\n\[V4\+ Styles\]/);
  assert.equal(exportAssDocument(document), source);
  assert.equal(aegStyleStorageName(setAegStyleStorageName(reopened, "Music")), "Music");
});

test("explicitly copying a machine Style preserves both source and destination unknown fields", () => {
  const source = importAssDocument(`[V4+ Styles]\nFormat: Name, Fontname, Fontsize, BorderStyle, Encoding, VendorFlag\nStyle: Display,Source Font,52,4,500,source-data\n`);
  const destinationSource = `[V4+ Styles]\nFormat: Name, Fontname, Fontsize, LocalFlag\nStyle: Main,Arial,48,document-data\n\n[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Main,{\\future(keep)}text\n`;
  const destination = importAssDocument(destinationSource);
  const copied = copyAegStyleDefinition(source.styles[0], destination);
  const exported = exportAssDocument(copied);
  const reopened = importAssDocument(exported);

  assert.equal(reopened.styles.find(style => style.fields.name === "Display").fields.vendorflag, "source-data");
  assert.equal(reopened.styles.find(style => style.fields.name === "Display").fields.borderstyle, "4");
  assert.equal(reopened.styles.find(style => style.fields.name === "Display").fields.encoding, "500");
  assert.equal(reopened.styles.find(style => style.fields.name === "Main").fields.localflag, "document-data");
  assert.match(exported, /Format: Name, Fontname, Fontsize, .*LocalFlag, VendorFlag/);
  assert.match(exported, /Dialogue: 0,0:00:01\.00,0:00:02\.00,Main,\{\\future\(keep\)\}text/);
});

test("new Style uses Aeg defaults and a document with no Styles gets a valid Format section", () => {
  const document = importAssDocument(`[Script Info]\nTitle: keep\n\n[Events]\nFormat: Layer, Start, End, Style, Text\n`);
  const created = createAegStyleDefinition(document);
  const reopened = importAssDocument(exportAssDocument(created));

  assert.equal(reopened.styles[0].fields.name, "Default");
  assert.equal(reopened.styles[0].fields.fontname, "Arial");
  assert.equal(reopened.styles[0].fields.fontsize, "48");
  assert.equal(reopened.styles[0].fields.outline, "2");
  assert.equal(reopened.styles[0].fields.marginv, "10");
  assert.match(exportAssDocument(reopened), /Title: keep[\s\S]*Format: Name, Fontname/);
});

test("moving Styles does not change ASS Event order or rows in a different Format section", () => {
  const source = `[V4+ Styles]\nFormat: Name, Fontname\nStyle: First,Arial\nStyle: Second,Arial\n\n[V4+ Styles]\nFormat: Name, Fontsize\nStyle: Other,24\n\n[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:02.00,0:00:03.00,First,second\nDialogue: 0,0:00:01.00,0:00:02.00,Other,first\n`;
  const document = importAssDocument(source);
  const moved = reorderAegStyleDefinitions(document, [document.styles[1].id], "up");
  const exported = exportAssDocument(moved);

  assert.ok(exported.indexOf("Style: Second,Arial") < exported.indexOf("Style: First,Arial"));
  assert.ok(exported.indexOf("Style: Other,24") < exported.indexOf("Dialogue: 0,0:00:02.00"));
  assert.ok(exported.indexOf("Dialogue: 0,0:00:02.00") < exported.indexOf("Dialogue: 0,0:00:01.00"));
  assert.equal(exportAssDocument(document), source);
});

test("moving Styles across Format declarations in one section is rejected without changing rows", () => {
  const source = `[V4+ Styles]\nFormat: Name, Fontname\nStyle: First,Arial\nFormat: Name, Fontsize\nStyle: Other,24\n`;
  const document = importAssDocument(source);
  assert.throws(() => reorderAegStyleDefinitions(document, [document.styles[0].id, document.styles[1].id], "up"), /Format/);
  assert.equal(exportAssDocument(document), source);
});
