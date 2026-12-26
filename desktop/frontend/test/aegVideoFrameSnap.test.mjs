import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createFrontendSsrServer } from "./helpers/viteSsr.mjs";

import {
  aegCurrentVideoFrameBounds, aegVideoFrameBoundsAtIndex, aegVideoLineBoundaryFrameIndex,
} from "../src/aeg-editor/aegVideoTransport.ts";
import {
  aegCommandState, executeAegCommand, registerAegCommandHandler,
} from "../src/aeg-editor/aegCommands.ts";
import {
  createAegGridState, registerAegGridDocumentCommands, runAegGridDocumentCommand,
} from "../src/aeg-editor/aegGrid.ts";
import {
  aegDoubleClickSeekSuppressionForClick, followAegActiveLineChange, shouldSuppressAegDoubleClickSeek,
} from "../src/aeg-editor/aegVideoSelection.ts";
import { exportAssDocument, importAssDocument } from "../src/subtitles/sharedDocument.ts";

const cfr25 = [0, 0.04, 0.08, 0.12];
const vfr = [0, 0.04, 0.12, 0.16];
const frontendRoot = fileURLToPath(new URL("..", import.meta.url));

test("当前 CFR/VFR 帧边界遵循固定 START/END 中点并夹在物理媒体与切片范围内", () => {
  assert.deepEqual(aegCurrentVideoFrameBounds(cfr25, 0.02, 0.019, 0.16, { start: 0, end: 0.16 }), {
    frameIndex: 1, startMs: 20, endMs: 60, physicalStartMs: 0, physicalEndMs: 160,
  }, "呈现帧优先于逻辑 playhead，CFR 两侧取帧时间中点并向上取整");
  assert.deepEqual(aegCurrentVideoFrameBounds(vfr, 0.08, 0.13, 0.20, { start: 0, end: 0.20 }), {
    frameIndex: 2, startMs: 80, endMs: 140, physicalStartMs: 0, physicalEndMs: 200,
  }, "VFR 用当前帧左右真实 PTS，而不是固定帧率估算");
  assert.deepEqual(aegCurrentVideoFrameBounds(vfr, null, 0.13, 0.20, { start: 0, end: 0.20 }), {
    frameIndex: 2, startMs: 80, endMs: 140, physicalStartMs: 0, physicalEndMs: 200,
  }, "seek 尚未呈现新帧时回退到共享逻辑 playhead");
  assert.deepEqual(aegVideoFrameBoundsAtIndex(cfr25, 0, 0.16, { start: 0, end: 0.16 }), {
    frameIndex: 0, startMs: 0, endMs: 20, physicalStartMs: 0, physicalEndMs: 160,
  }, "第一帧的 START 不会越过媒体起点");
  assert.deepEqual(aegVideoFrameBoundsAtIndex([0], 0, 1, { start: 0, end: 1 }), {
    frameIndex: 0, startMs: 0, endMs: 20, physicalStartMs: 0, physicalEndMs: 1000,
  }, "单帧 FFmpegSource 媒体沿用固定版的 25fps 回退，而不是把媒体时长当下一帧时间");
  assert.deepEqual(aegVideoFrameBoundsAtIndex(cfr25, 3, 0.16, { start: 0, end: 0.16 }), {
    frameIndex: 3, startMs: 100, endMs: 140, physicalStartMs: 0, physicalEndMs: 160,
  }, "末帧 END 使用媒体时长推导的下一帧边界");
  assert.deepEqual(aegVideoFrameBoundsAtIndex(vfr, 3, 0.20, { start: 0, end: 0.20 }), {
    frameIndex: 3, startMs: 140, endMs: 187, physicalStartMs: 0, physicalEndMs: 200,
  }, "末帧 END 沿用固定 Framerate::TimeAtFrame 的 VFR 外推再裁物理边界");
  assert.deepEqual(aegVideoFrameBoundsAtIndex(vfr, 2, 0.20, { start: 0.085, end: 0.13 }), {
    frameIndex: 2, startMs: 85, endMs: 130, physicalStartMs: 85, physicalEndMs: 130,
  }, "切片把帧边界夹到绝对物理范围，保留切片内绝对时间");
  assert.equal(aegVideoFrameBoundsAtIndex(vfr, 1, 0.20, { start: 0.081, end: 0.12 }), null,
    "切片外或恰在半开末端的帧不作为当前帧目标");
  assert.equal(aegVideoLineBoundaryFrameIndex(cfr25, 0.05, "start", { start: 0, end: 0.16 }), 2,
    "行首 50ms 使用固定 START 语义定位到 80ms，而不是 EXACT 的 40ms");
  assert.equal(aegVideoLineBoundaryFrameIndex(cfr25, 0.01, "start", { start: 0.08, end: 0.12 }), 2,
    "行首 START 结果按当前切片帧窗口夹取");
  assert.equal(aegCurrentVideoFrameBounds([], null, 0.1, 1, { start: 0, end: 1 }), null);

  const longVfrFrameCount = 86_314;
  const longVfrLastTime = 3599.988;
  const longVfr = Array.from({ length: longVfrFrameCount }, (_, index) => index * longVfrLastTime / (longVfrFrameCount - 1));
  assert.equal(aegVideoFrameBoundsAtIndex(longVfr, longVfrFrameCount - 1, 3601, { start: 0, end: 3601 })?.endMs, 3_600_009,
    "长 VFR 尾帧保持固定版 1e9 denominator 的整数精度，避免外推累积漂移");
});

test("活动行定位仅在设置开启、视频就绪且活动 Event 真正变化时 Stop 后 seek", () => {
  const actions = [];
  const run = (previousID, currentID, enabled, videoReady, eventStartTime) => followAegActiveLineChange(
    previousID, currentID, enabled, videoReady, eventStartTime,
    { stopVideo: () => actions.push("stop"), seek: time => actions.push(["seek", time]) },
  );

  assert.equal(run("event-a", "event-a", true, true, 2), false, "同一活动行不反复定位");
  assert.equal(run("event-a", "event-b", false, true, 3), false, "设置关闭时不定位");
  assert.equal(run("event-a", "event-b", true, false, 3), false, "视频或帧表未就绪时不定位");
  assert.equal(run("event-a", "event-b", true, true, null), false, "没有有效开始时间时不定位");
  const frameTimes = [0, 0.04, 0.08, 0.12];
  const targetIndex = aegVideoLineBoundaryFrameIndex(frameTimes, 0.05, "start", { start: 0, end: 0.16 });
  assert.equal(run("event-a", "event-b", true, true, frameTimes[targetIndex]), true);
  assert.deepEqual(actions, ["stop", ["seek", 0.08]], "follow 先按 START 取帧，再按 OnActiveLineChanged 的顺序 Stop→seek");
  assert.equal(shouldSuppressAegDoubleClickSeek("event-b", true, "event-b"), true,
    "双击的第一次按下已跟随活动行时省略重复显式 seek");
  assert.equal(shouldSuppressAegDoubleClickSeek("event-b", false, "event-b"), false,
    "关闭开关或活动行未变化时保留原有双击 seek");
  assert.equal(shouldSuppressAegDoubleClickSeek("event-a", true, "event-b"), false,
    "不同 Event 的双击继续执行显式定位");
  assert.equal(aegDoubleClickSeekSuppressionForClick(2,
    { eventID: "event-b", followed: true }, { eventID: "event-b", followed: false }, "event-b"), "event-b",
  "detail 由 MouseEvent click 读取；pointerdown 的 detail 即使为零也不影响已跟随双击去重");
  assert.equal(aegDoubleClickSeekSuppressionForClick(2,
    { eventID: "event-b", followed: false }, { eventID: "event-b", followed: false }, "event-b"), null,
  "第一次点击未跟随时保留既有显式双击 seek");
  assert.equal(aegDoubleClickSeekSuppressionForClick(2,
    { eventID: "event-b", followed: true }, { eventID: "event-c", followed: false }, "event-c"), null,
  "首击和双击目标不同不跳过显式 seek");
});

test("ASS 时间保留最近厘秒舍入，只在越过物理切片边界时向内收敛", () => {
  const document = importAssDocument(`[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.05,0:00:00.08,Default,A,0,0,0,,甲`);
  const state = createAegGridState(document);
  state.selectedEventIDs = new Set(document.eventOrder);
  const [event] = document.events;
  const result = runAegGridDocumentCommand("time/snap/start_video", document, state,
    { videoFrameBounds: { startMs: 81, endMs: 127, physicalStartMs: 81, physicalEndMs: 127 } });
  assert.equal(result.changed, true);
  assert.deepEqual([event.fields.start, event.fields.end], ["0:00:00.09", "0:00:00.12"],
    "写入的厘秒时间向内取整，仍留在 81–127ms 帧物理范围内");

  const before = exportAssDocument(document);
  const noCentisecond = runAegGridDocumentCommand("time/snap/end_video", document, state,
    { videoFrameBounds: { startMs: 81, endMs: 89, physicalStartMs: 81, physicalEndMs: 89 } });
  assert.deepEqual(noCentisecond, { changed: false });
  assert.equal(exportAssDocument(document), before, "没有落在物理范围内的 ASS 厘秒时不改写时间");

  const wholeFileDocument = importAssDocument(`[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.05,0:00:00.06,Default,A,0,0,0,,甲`);
  const wholeFileState = createAegGridState(wholeFileDocument);
  wholeFileState.selectedEventIDs = new Set(wholeFileDocument.eventOrder);
  const wholeFileBounds = aegVideoFrameBoundsAtIndex([0, 0.041, 0.083], 1, 0.123, { start: 0, end: 0.123 });
  const wholeFileResult = runAegGridDocumentCommand("time/snap/start_video", wholeFileDocument, wholeFileState,
    { videoFrameBounds: wholeFileBounds });
  assert.equal(wholeFileResult.changed, true);
  assert.deepEqual([wholeFileDocument.events[0].fields.start, wholeFileDocument.events[0].fields.end], ["0:00:00.02", "0:00:00.06"],
    "整片帧 START=21ms 按固定 agi::Time 写成20ms，不会被帧中点范围错误地推到30ms");
});

test("CMD153/CMD142 只改可见所选 ASS 时间字段，支持多选、保护边界并单次提交", () => {
  const source = `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, VendorFlag, Text\nDialogue: 0,0:00:01.00,0:00:01.02,Default,A,0,0,0,,keep-a,{\\k20}甲\nDialogue: 0,0:00:01.06,0:00:01.30,Default,B,0,0,0,,keep-b,{\\unknown(tag)}乙\nDialogue: 0,0:00:01.10,0:00:01.40,Default,C,0,0,0,,keep-c,未选行`;
  const document = importAssDocument(source);
  const state = createAegGridState(document);
  const [first, second, activeUnselected] = document.events;
  state.activeEventID = activeUnselected.id;
  state.selectedEventIDs = new Set([first.id, second.id]);
  let bounds = null;
  let boundsReads = 0;
  let frameTimeReads = 0;
  let commits = 0;
  const changes = [];
  const dispose = registerAegGridDocumentCommands(document, state, {
    register: registerAegCommandHandler,
    getVideoFrameTime: () => { frameTimeReads++; return 0.04; },
    getVideoFrameBounds: () => { boundsReads++; return bounds; },
    beforeCommit: () => { commits++; },
    afterCommit: result => changes.push(result),
  });

  try {
    assert.equal(aegCommandState("time/snap/start_video").enabled, false, "帧表未就绪时吸附禁用");
    bounds = { startMs: 1050, endMs: 1100, physicalStartMs: 0, physicalEndMs: 3000 };
    assert.equal(aegCommandState("time/snap/start_video").enabled, true);
    assert.equal(boundsReads, 2, "各启用检查读取一次当前帧边界");
    assert.equal(executeAegCommand("time/snap/start_video"), true);
    assert.equal(frameTimeReads, 0, "时间吸附使用完整 START/END 边界，不读插入命令的单一帧时间");
    assert.equal(commits, 1);
    assert.deepEqual(changes, [{ changed: true, changedEventIDs: [first.id, second.id] }]);
    assert.deepEqual([first.fields.start, first.fields.end, second.fields.start, second.fields.end], [
      "0:00:01.05", "0:00:01.10", "0:00:01.05", "0:00:01.30",
    ], "START sets selected starts and only extends an end that would otherwise precede it");
    assert.deepEqual(state.selectedEventIDs, new Set([first.id, second.id]));
    assert.equal(state.activeEventID, activeUnselected.id, "an active Event outside the selected set is not a fallback target");
    assert.equal(activeUnselected.fields.start, "0:00:01.10");
    assert.match(exportAssDocument(document), /keep-a,\{\\k20\}甲/);
    assert.match(exportAssDocument(document), /keep-b,\{\\unknown\(tag\)\}乙/);
    assert.match(exportAssDocument(document), /keep-c,未选行/);

    bounds = { startMs: 1000, endMs: 1200, physicalStartMs: 0, physicalEndMs: 3000 };
    assert.equal(executeAegCommand("time/snap/end_video"), true);
    assert.equal(commits, 2, "a separate command call creates one further transaction");
    assert.deepEqual([first.fields.start, first.fields.end, second.fields.start, second.fields.end], [
      "0:00:01.00", "0:00:01.20", "0:00:01.00", "0:00:01.20",
    ], "END sets selected ends and moves starts backward only when needed to keep Start <= End");

    const beforeEmpty = exportAssDocument(document);
    state.selectedEventIDs.clear();
    assert.equal(aegCommandState("time/snap/start_video").enabled, true,
      "the native command stays available with a loaded frame even though an empty selection is a no-op");
    assert.equal(executeAegCommand("time/snap/start_video"), true);
    assert.equal(exportAssDocument(document), beforeEmpty);
    assert.equal(commits, 2, "no selected rows create no history boundary");
  } finally { dispose.forEach(stop => stop()); }
});

test("CMD153/CMD142 先完整验证所选时间再写入，畸形字段会原子失败", () => {
  const document = importAssDocument(`[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,A,0,0,0,,甲\nDialogue: 0,bad,0:00:03.00,Default,B,0,0,0,,乙`);
  const state = createAegGridState(document);
  state.selectedEventIDs = new Set(document.eventOrder);
  const before = exportAssDocument(document);
  let commits = 0;
  const result = runAegGridDocumentCommand("time/snap/start_video", document, state,
    { videoFrameBounds: { startMs: 1500, endMs: 2000, physicalStartMs: 0, physicalEndMs: 3000 } }, () => { commits++; });

  assert.deepEqual(result, { changed: false });
  assert.equal(exportAssDocument(document), before);
  assert.equal(commits, 0);
});

test("帧时间命令通过 Aeg app History 两次 Undo/Redo 同步 ASS 与绑定 NNK 段", async t => {
  const server = await createFrontendSsrServer(t, { root: frontendRoot });
  const [history, docModule, selectionModule, playModule, shared, gridModule, commandModule, projection] = await Promise.all([
    server.ssrLoadModule("/src/aeg-editor/lib/history.ts"),
    server.ssrLoadModule("/src/aeg-editor/store/docStore.ts"),
    server.ssrLoadModule("/src/aeg-editor/store/selectionStore.ts"),
    server.ssrLoadModule("/src/aeg-editor/store/playStore.ts"),
    server.ssrLoadModule("/src/subtitles/sharedDocument.ts"),
    server.ssrLoadModule("/src/aeg-editor/aegGrid.ts"),
    server.ssrLoadModule("/src/aeg-editor/aegCommands.ts"),
    server.ssrLoadModule("/src/aeg-editor/document-adapter.ts"),
  ]);
  t.after(() => history.resetHistory());

  const source = `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, VendorFlag, Text\nDialogue: 0,0:00:01.00,0:00:01.08,Default,Anna,0,0,0,,keep-a,甲\nDialogue: 0,0:00:01.00,0:00:01.08,Default,Ben,0,0,0,,keep-b,乙`;
  const document = shared.importAssDocument(source);
  const grid = gridModule.createAegGridState(document);
  const [first, second] = document.events;
  grid.activeEventID = second.id;
  grid.selectedEventIDs = new Set([first.id]);
  history.resetHistory();
  const [baseTrack] = shared.projectAssToNnkTracks(document, []);
  const seedSegment = baseTrack.segs[0];
  const linkedSegment = {
    ...seedSegment,
    id: "ticket-53-linked-segment",
    t0: 1,
    t1: 1.08,
    ja: first.text,
    zh: second.text,
    ass_event_ids: { ja: first.id, zh: second.id },
  };
  const initialTracks = [{ ...baseTrack, hja: 44, hzh: 44, segs: [linkedSegment] }];
  docModule.docStore.set({ segs: [], tracks: initialTracks, trackMeta: null, effects: [], assDocument: document });
  selectionModule.selStore.set({ curTrack: -1, sel: -1, selSet: new Set(), preview: null });
  playModule.playStore.set({ t: 0, playing: false, rate: 1 });
  docModule.bumpDoc();

  const projectionSnapshot = () => projection.allAegSegments().map(segment => ({
    eventIDs: Object.values(segment.ass_event_ids ?? {}).filter(Boolean).sort(),
    t0: segment.t0, t1: segment.t1,
  })).sort((left, right) => left.eventIDs.join().localeCompare(right.eventIDs.join()));
  const initialAss = shared.exportAssDocument(docModule.docStore.get().assDocument);
  const initialNnk = projectionSnapshot();
  const disposeUndo = commandModule.registerAegCommandHandler("edit/undo", history.undo);
  const disposeRedo = commandModule.registerAegCommandHandler("edit/redo", history.redo);
  let commits = 0;
  let bounds = { startMs: 1020, endMs: 1100, physicalStartMs: 0, physicalEndMs: 3000 };
  const revision = history.historyRevision();
  const dispose = gridModule.registerAegGridDocumentCommands(document, grid, {
    register: (id, handler) => commandModule.registerAegCommandHandler(id, handler),
    getVideoFrameTime: () => null,
    getVideoFrameBounds: () => bounds,
    beforeCommit: () => { commits++; history.pushHistory(); },
    afterCommit: result => {
      const changedIDs = new Set(result.changedEventIDs ?? []);
      for (const eventID of result.changedEventIDs ?? []) {
        const event = document.events.find(candidate => candidate.id === eventID);
        if (event) projection.syncAegBoundSegment(event, false);
      }
      if (changedIDs.size) {
        const changedSegments = projection.allAegSegments().filter(segment =>
          Object.values(segment.ass_event_ids ?? {}).some(eventID => eventID && changedIDs.has(eventID)));
        shared.syncNnkProjectionTimes(document, changedSegments);
      }
      projection.syncAegDocumentToSharedRows();
      docModule.bumpDoc();
    },
  });
  t.after(() => { dispose.forEach(stop => stop()); disposeUndo(); disposeRedo(); });

  assert.equal(commandModule.executeAegCommand("time/snap/start_video"), true);
  assert.equal(commits, 1);
  assert.equal(history.historyRevision(), revision + 1, "the command creates one shared app-history boundary");
  const afterStartAss = shared.exportAssDocument(docModule.docStore.get().assDocument);
  const afterStartNnk = projectionSnapshot();
  assert.deepEqual(afterStartNnk.map(segment => [segment.t0, segment.t1]), [[1.02, 1.1]],
    "the linked bilingual segment receives the snapped Start when only one output Event was selected");
  assert.deepEqual([first.fields.start, first.fields.end, second.fields.start, second.fields.end], [
    "0:00:01.02", "0:00:01.10", "0:00:01.02", "0:00:01.10",
  ], "one-sided selection cannot leave the paired output Event at stale timing");

  bounds = { ...bounds, endMs: 1200 };
  assert.equal(commandModule.executeAegCommand("time/snap/end_video"), true);
  assert.equal(commits, 2);
  const editedAss = shared.exportAssDocument(docModule.docStore.get().assDocument);
  const editedNnk = projectionSnapshot();
  assert.notEqual(editedAss, initialAss);
  assert.ok(editedAss.includes("keep-a,甲"));
  assert.ok(editedAss.includes("keep-b,乙"));
  assert.deepEqual(editedNnk.map(segment => [segment.t0, segment.t1]), [[1.02, 1.2]],
    "the linked bilingual segment retains the exact ASS End in NNK after the two frame commands");
  assert.deepEqual([first.fields.start, first.fields.end, second.fields.start, second.fields.end], [
    "0:00:01.02", "0:00:01.20", "0:00:01.02", "0:00:01.20",
  ], "both bound ASS Events preserve the snapped range and unknown fields");

  commandModule.executeAegCommand("edit/undo");
  assert.equal(shared.exportAssDocument(docModule.docStore.get().assDocument), afterStartAss,
    "the first Undo removes only the End command");
  assert.deepEqual(projectionSnapshot(), afterStartNnk);
  commandModule.executeAegCommand("edit/undo");
  assert.equal(shared.exportAssDocument(docModule.docStore.get().assDocument), initialAss);
  assert.deepEqual(projectionSnapshot(), initialNnk, "the second Undo restores ASS and its bound NNK timing");
  commandModule.executeAegCommand("edit/redo");
  assert.equal(shared.exportAssDocument(docModule.docStore.get().assDocument), afterStartAss,
    "the first Redo restores the Start command");
  assert.deepEqual(projectionSnapshot(), afterStartNnk);
  commandModule.executeAegCommand("edit/redo");
  assert.equal(shared.exportAssDocument(docModule.docStore.get().assDocument), editedAss);
  assert.deepEqual(projectionSnapshot(), editedNnk, "the second Redo restores both views of the final shared change");
});
