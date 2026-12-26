import assert from "node:assert/strict";
import test from "node:test";

import {
  aegOriginalsAreVisible, aegOriginalVisibilityProjection, aegPreviewOriginalVisibilityProjection,
  aegVisibleSubtitleDocument,
} from "../src/subtitles/aegOriginalVisibility.ts";
import { importAssDocument, removeAssEvents, writeLinkedTranslationText } from "../src/subtitles/sharedDocument.ts";
import { aegSourceReferenceForEvent } from "../src/aeg-editor/aegSourceReference.ts";
import { buildAssWithReport } from "../src/aeg-editor/lib/assBuild.ts";
import { buildAegSrt, openAegExportMenu } from "../src/aeg-editor/lib/export.ts";
import { mediaLibrary } from "../src/bridge/library.ts";
import { editorSession } from "../src/aeg-editor/session.ts";
import { docStore } from "../src/aeg-editor/store/docStore.ts";
import { ctxStore } from "../src/aeg-editor/store/uiStore.ts";
import {
  createAegGridState, selectAegGridRow, syncAegGridOriginalVisibility, visibleAegGridRows,
} from "../src/aeg-editor/aegGrid.ts";

function fixture() {
  const document = importAssDocument(`[Script Info]\nTitle: Aeg original visibility\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: Main,Arial,40\nStyle: CN,Arial,40\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Main,,0,0,0,,{\\an8}原文{\\unknown(tag)}\nDialogue: 0,0:00:01.00,0:00:02.00,CN,,0,0,0,,译文\nDialogue: 0,0:00:03.00,0:00:04.00,Main,,0,0,0,,待译原文\nComment: 0,0:00:04.00,0:00:05.00,Main,,0,0,0,,模板\nDialogue: 0,0:00:05.00,0:00:06.00,Main,,0,0,0,fx,生成效果\nDialogue: 0,0:00:07.00,0:00:08.00,Main,,0,0,0,,未绑定\n`);
  const [original, translation, untranslated, template, generated, unbound] = document.events;
  const segments = [
    { ja: original.text, zh: translation.text, ass_event_ids: { ja: original.id, zh: translation.id } },
    { ja: untranslated.text, zh: "", ass_event_ids: { ja: untranslated.id } },
  ];
  return { document, original, translation, untranslated, template, generated, unbound, segments };
}

test("关闭时字幕表只隐藏已有译文的原文，视频/输出集合隐藏所有可靠原文", () => {
  const { document, original, translation, untranslated, template, generated, unbound, segments } = fixture();
  assert.equal(aegOriginalsAreVisible(document), true, "没有 Aeg 设置的旧稿默认显示原文");
  document.aeg_show_original = false;
  const before = structuredClone(document);
  const projection = aegOriginalVisibilityProjection(document, segments);
  assert.deepEqual([...projection.hiddenOriginalEventIDs], [original.id]);
  assert.equal(projection.translationEventByOriginalID.get(original.id), translation.id);
  assert.deepEqual([...aegPreviewOriginalVisibilityProjection(document, segments).hiddenOriginalEventIDs],
    [original.id, untranslated.id], "视频/输出规则隐藏已译与待译的可靠原文");
  const visible = aegVisibleSubtitleDocument(document, segments);
  assert.equal(visible.events.some(event => event.id === original.id), false);
  assert.equal(visible.events.some(event => event.id === untranslated.id), false, "预览集合也隐藏待译原文");
  for (const event of [translation, template, generated, unbound])
    assert.ok(visible.events.some(candidate => candidate.id === event.id), `${event.kind} 不因 Aeg 全局开关误删`);
  assert.deepEqual(visible.eventOrder, before.eventOrder.filter(id => ![original.id, untranslated.id].includes(id)));
  assert.equal(visible.nodes.some(node => node.kind === "event" && [original.id, untranslated.id].includes(node.eventId)), false);
  assert.deepEqual(document, before, "显隐只生成输出副本，不删除或改写完整 ASS 文档");
});

test("身份重复、失效、Comment 或生成 Event 不会被原文规则猜配或隐藏", () => {
  const { document, original, translation, generated, segments } = fixture();
  document.aeg_show_original = false;
  const duplicateReference = [...segments, {
    ja: original.text, zh: "另一个译文", ass_event_ids: { ja: original.id, zh: generated.id },
  }];
  assert.equal(aegOriginalVisibilityProjection(document, duplicateReference).hiddenOriginalEventIDs.size, 0,
    "同一原文 Event 出现在多段时按歧义保留");

  const staleTranslation = { ...segments[0], ass_event_ids: { ja: original.id, zh: "missing-event" } };
  assert.equal(aegOriginalVisibilityProjection(document, [staleTranslation]).hiddenOriginalEventIDs.size, 0);
  const noTranslation = { ...segments[0], ass_event_ids: { ja: original.id } };
  assert.equal(aegOriginalVisibilityProjection(document, [noTranslation]).hiddenOriginalEventIDs.size, 0,
    "没有译文 Event 时保留原文，仍可插入译文");
  assert.deepEqual([...aegPreviewOriginalVisibilityProjection(document, [noTranslation]).hiddenOriginalEventIDs], [original.id],
    "视频/输出隐藏可靠识别的待译原文");
  const duplicateDocumentIdentity = {
    ...document,
    events: [...document.events, { ...translation }],
  };
  assert.equal(aegOriginalVisibilityProjection(duplicateDocumentIdentity, segments).hiddenOriginalEventIDs.size, 0,
    "重复 ASS Event identity 不构成可靠配对");

  const auxiliaryPair = {
    ...segments[0], ass_event_ids: { ja: generated.id, zh: translation.id },
  };
  assert.equal(aegOriginalVisibilityProjection(document, [auxiliaryPair]).hiddenOriginalEventIDs.size, 0,
    "Effect=fx 生成行保持可见");
});

test("空、空白和标签译文 Dialogue 仍可选中编辑并显示原文参考", () => {
  const { document, original, translation, segments } = fixture();
  document.aeg_show_original = false;

  for (const text of ["", "  \\N{\\k20}\t ", "{\\an8}"]) {
    translation.text = text;
    const projection = aegOriginalVisibilityProjection(document, segments);
    assert.deepEqual([...projection.hiddenOriginalEventIDs], [original.id], `译文正文 ${JSON.stringify(text)} 仍是实际 Dialogue 行`);
    assert.equal(projection.translationEventByOriginalID.get(original.id), translation.id);

    const visible = aegVisibleSubtitleDocument(document, segments);
    assert.ok(!visible.events.some(event => event.id === original.id), "隐藏 Aeg 原文输出");
    assert.ok(visible.events.some(event => event.id === translation.id), "保留可选中的译文 Event");

    const grid = createAegGridState(document);
    selectAegGridRow(document, grid, original.id);
    syncAegGridOriginalVisibility(document, grid, projection);
    assert.equal(grid.activeEventID, translation.id, "活动行切换到可编辑译文");
    assert.ok(visibleAegGridRows(document, grid).some(event => event.id === translation.id));
    assert.deepEqual(aegSourceReferenceForEvent(segments, translation.id, document), {
      text: original.text, lowConfidence: false,
    }, "空译文仍显示同一句完整原文参考");
  }
});

test("隐藏原文会把活动行和选择切到对应译文；首次写入后隐藏，删除译文后原文恢复", () => {
  const { document, untranslated, segments } = fixture();
  const segment = { ...segments[1], t0: 3, t1: 4 };
  document.aeg_show_original = false;
  const grid = createAegGridState(document);
  selectAegGridRow(document, grid, untranslated.id);
  syncAegGridOriginalVisibility(document, grid, aegOriginalVisibilityProjection(document, [segments[0], segment]));
  assert.ok(visibleAegGridRows(document, grid).some(event => event.id === untranslated.id), "待译原文继续显示");

  const result = writeLinkedTranslationText(document, segment, "新译文", "CN");
  assert.equal(result.created, true);
  const translationID = result.eventID;
  assert.ok(translationID);
  const linkedSegments = [segments[0], segment];
  syncAegGridOriginalVisibility(document, grid, aegOriginalVisibilityProjection(document, linkedSegments));
  assert.equal(grid.activeEventID, translationID, "提交首份译文后活动行切换到译文");
  assert.deepEqual([...grid.selectedEventIDs], [translationID]);
  assert.equal(visibleAegGridRows(document, grid).some(event => event.id === untranslated.id), false);
  assert.ok(document.events.some(event => event.id === untranslated.id), "完整文档仍保留原文 Event");

  removeAssEvents(document, new Set([translationID]));
  delete segment.ass_event_ids.zh;
  segment.zh = "";
  syncAegGridOriginalVisibility(document, grid, aegOriginalVisibilityProjection(document, linkedSegments));
  assert.ok(visibleAegGridRows(document, grid).some(event => event.id === untranslated.id), "撤销首次译文后待译原文重新可见");
  assert.equal(grid.activeEventID, untranslated.id);
});

test("显示开关变化不写入 NNK 的逐轨字段，ASS 扩展可经过保存序列化与重开保留", () => {
  const { document, segments, original } = fixture();
  const project = {
    track_meta: { ja: { hidden: true }, zh: { hidden: false } },
  };
  document.aeg_show_original = false;
  const visible = aegVisibleSubtitleDocument(document, segments);
  assert.equal(project.track_meta.ja.hidden, true, "Aeg 规则不修改 NNK 原文轨眼睛");
  assert.equal(project.track_meta.zh.hidden, false);
  assert.ok(visible.events.some(event => event.id === original.id) === false);
  const saved = JSON.parse(JSON.stringify({ ...project, ass_document: document }));
  const reopened = saved.ass_document;
  assert.equal(reopened.aeg_show_original, false, "保存关闭重开保留 Aeg 稿件显隐扩展");
  assert.equal(reopened.events.length, document.events.length, "隐藏状态没有被保存成删行");
});

test("Aeg 生产预览只服从 Aeg 开关，隐藏两类原文并保留译文", () => {
  const { document, original, translation, untranslated, segments } = fixture();
  docStore.set({
    segs: segments,
    tracks: [],
    trackMeta: {
      name: "默认轨", ja: { hidden: true, style: "Main" }, zh: { hidden: true, style: "CN" },
    },
    effects: [],
    assDocument: document,
    styles: "",
  });

  document.aeg_show_original = false;
  const hidden = buildAssWithReport().ass;
  assert.ok(!hidden.includes(original.text), "Aeg 关闭时预览不绘制已译原文");
  assert.ok(hidden.includes(translation.text), "即使 NNK 译文轨 hidden，Aeg 译文仍绘制");
  assert.ok(!hidden.includes(untranslated.text), "待译原文留在字幕表，但不进入视频预览集合");

  translation.text = "";
  const emptyTranslation = buildAssWithReport().ass;
  assert.ok(!emptyTranslation.includes(original.text), "现存空译文 Dialogue 仍收起可靠关联原文");
  assert.ok(emptyTranslation.split(/\r?\n/).some(line => line.startsWith("Dialogue:")
    && line.includes(",CN,") && line.endsWith(",")), "预览保留空正文译文 Dialogue");

  document.aeg_show_original = true;
  docStore.set(state => ({
    trackMeta: state.trackMeta ? { ...state.trackMeta, ja: { ...state.trackMeta.ja, hidden: true },
      zh: { ...state.trackMeta.zh, hidden: false } } : null,
  }));
  const visible = buildAssWithReport().ass;
  assert.ok(visible.includes(original.text), "Aeg 开启时不受 NNK 原文轨 hidden 影响");
  assert.ok(visible.includes(translation.text));
});

test("Aeg SRT uses its preview-visible originals and ignores NNK lane eyes", () => {
  const { document, segments } = fixture();
  document.aeg_show_original = false;
  const previous = docStore.get();
  docStore.set({
    segs: [...segments.map((segment, index) => ({ ...segment, t0: index ? 3 : 1, t1: index ? 4 : 2 })),
      { id: "after-video", t0: 11, t1: 12, ja: "", zh: "片尾字幕" }],
    tracks: [{ id: "ocr", name: "文字识别", source: { kind: "screen-text" },
      ja: { hidden: true, style: "Main" }, zh: { hidden: true, style: "CN" }, hja: 24, hzh: 24,
      segs: [{ id: "ocr-row", t0: 0.5, t1: 0.75, ja: "识别字", zh: "" }] }],
    trackMeta: { name: "默认轨", ja: { hidden: true, style: "Main" }, zh: { hidden: true, style: "CN" } },
    effects: [], assDocument: document, styles: "",
  });
  try {
    assert.equal(buildAegSrt("both", [{ t0: 0, t1: 10 }]),
      "1\n00:00:00,500 --> 00:00:00,750\n识别字\n\n"
      + "2\n00:00:01,000 --> 00:00:02,000\n译文\n\n");
    assert.equal(buildAegSrt("both", [{ t0: 0, t1: 0.8 }, { t0: 1, t1: 10 }]),
      "1\n00:00:00,500 --> 00:00:00,750\n识别字\n\n"
      + "2\n00:00:00,800 --> 00:00:01,800\n译文\n\n",
      "SRT applies the same saved cut mapping as ASS and MP4 and still omits hidden originals");
    assert.match(buildAegSrt("zh"), /00:00:11,000 --> 00:00:12,000\n片尾字幕/,
      "complete subtitle output keeps authored events beyond the video duration like the NNK export path");
  } finally {
    docStore.set(previous);
  }
});

test("Aeg exports flat NNK menu actions using the saved video edit without a range prompt", async () => {
  const previousDocument = docStore.get();
  const previousSession = editorSession.get();
  const previousGetVideoEdit = mediaLibrary.getVideoEdit;
  const previousSave = mediaLibrary.saveSubtitle;
  const writes = [];
  mediaLibrary.saveSubtitle = async (name, text) => { writes.push({ name, text }); };
  let includeScreenText = false;
  let action;
  const open = () => openAegExportMenu({
    currentTarget: { getBoundingClientRect: () => ({ left: 0, right: 20, top: 0, bottom: 20 }) },
    clientX: 10, clientY: 10, preventDefault() {},
  }, run => { action = run(); }, includeScreenText, () => { includeScreenText = !includeScreenText; });
  mediaLibrary.getVideoEdit = async () => [{ t0: 0, t1: 2 }, { t0: 4, t1: 7 }];
  editorSession.set({ media: { id: "export-media", duration: 10, audioOnly: false } });
  const { document } = fixture();
  document.aeg_show_original = false;
  docStore.set({
    title: "导出样本.ass", assDocument: document,
    segs: [{ id: "export-row", t0: 4, t1: 5, ja: "原文", zh: "译文" }],
    tracks: [], trackMeta: null, effects: [],
  });
  try {
    await open();
    const items = ctxStore.get().menu?.items ?? [];
    assert.deepEqual(items.map(item => item.label ?? item), [
      "导出 ASS 字幕", "-", "导出 SRT（双语）", "导出 SRT（仅译文）", "导出 SRT（仅原文）",
      "-", "导出视频",
    ]);
    assert.ok(items.every(item => !item.children));
    for (const [index, lang] of ["both", "zh", "ja"].entries()) {
      await open();
      ctxStore.get().menu.items[index + 2].onClick();
      await action;
      assert.match(writes[index].name, /剪辑/);
      assert.equal(writes[index].text, buildAegSrt(lang, await mediaLibrary.getVideoEdit()));
    }
    mediaLibrary.getVideoEdit = async () => [];
    await open();
    assert.deepEqual(ctxStore.get().menu.items.map(item => item.label), items.map(item => item.label));
    ctxStore.get().menu.items[2].onClick();
    await action;
    assert.doesNotMatch(writes.at(-1).name, /剪辑/);
    assert.match(writes.at(-1).text, /00:00:04,000 --> 00:00:05,000/);
    docStore.set({ tracks: [{ id: "ocr", name: "识别", source: { kind: "screen-text" },
      ja: { hidden: true, style: "Main" }, zh: { hidden: false, style: "CN" },
      segs: [{ t0: 1, t1: 2, ja: "", zh: "屏幕文字" }] }] });
    editorSession.set({ document: { projection: { correct_only: true } } });
    open();
    const withOcr = ctxStore.get().menu.items;
    assert.deepEqual(withOcr.slice(2, 6).map(item => item.label), [
      "导出 SRT（转写 + 润色）", "导出 SRT（仅润色）", "导出 SRT（仅转写）", "☐ SRT 包含文字识别",
    ]);
    withOcr[2].onClick();
    await action;
    assert.doesNotMatch(writes.at(-1).text, /屏幕文字/);
    withOcr[5].onClick();
    open();
    assert.equal(ctxStore.get().menu.items[5].label, "☑ SRT 包含文字识别");
    ctxStore.get().menu.items[2].onClick();
    await action;
    assert.match(writes.at(-1).text, /屏幕文字/);
    ctxStore.set({ menu: null });
    editorSession.set({ media: { id: "export-media", duration: 10, audioOnly: true } });
    await open();
    assert.ok(!(ctxStore.get().menu?.items ?? []).some(item => item !== "-" && item.label === "导出视频"),
      "audio-only media follows the existing no-video export rule");
  } finally {
    ctxStore.set({ menu: null });
    docStore.set(previousDocument);
    editorSession.set(previousSession);
    mediaLibrary.getVideoEdit = previousGetVideoEdit;
    mediaLibrary.saveSubtitle = previousSave;
  }
});
