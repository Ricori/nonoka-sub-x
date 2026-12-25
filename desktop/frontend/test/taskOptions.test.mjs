import assert from "node:assert/strict";
import test from "node:test";

import { engineLabelsSpeakers, engineOptionFields, engineOptions } from "../src/home/engineOptions.ts";
import { baseEngine, engineBoostView, engineSettings, engineSettingUpdate, engineSettingValue } from "../src/components/engineChoices.ts";
import { needsJudge, newSideTrack, parseOffset, sideTrackProblem, sideTrackRequest } from "../src/home/sideTracks.ts";
import { defaultTaskRequest, requestForTranscriptionEngine } from "../src/home/defaultRequest.ts";

const entry = { id: "loc_1", sourcePath: "/v/a.mp4", title: "a", fingerprint: "f", duration: 60 };

test("only what the user changed is sent to the engine, typed as the engine reads it", () => {
  assert.deepEqual(engineOptions("qwen-asr", {}), {});
  const values = { split_length_scale: "0.8", repair: "off", fallback: "scribe", overlap_cue: "off", aligner: "auto" };
  assert.deepEqual(engineOptions("qwen-asr", values), { split_length_scale: 0.8, repair: "off", fallback: "scribe", overlap_cue: false });
  // MAI times its own words and is never asked again elsewhere: those choices do not reach it
  assert.deepEqual(engineOptions("mai2", values), { split_length_scale: 0.8, repair: "off", overlap_cue: false });
  assert.deepEqual(engineOptions("finesub", values), {});
  assert.deepEqual(engineOptionFields("finesub-cloud"), []);
});

test("the engine's options go into the request of that engine alone", () => {
  const request = defaultTaskRequest(entry);
  const local = requestForTranscriptionEngine("moss-pro", request, entry, false, { fallback: "mai2" });
  assert.deepEqual(local.transcription, { engine: "moss-pro", options: { fallback: "mai2" } });
  assert.deepEqual(requestForTranscriptionEngine("finesub-cloud", request, entry, false, { fallback: "mai2" }).transcription,
    { engine: "finesub-cloud", options: {} });
  assert.deepEqual(requestForTranscriptionEngine("finesub", request, entry).transcription, { engine: "finesub", options: {} });
});

test("an offset is seconds or clock time, either way round", () => {
  assert.deepEqual(["", "90", "1:30", "1:02:03.5", "-10:00", "-0"].map(parseOffset), [0, 90, 90, 3723.5, -600, 0]);
  assert.deepEqual(["abc", "1:", "1:2:3:4", "--3"].map(parseOffset), [null, null, null, null]);
});

test("a side track says what is missing, then becomes the request's", () => {
  const work = newSideTrack("media", "C:\\字幕\\第1話.ass", "auto", "k1");
  assert.match(sideTrackProblem(work), /声音/);
  assert.match(sideTrackProblem({ ...work, audio: "present" }), /来源/);
  const filled = { ...work, audio: "present", reliability: "official", offset: "2:05" };
  assert.equal(sideTrackProblem(filled), "");
  const chat = { ...newSideTrack("chat", "/x/s.live_chat.json", "ja", "k2"), offset: "-10:00" };
  assert.equal(sideTrackProblem(chat), "");
  assert.equal(needsJudge([chat]), false);
  assert.equal(needsJudge([chat, filled]), true);
  assert.equal(needsJudge([{ ...filled, audio: "absent" }]), false);
  const [first, second] = sideTrackRequest([filled, chat]);
  assert.deepEqual({ ...first, reliability: undefined }, {
    kind: "media", path: work.path, language: "ja", label: "主播同步观看的作品的字幕（第1話.ass）", offset: 125, audio: "present", reliability: undefined,
  });
  assert.match(first.reliability, /官方/);
  assert.deepEqual(second, { kind: "chat", path: chat.path, language: "ja", label: "直播间观众的实时弹幕", offset: -600 });
});

test("only the Whisper engines need speaker separation chosen; the others label speakers themselves", () => {
  for (const engine of ["finesub", "finesub-cloud"]) assert.equal(engineLabelsSpeakers(engine, { features: { speakers: true } }), false);
  for (const engine of ["mai2", "scribe", "gemini-transcribe", "qwen-asr", "moss-pro", "moss-local", "moss-diarization-aligner"]) assert.equal(engineLabelsSpeakers(engine), true);
  assert.equal(engineLabelsSpeakers("other", { features: { speakers: false } }), false);
});

test("an engine's setting shows its default until one is saved, and the default is not kept", () => {
  const [gemini] = engineSettings("gemini-transcribe");
  const [moss] = engineSettings("moss-pro");
  assert.deepEqual([engineSettingValue(gemini, undefined), engineSettingValue(moss, {})], ["off", "on"]);
  assert.equal(engineSettingValue(moss, { paid: false }), "off");
  assert.deepEqual([engineSettingUpdate(gemini, "on"), engineSettingUpdate(gemini, "off"), engineSettingUpdate(moss, "off")], [true, null, false]);
  assert.deepEqual(engineSettings("mai2"), []);
});

test("the engine boost is offered beside a cloud engine and needs local MOSS", () => {
  const boost = "moss-diarization-aligner";
  const choice = (id, kind, ready = true, issues = []) => ({ id, label: id, kind, ready, issues, billing: "", keys: [] });
  const listed = (moss) => [choice("finesub", "local-gpu"), choice("mai2", "cloud-api"), choice("moss-pro", "cloud-api"), moss,
    choice(boost, "local-gpu", false), choice("finesub-cloud", "cloud-service")];
  const ready = listed(choice("moss-local", "local-gpu"));
  const saved = { [boost]: { rows: "mai2" } };

  assert.equal(baseEngine("scribe", saved), "scribe");
  assert.equal(baseEngine(boost, saved), "mai2");
  assert.equal(baseEngine(boost, undefined), "");

  const flags = (view) => view && [view.on, view.usable, view.installable];
  assert.deepEqual(flags(engineBoostView(ready, "mai2", saved)), [false, true, false]);
  assert.deepEqual(flags(engineBoostView(ready, boost, saved)), [true, true, false]);
  assert.equal(engineBoostView(ready, "finesub", saved), null);
  assert.equal(engineBoostView(ready, "moss-local", saved), null);
  assert.equal(engineBoostView(ready.filter((item) => item.id !== boost), "mai2", saved), null);
  for (const engine of ["moss-pro", "finesub-cloud"]) assert.deepEqual(flags(engineBoostView(ready, engine, saved)), [false, false, false]);

  // MOSS not installed: nothing to turn on, but one that is on can still be turned off
  const missing = listed(choice("moss-local", "local-gpu", false, [{ code: "missing_model", message: "" }]));
  assert.deepEqual(flags(engineBoostView(missing, "mai2", saved)), [false, false, true]);
  assert.deepEqual(flags(engineBoostView(missing, boost, saved)), [true, false, true]);
  const mac = listed(choice("moss-local", "local-gpu", false, [{ code: "unsupported_platform", message: "" }]));
  assert.deepEqual(flags(engineBoostView(mac, "mai2", saved)), [false, false, false]);
});
