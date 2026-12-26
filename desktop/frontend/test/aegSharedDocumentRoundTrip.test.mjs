import assert from "node:assert/strict";
import test from "node:test";

import { docStore } from "../src/editor/store/docStore.ts";
import { configureEditorSession, setLoadedDocument } from "../src/editor/session.ts";
import { markDirty as markNnkDirty, doSave as saveNnk } from "../src/editor/store/saveStore.ts";
import { mapSegs, mapDocumentTracks } from "../src/editor/lib/screenTextDoc.ts";
import { buildAegSharedDocument, prepareAegDirectAssImport } from "../src/aeg-editor/aegDocumentFormat.ts";
import { importAssDocument } from "../src/subtitles/sharedDocument.ts";

test("NNK saves edited text without dropping Aeg events or their row links", async () => {
  const source = importAssDocument([
    "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    String.raw`Dialogue: 0,0:00:01.00,0:00:02.00,JP,,0,0,0,,{\b1}こんにちは`,
    "Dialogue: 0,0:00:01.00,0:00:02.00,CN,,0,0,0,,你好",
    "Comment: 0,0:00:00.00,0:00:00.00,CN,,0,0,0,template line,模板",
    "",
  ].join("\n"));
  const [ja, zh] = source.events;
  const prepared = prepareAegDirectAssImport(source, [{
    t0: 1, t1: 2, ja: ja.text, zh: zh.text, spk: "",
    ass_event_ids: { ja: ja.id, zh: zh.id },
  }]);
  const id = "loc_shared_aeg";
  const initial = {
    schema: 1, video_id: id, title: "Shared subtitles", rev: 1,
    subtitles: prepared.rows, tracks: [], track_meta: docStore.get().trackMeta,
    styles: prepared.styles, aeg_document: JSON.parse(JSON.stringify(prepared.aegDocument)),
  };
  configureEditorSession({ media: { id }, onSaved() {} });
  setLoadedDocument(initial);
  docStore.set({
    rev: initial.rev, title: initial.title, styles: initial.styles, effects: [],
    segs: mapSegs(initial.subtitles), tracks: mapDocumentTracks(initial.tracks), trackMeta: initial.track_meta,
  });

  let saved;
  docStore.get().segs[0].zh = "NNK 改译文";
  markNnkDirty();
  await saveNnk({
    read: async () => initial,
    save: async (videoID, payload) => {
      assert.equal(videoID, id);
      saved = { ...JSON.parse(JSON.stringify(payload)), rev: initial.rev + 1 };
      return saved;
    },
  });

  assert.deepEqual(saved.aeg_document, initial.aeg_document);
  assert.equal(saved.subtitles[0].id, initial.subtitles[0].id);
  const reopened = buildAegSharedDocument(saved).document;
  assert.deepEqual(reopened.events.map(event => event.id), [ja.id, zh.id, source.events[2].id]);
  assert.deepEqual(reopened.events.map(event => event.text), [ja.text, "NNK 改译文", "模板"]);
});
