import assert from "node:assert/strict";
import test from "node:test";

import { BatchQueue } from "../src/home/batchQueue.ts";
import { defaultTaskRequest, requestForEngine } from "../src/home/defaultRequest.ts";

const entry = (id, extra = {}) => ({
  id, title: id, sourcePath: `/v/${id}.mp4`, fingerprint: `fp-${id}`, duration: 60,
  available: true, documentAvailable: false, ...extra,
});

// A provider whose tasks move only when the test says so.
function rig({ media = [], stored = null, startError = () => null } = {}) {
  const library = new Map(media.map((item) => [item.id, item]));
  const tasks = new Map();
  const calls = [];
  const saved = [];
  let blocked = false;
  let counter = 0;
  const snap = (id) => ({ task_id: id, provider: "local", state: tasks.get(id).state, stage: "", progress: null, error: tasks.get(id).error ?? null });
  const move = (name, state) => async (id) => {
    calls.push(`${name}:${id}`);
    if (!tasks.has(id)) throw new Error("no such task");
    if (state) tasks.get(id).state = state;
    return snap(id);
  };
  const provider = { status: move("status"), cancel: move("cancel", "cancelled"), retry: move("retry", "running"), resume: move("resume", "running") };
  const host = {
    provider: () => provider,
    media: (id) => library.get(id),
    blocked: () => blocked,
    async start(request, _entry, editorMode) {
      const error = startError(request);
      if (error) throw new Error(error);
      const id = `t${++counter}`;
      tasks.set(id, { state: "running", request, editorMode });
      calls.push(`start:${id}`);
      return snap(id);
    },
    started() {},
    observed() {},
    load: async () => stored,
    save: async (state) => { saved.push(JSON.parse(JSON.stringify(state))); },
  };
  const queue = new BatchQueue(host);
  return {
    queue, tasks, calls, saved, library,
    block: (value) => { blocked = value; },
    end: (id, state, error) => { Object.assign(tasks.get(id), { state, error }); },
    statuses: () => Object.fromEntries(queue.current().items.map((item) => [item.mediaId, item.status])),
    add: (...ids) => queue.enqueue(ids.map((id) => ({ entry: library.get(id), request: defaultTaskRequest(library.get(ids[0])) }))),
  };
}

const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

test("videos run one at a time with the shared settings on their own file", async () => {
  const r = rig({ media: [entry("a"), entry("b")] });
  await r.queue.load();
  r.add("a", "b");
  await settle();
  assert.deepEqual(r.statuses(), { a: "running", b: "waiting" });
  await r.queue.tick();
  assert.equal(r.tasks.size, 1);
  r.end("t1", "completed");
  await r.queue.tick();
  assert.deepEqual(r.statuses(), { a: "done", b: "running" });
  assert.equal(r.tasks.get("t2").request.source.path, "/v/b.mp4");
  assert.equal(r.tasks.get("t2").request.source.video_id, "b");
  r.end("t2", "completed");
  await r.queue.tick();
  assert.deepEqual(r.statuses(), { a: "done", b: "done" });
  assert.equal(r.queue.current().active, false);
});

test("one failed video does not stop the rest, and a retry continues its task", async () => {
  const r = rig({ media: [entry("a"), entry("b")] });
  await r.queue.load();
  r.add("a", "b");
  await settle();
  r.end("t1", "failed", { code: "engine_failed", message: "boom" });
  await r.queue.tick();
  assert.deepEqual(r.statuses(), { a: "failed", b: "running" });
  r.end("t2", "completed");
  await r.queue.tick();
  r.queue.retryFailed();
  await settle();
  assert.deepEqual(r.statuses(), { a: "running", b: "done" });
  assert.ok(r.calls.includes("retry:t1"));
  assert.equal(r.tasks.size, 2);
});

test("a waiting task keeps the workbench editor mode it was queued with after relaunch", async () => {
  const video = entry("a", { documentAvailable: true });
  const before = rig({ media: [video] });
  before.block(true);
  await before.queue.load();
  before.queue.enqueue([{ entry: video, request: defaultTaskRequest(video) }], "aeg");
  await settle();

  const after = rig({ media: [video], stored: before.saved.at(-1) });
  await after.queue.load();
  after.queue.resume();
  await settle();
  assert.equal(after.tasks.get("t1").editorMode, "aeg");
});

test("a failure every video shares pauses the queue", async () => {
  const r = rig({ media: [entry("a"), entry("b")] });
  await r.queue.load();
  r.add("a", "b");
  await settle();
  r.end("t1", "failed", { code: "quota_exceeded", message: "quota" });
  await r.queue.tick();
  assert.deepEqual(r.statuses(), { a: "failed", b: "waiting" });
  assert.equal(r.queue.current().active, false);
  assert.notEqual(r.queue.current().notice, "");
});

test("three starts refused in a row pause the queue", async () => {
  const r = rig({ media: ["a", "b", "c", "d"].map((id) => entry(id)), startError: () => "not ready" });
  await r.queue.load();
  r.add("a", "b", "c", "d");
  await settle(); await settle();
  assert.deepEqual(r.statuses(), { a: "failed", b: "failed", c: "failed", d: "waiting" });
  assert.equal(r.queue.current().active, false);
});

test("stop cancels the running video and continuing picks its task up again", async () => {
  const r = rig({ media: [entry("a"), entry("b")] });
  await r.queue.load();
  r.add("a", "b");
  await settle();
  await r.queue.stop();
  assert.deepEqual(r.statuses(), { a: "waiting", b: "waiting" });
  assert.equal(r.tasks.get("t1").state, "cancelled");
  await r.queue.tick();
  assert.deepEqual(r.statuses(), { a: "waiting", b: "waiting" });
  r.queue.resume();
  await settle();
  assert.deepEqual(r.statuses(), { a: "running", b: "waiting" });
  assert.equal(r.tasks.size, 1);
});

test("stopping while a task is still being started cancels that task", async () => {
  const r = rig({ media: [entry("a")] });
  await r.queue.load();
  r.add("a");
  const stopping = r.queue.stop();
  await stopping; await settle();
  assert.deepEqual(r.statuses(), { a: "waiting" });
  assert.equal(r.tasks.get("t1").state, "cancelled");
});

test("a video cancelled on the tasks page is skipped", async () => {
  const r = rig({ media: [entry("a"), entry("b")] });
  await r.queue.load();
  r.add("a", "b");
  await settle();
  r.end("t1", "cancelled");
  await r.queue.tick();
  assert.deepEqual(r.statuses(), { a: "cancelled", b: "running" });
});

test("the queue waits for a task started elsewhere", async () => {
  const r = rig({ media: [entry("a")] });
  await r.queue.load();
  r.block(true);
  r.add("a");
  await settle();
  assert.deepEqual(r.statuses(), { a: "waiting" });
  assert.notEqual(r.queue.current().notice, "");
  r.block(false);
  await r.queue.tick();
  assert.deepEqual(r.statuses(), { a: "running" });
  assert.equal(r.queue.current().notice, "");
});

test("subtitles made while waiting are kept, ones the user agreed to replace are not", async () => {
  const r = rig({ media: [entry("a"), entry("b"), entry("c", { documentAvailable: true })] });
  await r.queue.load();
  r.add("a", "b", "c");
  await settle();
  r.library.set("b", entry("b", { documentAvailable: true }));
  r.end("t1", "completed");
  await r.queue.tick(); await settle();
  assert.deepEqual(r.statuses(), { a: "done", b: "failed", c: "running" });
});

test("a relaunch keeps following a live task and pauses on an interrupted one", async () => {
  const first = rig({ media: [entry("a"), entry("b")] });
  await first.queue.load();
  first.add("a", "b");
  await settle();
  const stored = first.saved.at(-1);

  const live = rig({ media: [entry("a"), entry("b")], stored });
  live.tasks.set("t1", { state: "running" });
  await live.queue.load();
  await live.queue.tick();
  assert.deepEqual(live.statuses(), { a: "running", b: "waiting" });
  assert.equal(live.queue.current().active, true);

  const cut = rig({ media: [entry("a"), entry("b")], stored });
  cut.tasks.set("t1", { state: "interrupted" });
  await cut.queue.load();
  await cut.queue.tick();
  assert.deepEqual(cut.statuses(), { a: "waiting", b: "waiting" });
  assert.equal(cut.queue.current().active, false);
  cut.queue.resume();
  await settle();
  assert.ok(cut.calls.includes("resume:t1"));
});

test("a relaunch between two videos waits for the user", async () => {
  const request = defaultTaskRequest(entry("a"));
  const r = rig({ media: [entry("a")], stored: { active: true, notice: "", items: [{ mediaId: "a", title: "a", request, status: "waiting", taskId: "", error: "", replace: false }] } });
  await r.queue.load();
  await r.queue.tick();
  assert.deepEqual(r.statuses(), { a: "waiting" });
  assert.equal(r.tasks.size, 0);
});

test("a cloud task that cannot be looked up is not started again", async () => {
  const media = entry("a");
  const request = requestForEngine("cloud", defaultTaskRequest(media), media);
  const r = rig({ media: [media], stored: { active: false, notice: "", items: [{ mediaId: "a", title: "a", request, status: "failed", taskId: "gone", error: "x", replace: false }] } });
  await r.queue.load();
  r.queue.retryFailed();
  await settle();
  assert.deepEqual(r.statuses(), { a: "failed" });
  assert.equal(r.tasks.size, 0);
});
