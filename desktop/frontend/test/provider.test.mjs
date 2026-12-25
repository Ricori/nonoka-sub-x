import assert from "node:assert/strict";
import test from "node:test";

import { defaultTaskRequest, requestForEngine, requestForTranscriptionEngine } from "../src/home/defaultRequest.ts";
import { cloudAcceptsDuration } from "../src/home/executionAvailability.ts";
import { PipelineController, startProviderTask } from "../src/home/pipelineController.ts";
import { CloudExecutionProvider } from "../src/providers/cloudProvider.ts";
import { LocalExecutionProvider } from "../src/providers/localProvider.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import { taskTranscriptionEngine, transcriptionEngineLabel } from "../src/app/format.ts";
import { engineChoices } from "../src/components/engineChoices.ts";

const taskId = "0123456789abcdef0123456789abcdef";

test("cloud duration accepts two hours exactly and rejects anything longer", () => {
  assert.equal(cloudAcceptsDuration(2 * 60 * 60), true);
  assert.equal(cloudAcceptsDuration(2 * 60 * 60 + 0.001), false);
});

const snapshot = (state = "running") => ({
  schema: 1,
  task_id: taskId,
  provider: "local",
  state,
  stage: "stable",
  progress: null,
  engine: { version: "0.4.1", commit: "fixture" },
  requested_capabilities: {},
  effective_capabilities: {},
  error: null,
  last_cursor: 0,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
});

const capabilities = (overrides = {}) => ({
  provider: "local",
  adapter_schema: 1,
  artifact_schema: 1,
  engine: { name: "finesub", version: "0.4.1", commit: "fixture" },
  features: {
    raw_srt: true,
    translation: true,
    video_multimodal: true,
    knowledge: true,
    resume: true,
    diarization: false,
  },
  devices: [],
  runtime: { ready: true, issues: [] },
  ...overrides,
});

const request = () => ({
  schema: 1,
  provider: "local",
  source: { kind: "local_file", path: "/video.mp4", title: "video" },
  target: "raw-srt",
  language: "ja",
  device: "cuda:0",
  gpu_tier: "standard",
  vocal_profile: "quality",
  correction: {
    enabled: false,
    media: "audio",
    retrieval: "local",
    difficulty: "quality",
    fast: "auto",
    extra_info: "",
    extra_style: "",
  },
  knowledge: "none",
  cleanup_intermediate: false,
});

test("LocalExecutionProvider accepts only compatible local responses", async () => {
  const calls = [];
  const bridge = {
    async Capabilities() { return capabilities(); },
    async StartTask(body) { calls.push(body); return snapshot(); },
    async TaskStatus() { return snapshot(); },
    async TaskEvents() { return { schema: 1, task_id: taskId, events: [], next_cursor: 0, state: "running" }; },
    async CancelTask() { return snapshot("cancelled"); },
    async RetryTask() { return snapshot(); },
    async ResumeTask() { return snapshot(); },
    async TaskArtifacts() { return { schema: 1, task_id: taskId, engine_commit: "fixture", artifacts: {} }; },
  };
  const provider = new LocalExecutionProvider(bridge);
  assert.equal((await provider.capabilities()).provider, "local");
  assert.equal((await provider.start(request())).task_id, taskId);
  assert.equal(calls.length, 1);

  const cloud = request();
  cloud.provider = "cloud";
  cloud.source = { kind: "uploaded_audio", object_id: "object", title: "video" };
  await assert.rejects(() => provider.start(cloud), /local_file/);
});

test("PipelineController resumes event cursor and fetches artifacts on completion", async () => {
  const after = [];
  let status = "running";
  const provider = {
    async capabilities() { return capabilities(); },
    async start() { return snapshot(); },
    async status() { return snapshot(status); },
    async events(_id, cursor) {
      after.push(cursor);
      return {
        schema: 1,
        task_id: taskId,
        events: cursor === 0 ? [{ cursor: 1, task_id: taskId, type: "stage", timestamp: "now", payload: {} }] : [],
        next_cursor: 1,
        state: status,
      };
    },
    async cancel() { return snapshot("cancelled"); },
    async retry() { return snapshot(); },
    async resume() { return snapshot(); },
    async artifacts() { return { schema: 1, task_id: taskId, engine_commit: "fixture", artifacts: {} }; },
  };
  const controller = new PipelineController(provider);
  await controller.start(request());
  await controller.refresh();
  status = "completed";
  await controller.refresh();
  assert.deepEqual(after, [0, 1]);
  assert.equal(controller.current().events.length, 1);
  assert.equal(controller.current().snapshot.state, "completed");
  assert.equal(controller.current().artifacts.task_id, taskId);
});

test("PipelineController coalesces overlapping refreshes and deduplicates cursors", async () => {
  let statusCalls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const event = { cursor: 1, task_id: taskId, type: "stage", timestamp: "now", payload: {} };
  const provider = {
    async capabilities() { return capabilities(); },
    async start() { return snapshot(); },
    async status() { statusCalls += 1; await gate; return snapshot(); },
    async events() { await gate; return { schema: 1, task_id: taskId, events: [event, event], next_cursor: 1, state: "running" }; },
    async cancel() { return snapshot("cancelled"); },
    async retry() { return snapshot(); },
    async resume() { return snapshot(); },
    async artifacts() { return { schema: 1, task_id: taskId, engine_commit: "fixture", artifacts: {} }; },
  };
  const controller = new PipelineController(provider);
  await controller.start(request());
  const first = controller.refresh();
  const second = controller.refresh();
  release();
  await Promise.all([first, second]);
  assert.equal(statusCalls, 1);
  assert.deepEqual(controller.current().events.map((item) => item.cursor), [1]);
});

test("PipelineController retries a cancelled task instead of resuming it", async () => {
  const calls = [];
  let state = "running";
  const provider = {
    async capabilities() { return capabilities(); },
    async start() { return snapshot(); },
    async status() { return snapshot(state); },
    async events() { return { schema: 1, task_id: taskId, events: [], next_cursor: 0, state }; },
    async cancel() { calls.push("cancel"); state = "cancelled"; return snapshot(state); },
    async retry() { calls.push("retry"); state = "queued"; return snapshot(state); },
    async resume() { calls.push("resume"); return snapshot("running"); },
    async artifacts() { return { schema: 1, task_id: taskId, engine_commit: "fixture", artifacts: {} }; },
  };
  const controller = new PipelineController(provider);
  await controller.start(request());
  assert.equal((await controller.cancel()).state, "cancelled");
  assert.equal((await controller.retry()).state, "queued");
  assert.deepEqual(calls, ["cancel", "retry"]);
  assert.equal(controller.current().error, null);
});

test("PipelineController keeps a terminal snapshot when the event page fails", async () => {
  const provider = {
    async capabilities() { return capabilities(); },
    async start() { return snapshot(); },
    async status() { return snapshot("failed"); },
    async events() { throw new Error("event page unavailable"); },
    async cancel() { return snapshot("cancelled"); },
    async retry() { return snapshot(); },
    async resume() { return snapshot(); },
    async artifacts() { throw new Error("must not be read"); },
  };
  const controller = new PipelineController(provider);
  await controller.start(request());
  await controller.refresh();
  assert.equal(controller.current().snapshot.state, "failed");
  assert.match(controller.current().error.message, /event page unavailable/);
});

test("PipelineController keeps a completed snapshot when artifacts are not ready", async () => {
  const provider = {
    async capabilities() { return capabilities(); },
    async start() { return snapshot(); },
    async status() { return snapshot("completed"); },
    async events() { return { schema: 1, task_id: taskId, events: [], next_cursor: 0, state: "completed" }; },
    async cancel() { return snapshot("cancelled"); },
    async retry() { return snapshot(); },
    async resume() { return snapshot(); },
    async artifacts() { throw new Error("artifacts_not_ready"); },
  };
  const controller = new PipelineController(provider);
  await controller.start(request());
  await controller.refresh();
  assert.equal(controller.current().snapshot.state, "completed");
  assert.equal(controller.current().artifacts, null);
  assert.match(controller.current().error.message, /artifacts_not_ready/);
});

test("PipelineController enforces runtime state before start", async () => {
  const unavailable = {
    async capabilities() { return capabilities({ runtime: { ready: false, issues: [{ code: "missing_gpu", message: "GPU missing" }] } }); },
    async start() { throw new Error("must not start"); },
  };
  const controller = new PipelineController(unavailable);
  await assert.rejects(() => controller.start(request()), /GPU missing/);
});

test("ProviderRegistry does not silently replace a provider", () => {
  const registry = new ProviderRegistry();
  const provider = {};
  registry.register("local", provider);
  assert.equal(registry.get("local"), provider);
  assert.throws(() => registry.register("local", provider), /already registered/);
  assert.throws(() => registry.get("cloud"), /not available/);
});

test("CloudExecutionProvider delegates the local media id to the native upload bridge", async () => {
  const calls = [];
  const bridge = {
    async capabilities() { return capabilities({ provider: "cloud", features: { ...capabilities().features, video_multimodal: false } }); },
    async startTask(localID, options) { calls.push([localID, options]); return { ...snapshot(), provider: "cloud" }; },
    async taskStatus() { return { ...snapshot(), provider: "cloud" }; },
    async taskEvents() { return { schema: 1, task_id: taskId, events: [], next_cursor: 0, state: "running" }; },
    async cancelTask() { return { ...snapshot("cancelled"), provider: "cloud" }; },
    async retryTask() { return { ...snapshot(), provider: "cloud" }; },
    async resumeTask() { return { ...snapshot(), provider: "cloud" }; },
    async taskArtifacts() { return { schema: 1, task_id: taskId, engine_commit: "fixture", artifacts: {} }; },
  };
  const provider = new CloudExecutionProvider(bridge);
  const media = {
    id: "loc_0123456789ab", sourcePath: "/video.mp4", title: "clip", size: 100,
    duration: 12, width: 1920, height: 1080, fingerprint: "fp", addedAt: 0,
    lastAccess: 0, thumbnailAvailable: false, available: true, documentAvailable: false,
  };
  const value = requestForEngine("cloud", defaultTaskRequest(media), media);
  assert.equal((await provider.capabilities()).features.video_multimodal, false);
  assert.equal((await provider.start(value)).provider, "cloud");
  assert.equal(calls[0][0], "loc_0123456789ab");
  assert.equal(calls[0][1].source.kind, "uploaded_audio");
});

test("default local request contains a trusted path and no upload transport", () => {
  const value = defaultTaskRequest({
    id: "loc_0123456789ab",
    sourcePath: "C:\\media\\clip.mp4",
    title: "clip",
    size: 100,
    duration: 12,
    width: 1920,
    height: 1080,
    fingerprint: "fp",
    addedAt: 0,
    lastAccess: 0,
    thumbnailAvailable: false,
    available: true,
    documentAvailable: false,
  });
  assert.equal(value.provider, "local");
  assert.deepEqual(value.source, {
    kind: "local_file",
    path: "C:\\media\\clip.mp4",
    title: "clip",
    fingerprint: "fp",
    video_id: "loc_0123456789ab",
    duration: 12,
  });
  assert.equal(value.correction.media, "text");
  assert.equal(JSON.stringify(value).includes("upload"), false);
  assert.equal(JSON.stringify(value).includes("backend"), false);
});


// One set of settings for both engines: the cloud recognises, and everything
// after stable.json runs here, so only the source and the separator tier differ.
test("requestForEngine changes who recognises and nothing else", () => {
  const media = {
    id: "loc_0123456789ab", sourcePath: "C:\\media\\clip.mp4", title: "clip", size: 100,
    duration: 12, width: 1920, height: 1080, fingerprint: "fp", addedAt: 0,
    lastAccess: 0, thumbnailAvailable: false, available: true, documentAvailable: false,
  };
  const settings = {
    ...defaultTaskRequest(media),
    knowledge: "update",
    correction: { ...defaultTaskRequest(media).correction, media: "audio", retrieval: "local" },
  };
  const local = requestForEngine("local", settings, media);
  const cloud = requestForEngine("cloud", settings, media);
  assert.equal(local.provider, "local");
  assert.equal(local.source.kind, "local_file");
  assert.equal(local.vocal_profile, "quality");
  assert.equal(cloud.provider, "cloud");
  assert.deepEqual(cloud.source, { kind: "uploaded_audio", object_id: "loc_0123456789ab", title: "clip", fingerprint: "fp", duration: 12 });
  assert.equal(cloud.vocal_profile, "cost");
  for (const value of [local, cloud]) {
    assert.equal(value.target, "final-srt");
    assert.equal(value.knowledge, "update");
    assert.equal(value.correction.media, "audio");
    assert.equal(value.correction.retrieval, "local");
  }
});

// The quality red line for WP6: choosing FineSub must send exactly what the
// desktop sent before engines were selectable, plus the `transcription` block.
// BEFORE is that request, written out field by field in the order it was sent.
const wp6Media = {
  id: "loc_0123456789ab", sourcePath: "C:\media\clip.mp4", title: "clip", size: 100,
  duration: 12, width: 1920, height: 1080, fingerprint: "fp", addedAt: 0,
  lastAccess: 0, thumbnailAvailable: false, available: true, documentAvailable: false,
};
const BEFORE_LOCAL = {
  schema: 1,
  provider: "local",
  source: { kind: "local_file", path: "C:\media\clip.mp4", title: "clip", fingerprint: "fp", video_id: "loc_0123456789ab", duration: 12 },
  target: "final-srt",
  language: "ja",
  device: "cuda",
  gpu_tier: "auto",
  separate: true,
  vocal_profile: "quality",
  correction: { enabled: true, media: "text", retrieval: "none", difficulty: "quality", fast: "auto", extra_info: "", extra_style: "" },
  knowledge: "read",
  knowledge_subjects: [],
  cleanup_intermediate: false,
};

function withoutTranscription(value) {
  const { transcription, ...rest } = value;
  return { transcription, rest };
}

test("a FineSub request is the request from before plus the transcription block", async () => {
  const value = requestForEngine("local", defaultTaskRequest(wp6Media), wp6Media);
  const { transcription, rest } = withoutTranscription(value);
  assert.deepEqual(transcription, { engine: "finesub", options: {} });
  // Same fields, same values, same order: byte-for-byte the old JSON body.
  assert.equal(JSON.stringify(rest), JSON.stringify(BEFORE_LOCAL));

  // ...and the local bridge forwards it untouched.
  const sent = [];
  const provider = new LocalExecutionProvider({
    async StartTask(body) { sent.push(body); return snapshot(); },
  });
  await provider.start(value);
  assert.equal(JSON.stringify(sent[0]), JSON.stringify({ ...BEFORE_LOCAL, transcription: { engine: "finesub", options: {} } }));
});

test("a cloud request records finesub-cloud and changes nothing else", () => {
  const before = {
    ...BEFORE_LOCAL,
    provider: "cloud",
    source: { kind: "uploaded_audio", object_id: "loc_0123456789ab", title: "clip", fingerprint: "fp", duration: 12 },
    device: "cuda",
    vocal_profile: "cost",
    cleanup_intermediate: false,
  };
  const value = requestForEngine("cloud", defaultTaskRequest(wp6Media), wp6Media);
  const { transcription, rest } = withoutTranscription(value);
  assert.deepEqual(transcription, { engine: "finesub-cloud", options: {} });
  assert.equal(JSON.stringify(rest), JSON.stringify(before));
});

test("going back to this machine keeps a local engine and drops the cloud one", () => {
  const settings = defaultTaskRequest(wp6Media);
  const viaCloud = requestForEngine("local", requestForEngine("cloud", settings, wp6Media), wp6Media);
  assert.deepEqual(viaCloud.transcription, { engine: "finesub", options: {} });
  const mai2 = { ...settings, transcription: { engine: "mai2", options: { split_length_scale: 1.2 } } };
  assert.deepEqual(requestForEngine("local", mai2, wp6Media).transcription, mai2.transcription);
});

// WP6 stage two: the dialog no longer picks local or cloud; the engine chosen on
// the settings page does. Choosing FineSub must still send stage one's request.
test("the settings page's FineSub sends the same request as stage one", () => {
  const value = requestForTranscriptionEngine("finesub", defaultTaskRequest(wp6Media), wp6Media);
  assert.equal(JSON.stringify(value), JSON.stringify({ ...BEFORE_LOCAL, transcription: { engine: "finesub", options: {} } }));
  assert.equal(JSON.stringify(value), JSON.stringify(requestForEngine("local", defaultTaskRequest(wp6Media), wp6Media)));
});

test("another engine is recorded in the request, the cloud's goes to the cloud provider", () => {
  const settings = defaultTaskRequest(wp6Media);
  const mai2 = requestForTranscriptionEngine("mai2", settings, wp6Media);
  assert.equal(mai2.provider, "local");
  assert.deepEqual(mai2.transcription, { engine: "mai2", options: {} });
  assert.equal(JSON.stringify(withoutTranscription(mai2).rest), JSON.stringify(BEFORE_LOCAL));
  const cloud = requestForTranscriptionEngine("finesub-cloud", settings, wp6Media);
  assert.equal(JSON.stringify(cloud), JSON.stringify(requestForEngine("cloud", settings, wp6Media)));
});

test("a source-text axis runs here on FineSub whatever engine is chosen", () => {
  const settings = defaultTaskRequest(wp6Media);
  for (const engine of ["mai2", "finesub-cloud", "finesub"]) {
    const value = requestForTranscriptionEngine(engine, settings, wp6Media, true);
    assert.equal(value.provider, "local", engine);
    assert.deepEqual(value.transcription, { engine: "finesub", options: {} }, engine);
  }
});

test("the task list names the engine, and old snapshots fall back by provider", () => {
  assert.equal(taskTranscriptionEngine({ ...snapshot(), transcription_engine: "mai2" }, "local"), "mai2");
  assert.equal(taskTranscriptionEngine(snapshot(), "local"), "finesub");
  assert.equal(taskTranscriptionEngine({ ...snapshot(), provider: "cloud" }, "cloud"), "finesub-cloud");
  assert.equal(transcriptionEngineLabel("mai2"), "MAI-Transcribe-2.5");
  assert.equal(transcriptionEngineLabel("gemini-transcribe"), "Gemini Transcribe 1");
  assert.equal(transcriptionEngineLabel("moss-pro"), "MOSS Pro");
  assert.equal(transcriptionEngineLabel("finesub-cloud"), "Whisper 工程");
  assert.equal(transcriptionEngineLabel("someday"), "someday");
  assert.equal(transcriptionEngineLabel("moss-diarization-aligner", "mai2"), "MAI-Transcribe-2.5（增强）");
  assert.equal(transcriptionEngineLabel("moss-diarization-aligner"), "引擎增强");
});

// `runtime.ready` is the recognition tier. A source-text axis recognises
// nothing, so it must not be refused for a missing ASR runtime -- the provider
// checks the tier it does need when it starts the task.
test("PipelineController lets a source-text axis through without the ASR runtime", async () => {
  let started = false;
  const provider = {
    async capabilities() { return capabilities({ runtime: { ready: false, issues: [{ code: "missing_runtime", message: "AI 运行时缺失" }] } }); },
    async start() { started = true; return snapshot("queued"); },
  };
  const controller = new PipelineController(provider);
  await controller.start({ ...request(), target: "final-srt", axis: { kind: "ja", filename: "a.ass", rows: [] } });
  assert.equal(started, true);
  await assert.rejects(() => new PipelineController(provider).start(request()), /AI 运行时缺失/);
});

test("a cloud API engine starts on its own readiness, not the local GPU runtime's", async () => {
  const unsupported = { ready: false, issues: [{ code: "unsupported_platform", message: "本地 GPU 流水线当前仅支持 Windows x64/NVIDIA" }] };
  const started = [];
  const providerWith = (mai2) => ({
    async capabilities() {
      return capabilities({ runtime: unsupported, transcription_engines: [{ id: "finesub", ...unsupported }, { id: "mai2", ...mai2 }] });
    },
    async start(value) { started.push(value.transcription?.engine); return snapshot("queued"); },
  });
  const mai2 = { ...request(), transcription: { engine: "mai2", options: {} } };
  await startProviderTask(providerWith({ ready: true, issues: [] }), mai2);
  assert.deepEqual(started, ["mai2"]);
  // Its own issue is the one shown, and FineSub is still refused for the platform.
  const keyless = providerWith({ ready: false, issues: [{ code: "missing_key", message: "需要 Key" }] });
  await assert.rejects(() => startProviderTask(keyless, mai2), /需要 Key/);
  await assert.rejects(() => startProviderTask(keyless, { ...request(), transcription: { engine: "finesub", options: {} } }), /仅支持 Windows/);
  // An engine the provider does not list is the provider's to refuse.
  await startProviderTask(keyless, { ...request(), transcription: { engine: "gone", options: {} } });
  assert.deepEqual(started, ["mai2", "gone"]);
});

test("preflight telemetry reports only a fixed code before refusing a start", async () => {
  const reported = [];
  const controller = new PipelineController({
    async capabilities() { return capabilities({runtime: {ready: false, issues: [{message: "private file path"}]}}); },
    async start() { throw new Error("must not start"); },
  }, (provider, code) => reported.push({provider, code}));
  await assert.rejects(() => controller.start({provider: "local", source: {kind: "local_file"}, correction: {media: "text"}}), /private file path/);
  assert.deepEqual(reported, [{provider: "local", code: "runtime_not_ready"}]);
});

test("capability failures report once without starting a task or leaking error text", async () => {
  for (const provider of ["local", "cloud"]) {
    const reported = [];
    const failure = new Error("private key and path");
    const controller = new PipelineController({
      async capabilities() { throw failure; },
      async start() { assert.fail("must not start after capability failure"); },
    }, (...event) => reported.push(event));
    await assert.rejects(controller.start({provider, correction: {media: "text"}}), error => error === failure);
    assert.deepEqual(reported, [[provider, provider === "local" ? "sidecar_unavailable" : "unknown"]]);
  }
});

test("the settings page lists the provider's engines, then the cloud's FineSub", () => {
  const listed = capabilities({
    transcription_engines: [
      { id: "finesub", label: "FineSub", kind: "local-gpu", provider: "local", ready: true, issues: [], billing: "", keys: [],
        features: { speakers: true, word_timestamps: true, separate: true, diarization_levels: ["off", "acoustics"], languages: [] } },
      { id: "mai2", label: "MAI-Transcribe-2", kind: "cloud-api", provider: "local", ready: false,
        issues: [{ code: "missing_key", message: "需要 Key" }], billing: "约 $0.10/小时",
        keys: ["OPENROUTER_STT_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_ENDPOINT"],
        features: { speakers: true, word_timestamps: true, separate: false, diarization_levels: ["off", "acoustics"], languages: [] } },
    ],
  });
  const choices = engineChoices(listed, { authenticated: false });
  assert.deepEqual(choices.map((item) => item.id), ["finesub", "mai2", "finesub-cloud"]);
  assert.deepEqual(choices[1].keys, ["OPENROUTER_STT_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_ENDPOINT"]);
  assert.equal(choices[2].kind, "cloud-service");
  assert.equal(choices[2].ready, false);
  assert.equal(engineChoices(listed, { authenticated: true, remaining: 3 })[2].ready, true);

  // A sidecar that lists no engines has FineSub, ready as its runtime says; none at all says why.
  const older = engineChoices(capabilities(), { authenticated: false });
  assert.deepEqual(older.map((item) => item.id), ["finesub", "finesub-cloud"]);
  const offline = engineChoices(null, { authenticated: false });
  assert.equal(offline[0].ready, false);
  assert.equal(offline[0].issues[0].message, "本地服务尚未启动");
});

test("startProviderTask starts multiple tasks independently and fills started_at", async () => {
  const started = [];
  const provider = {
    async capabilities() { return capabilities(); },
    async start(body) {
      started.push(body.source.title);
      return { ...snapshot("queued"), task_id: `task-${started.length}` };
    },
  };
  const first = await startProviderTask(provider, { ...request(), source: { ...request().source, title: "a" } });
  const second = await startProviderTask(provider, { ...request(), source: { ...request().source, title: "b" } });
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(first.task_id, "task-1");
  assert.equal(second.task_id, "task-2");
  assert.ok(first.started_at);
  assert.ok(second.started_at);
});
