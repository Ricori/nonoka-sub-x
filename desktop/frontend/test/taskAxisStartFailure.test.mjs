import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createFrontendSsrServer, loadFrontendWailsRuntime } from "./helpers/viteSsr.mjs";

const frontendRoot = fileURLToPath(new URL("..", import.meta.url));

test("Aeg task start rejection keeps the saved document and carries revision intent in the sidecar", async t => {
  const server = await createFrontendSsrServer(t, { root: frontendRoot });
  const { setTransport } = await loadFrontendWailsRuntime(server);
  t.after(() => setTransport(null));
  const { startTranscriptionTask } = await server.ssrLoadModule("/src/app/startTranscriptionTask.ts");

  const savedDocument = {
    schema: 1,
    video_id: "existing-media",
    document_id: "existing-media",
    title: "既有稿",
    source: "existing.mp4",
    fp: null,
    rev: 7,
    subtitles: [{ id: "saved-row", t0: 0, t1: 1, ja: "現稿", zh: "当前稿" }],
    tracks: [],
    track_meta: { name: "默认轨", ja: { hidden: false, style: null }, zh: { hidden: false, style: null } },
    styles: "[V4+ Styles]\nStyle: Saved,Arial\n",
    aeg_document: { schema: 1, body_format: "ass", events: [], nodes: [] },
  };
  const bridgeCalls = [];
  let axisSidecar;
  setTransport({
    async call(_objectID, _method, _windowName, request) {
      bridgeCalls.push(request.methodID);
      if (request.methodID === 3574782081) return structuredClone(savedDocument);
      if (request.methodID === 3160308064) {
        axisSidecar = { videoID: request.args[0], value: structuredClone(request.args[1]) };
        return { schema: 1, video_id: request.args[0], axis: request.args[1].axis };
      }
      throw new Error(`unexpected bridge method ${request.methodID}`);
    },
  });

  const aegAxis = {
    kind: "ja",
    filename: "source.ass",
    aeg_source: true,
    aeg_import: true,
    rows: [{ id: "source-row", source_ass_event_id: "source-event", source_ass_style: "Main",
      t0: 2, t1: 3, ja: "新源行", zh: "", spk: "" }],
    aeg_document: { schema: 1, body_format: "ass",
      events: [{ id: "source-event", kind: "Dialogue", segment_id: "source-row", side: "ja" }],
      nodes: [{ kind: "event", eventId: "source-event" }] },
  };
  const rejectedProvider = {
    async capabilities() { return {}; },
    async start() { throw new Error("provider rejected task start"); },
  };
  await assert.rejects(startTranscriptionTask(rejectedProvider, {
    schema: 1,
    provider: "local",
    source: { kind: "local_file", path: "C:\\media.mp4", title: "片子", video_id: "existing-media" },
    target: "final-srt",
    language: "ja",
    device: "cuda",
    gpu_tier: "auto",
    separate: true,
    vocal_profile: "quality",
    correction: { enabled: true, media: "text", retrieval: "none", difficulty: "quality", fast: "auto", extra_info: "", extra_style: "" },
    knowledge: "none",
    cleanup_intermediate: false,
    axis: { kind: "ja", rows: [{ t0: 2, t1: 3, ja: "新源行", zh: "" }] },
  }, "existing-media", aegAxis, undefined, "aeg"), /provider rejected task start/);

  assert.deepEqual(savedDocument.subtitles, [{ id: "saved-row", t0: 0, t1: 1, ja: "現稿", zh: "当前稿" }]);
  assert.equal(savedDocument.rev, 7);
  assert.deepEqual(bridgeCalls, [3574782081, 3160308064],
    "the route reads the current document and writes only its task sidecar before start");
  assert.equal(axisSidecar.videoID, "existing-media");
  assert.equal(axisSidecar.value.kind, "result-policy");
  assert.equal(axisSidecar.value.expected_revision, 7);
  assert.equal(axisSidecar.value.preserve_user_state, false);
  assert.equal(Object.hasOwn(axisSidecar.value, "styles"), false,
    "Aeg's whole-document result policy does not carry the prior style table");
  assert.equal(axisSidecar.value.axis.aeg_document.body_format, "ass");
});

test("an Aeg task start records an absent-document revision precondition", async t => {
  const server = await createFrontendSsrServer(t, { root: frontendRoot });
  const { setTransport } = await loadFrontendWailsRuntime(server);
  t.after(() => setTransport(null));
  const { startTranscriptionTask } = await server.ssrLoadModule("/src/app/startTranscriptionTask.ts");
  let axisSidecar;
  setTransport({
    async call(_objectID, _method, _windowName, request) {
      if (request.methodID === 3574782081) throw Object.assign(new Error("document_not_found"), { status: 404 });
      if (request.methodID === 3160308064) {
        axisSidecar = structuredClone(request.args[1]);
        return { schema: 1, video_id: request.args[0], axis: request.args[1].axis };
      }
      throw new Error(`unexpected bridge method ${request.methodID}`);
    },
  });

  const provider = {
    async capabilities() { return {}; },
    async start() { throw new Error("provider rejected task start"); },
  };
  await assert.rejects(startTranscriptionTask(provider, {
    schema: 1,
    provider: "local",
    source: { kind: "local_file", path: "C:\\media.mp4", title: "片子", video_id: "new-media" },
    target: "final-srt",
    language: "ja",
    device: "cuda",
    gpu_tier: "auto",
    separate: true,
    vocal_profile: "quality",
    correction: { enabled: true, media: "text", retrieval: "none", difficulty: "quality", fast: "auto", extra_info: "", extra_style: "" },
    knowledge: "none",
    cleanup_intermediate: false,
    axis: { kind: "ja", rows: [{ t0: 2, t1: 3, ja: "新源行", zh: "" }] },
  }, "new-media", { kind: "ja", filename: "new.ass", aeg_source: true, aeg_import: true,
    rows: [{ id: "new-row", source_ass_event_id: "new-event", t0: 2, t1: 3, ja: "新源行", zh: "", spk: "" }] },
  undefined, "aeg"),
  /provider rejected task start/);
  assert.equal(axisSidecar.expected_revision, -1);
  assert.equal(axisSidecar.preserve_user_state, false);
});

test("an Aeg empty-axis task captures whole replacement without inheriting old styles", async t => {
  const server = await createFrontendSsrServer(t, { root: frontendRoot });
  const { setTransport } = await loadFrontendWailsRuntime(server);
  t.after(() => setTransport(null));
  const { prepareWorkbenchTask, startTranscriptionTask } = await server.ssrLoadModule("/src/app/startTranscriptionTask.ts");
  const { buildAegSharedDocument } = await server.ssrLoadModule("/src/aeg-editor/aegDocumentFormat.ts");
  const { readAxisSource, sourceAxis } = await server.ssrLoadModule("/src/components/AssImportDialog.tsx");
  const { mediaLibrary } = await server.ssrLoadModule("/src/bridge/library.ts");
  const { axisAssBinding } = await server.ssrLoadModule("/src/subtitles/ass/opened.ts");
  const subtitlePath = "C:\\media\\source.ass";
  const ass = [
    "[Script Info]\nPlayResX: 1280\nPlayResY: 720\n[Events]\n",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n",
    "Dialogue: 0,0:00:01.00,0:00:02.00,,,0,0,0,,\n",
  ].join("");
  const bridgeCalls = [];
  setTransport({
    async call(_objectID, _method, _windowName, request) {
      if (request.methodID === 328103638) {
        assert.deepEqual(request.args, [subtitlePath]);
        return Buffer.from(ass).toString("base64");
      }
      bridgeCalls.push({ methodID: request.methodID, value: structuredClone(request.args[1]) });
      if (request.methodID === 3160308064) return { schema: 1, video_id: request.args[0], axis: request.args[1] };
      if (request.methodID === 3574782081)
        throw Object.assign(new Error("document_not_found"), { status: 404 });
      throw new Error(`unexpected bridge method ${request.methodID}`);
    },
  });
  const provider = {
    async capabilities() { return { runtime: { ready: true }, features: { video_multimodal: false } }; },
    async start() { return { task_id: "empty-task", provider: "local", state: "queued" }; },
  };

  const file = await mediaLibrary.readSubtitle(subtitlePath);
  const source = await readAxisSource(file, "aeg");
  assert.equal(source.filename, "source.ass");
  const picked = await readAxisSource(new File([ass], "source.ass"), "aeg");
  assert.deepEqual(sourceAxis(source), sourceAxis(picked));
  assert.equal(source.decoded.text, picked.decoded.text);
  assert.equal(source.aeg.document.events[0].fields.style, "");
  assert.equal((await readAxisSource(file, "nnk")).aeg, undefined);
  const input = sourceAxis(source);
  const binding = axisAssBinding(input.filename, source.decoded, input.rows, "empty");
  const task = prepareWorkbenchTask({
    schema: 1, provider: "local",
    source: { kind: "local_file", path: "C:\\media.mp4", video_id: "empty-media", title: "片子" },
    target: "final-srt", language: "ja", device: "cuda", gpu_tier: "auto",
    correction: { enabled: true, media: "text" }, knowledge: "none", cleanup_intermediate: false,
  }, { ...input, rows: binding.rows, ass: binding.file }, source.aeg);
  await startTranscriptionTask(provider, task.request, "empty-media", task.axis, undefined, "aeg");

  assert.deepEqual(bridgeCalls.map(call => call.methodID), [3574782081, 3160308064],
    "Aeg empty-axis tasks capture the absent-document revision before start");
  assert.equal(bridgeCalls[1].value.kind, "result-policy");
  assert.equal(bridgeCalls[1].value.expected_revision, -1);
  assert.equal(bridgeCalls[1].value.preserve_user_state, false);
  assert.equal(Object.hasOwn(bridgeCalls[1].value, "styles"), false);
  assert.equal(bridgeCalls[1].value.axis.aeg_source, true);
  assert.equal(bridgeCalls[1].value.axis.rows[0].bind.style, "");
  assert.equal(bridgeCalls[1].value.axis.ass.styles, binding.file.styles);
  const { document } = buildAegSharedDocument({
    subtitles: [{ id: "filled", t0: 1, t1: 2, ja: "音声", zh: "译文",
      ass: { zh: binding.rows[0].bind.lane }, style: { zh: "" } }],
    tracks: [],
    track_meta: { ja: { hidden: false }, zh: { hidden: false } },
    styles: binding.file.styles,
    ass_import: { passthrough: binding.file.passthrough },
  }, source.decoded.text);
  assert.equal(document.events.find(event => event.text === "译文")?.fields.style, "");
});

test("an ordinary NNK empty-axis task keeps the native no-policy route", async t => {
  const server = await createFrontendSsrServer(t, { root: frontendRoot });
  const { setTransport } = await loadFrontendWailsRuntime(server);
  t.after(() => setTransport(null));
  const { startTranscriptionTask } = await server.ssrLoadModule("/src/app/startTranscriptionTask.ts");
  const writes = [];
  setTransport({
    async call(_objectID, _method, _windowName, request) {
      writes.push({ methodID: request.methodID, value: structuredClone(request.args[1]) });
      return { schema: 1, video_id: request.args[0], axis: request.args[1] };
    },
  });
  const provider = {
    async capabilities() { return { runtime: { ready: true }, features: { video_multimodal: false } }; },
    async start() { return { task_id: "nnk-empty-task", provider: "local", state: "queued" }; },
  };

  await startTranscriptionTask(provider, {
    schema: 1, provider: "local",
    source: { kind: "local_file", path: "C:\\media.mp4", video_id: "nnk-empty-media", title: "片子" },
    target: "final-srt", language: "ja", device: "cuda", gpu_tier: "auto",
    correction: { enabled: true, media: "text" }, knowledge: "none", cleanup_intermediate: false,
  }, "nnk-empty-media", { kind: "empty", filename: "source.ass", rows: [] });

  assert.equal(writes.length, 1);
  assert.equal(writes[0].methodID, 3160308064);
  assert.equal(writes[0].value.kind, "empty");
});

test("an accepted local Aeg task is not rebound after provider acceptance", async t => {
  const server = await createFrontendSsrServer(t, { root: frontendRoot });
  const { setTransport } = await loadFrontendWailsRuntime(server);
  t.after(() => setTransport(null));
  const { startTranscriptionTask } = await server.ssrLoadModule("/src/app/startTranscriptionTask.ts");
  const writes = [];
  const saved = { schema: 1, video_id: "accepted-media", document_id: "accepted-media", rev: 3, styles: "styles" };
  setTransport({
    async call(_objectID, _method, _windowName, request) {
      if (request.methodID === 3574782081) return saved;
      if (request.methodID === 3160308064) {
        writes.push(structuredClone(request.args[1]));
        if (writes.length > 1) throw new Error("local task sidecar was written after acceptance");
        return { schema: 1, video_id: "accepted-media", axis: request.args[1].axis };
      }
      throw new Error(`unexpected bridge method ${request.methodID}`);
    },
  });
  const axis = {
    kind: "ja", filename: "source.ass", aeg_source: true, aeg_import: true,
    rows: [{ id: "source-row", source_ass_event_id: "source-event", source_ass_style: "Main",
      t0: 1, t1: 2, ja: "原文", zh: "", spk: "" }],
  };
  const provider = {
    async capabilities() { return { features: { video_multimodal: false } }; },
    async start() { return { task_id: "accepted-task", provider: "local", state: "queued" }; },
  };

  await startTranscriptionTask(provider, {
    schema: 1, provider: "local",
    source: { kind: "local_file", path: "C:\\media.mp4", title: "片子", video_id: "accepted-media" },
    target: "final-srt", language: "ja", device: "cuda", gpu_tier: "auto",
    correction: { enabled: true, media: "text" }, knowledge: "none", cleanup_intermediate: false,
    axis: { kind: "ja", rows: [{ t0: 1, t1: 2, ja: "原文", zh: "" }] },
  }, "accepted-media", axis, undefined, "aeg");

  assert.equal(writes.length, 1);
  assert.equal(writes[0].task_id, undefined);
  assert.equal(writes[0].preserve_user_state, false);
  assert.equal(Object.hasOwn(writes[0], "styles"), false);
  assert.equal(writes[0].axis.rows[0].id, "source-row");
});

test("a cloud Aeg submission asks the relay to bind its projection before upload", async t => {
  const server = await createFrontendSsrServer(t, { root: frontendRoot });
  const { setTransport } = await loadFrontendWailsRuntime(server);
  t.after(() => setTransport(null));
  const { startTranscriptionTask } = await server.ssrLoadModule("/src/app/startTranscriptionTask.ts");
  const writes = [];
  const saved = { schema: 1, video_id: "accepted-cloud-media", document_id: "accepted-cloud-media", rev: 3,
    styles: "styles" };
  setTransport({
    async call(_objectID, _method, _windowName, request) {
      if (request.methodID === 3574782081) return saved;
      if (request.methodID === 3160308064) {
        writes.push(structuredClone(request.args[1]));
        return { schema: 1, video_id: "accepted-cloud-media", axis: request.args[1].axis };
      }
      throw new Error(`unexpected bridge method ${request.methodID}`);
    },
  });
  const axis = {
    kind: "ja", filename: "source.ass", aeg_source: true, aeg_import: true,
    rows: [{ id: "source-row", source_ass_event_id: "source-event", source_ass_style: "Main",
      t0: 1, t1: 2, ja: "原文", zh: "", spk: "" }],
  };
  let launch;
  const provider = {
    async capabilities() { return { features: { video_multimodal: false } }; },
    async start(_request, options) { launch = options; return { task_id: "accepted-cloud-task", provider: "cloud", state: "queued" }; },
  };

  await startTranscriptionTask(provider, {
    schema: 1, provider: "cloud",
    source: { kind: "uploaded_audio", object_id: "accepted-cloud-media", title: "片子" },
    target: "final-srt", language: "ja", device: "cuda", gpu_tier: "auto",
    correction: { enabled: true, media: "text" }, knowledge: "none", cleanup_intermediate: false,
    axis: { kind: "ja", rows: [{ t0: 1, t1: 2, ja: "原文", zh: "" }] },
  }, "accepted-cloud-media", axis, undefined, "aeg");

  assert.deepEqual(launch, { bindDocumentAxis: true });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].task_id, undefined);
  assert.equal(writes[0].preserve_user_state, false);
  assert.equal(writes[0].axis.rows[0].id, "source-row");
});
