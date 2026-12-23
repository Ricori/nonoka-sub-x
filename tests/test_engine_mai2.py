"""MAI-Transcribe-2.5 (MAI2) as a transcription engine.

Offline throughout: the provider's answers are the recorded ones (`tests/fixtures/transcription/cases/`, raw answers
in the backend's own cache layout, recorded through FineSub's unmodified `speech/joint/`), copied into the job's cache
directory so the engine replays them; ffprobe is stood in for. The runs are the launcher's (`launcher_only`): no
repair, the lines without a sentence-boundary model, held to the line baselines (`expected/<case>.json`).
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from nonoka_x import config  # noqa: E402
from nonoka_x.transcription import (  # noqa: E402
    ReadinessContext,
    TranscriptionEngine,
    TranscriptionJob,
    audio,
    keys,
    read_transcript,
)
from nonoka_x.transcription import lines as L  # noqa: E402
from nonoka_x.transcription.engines import cloud, mai2  # noqa: E402
from nonoka_x.transcription.segmentation import dp as seg  # noqa: E402
from tests.joint_support import launcher_only  # noqa: E402

FIXTURES = ROOT / "tests" / "fixtures" / "transcription"
SOURCE = FIXTURES / "source.bin"


class Store:
    def __init__(self, root: Path, pools: dict[str, list[tuple[str, str]]]):
        self.root = root
        self.pools = pools

    def key_pool(self, name):
        return tuple(config.KeyEntry(label, value) for label, value in self.pools.get(name, ()))

    def state_file(self, name):
        return self.root / "state" / f"{name}.json"


class Runtime:
    def __init__(self, media: bool = True):
        self.media = media

    def component_ready(self, component):
        return self.media and component == "media"

    def tool_path(self, name):
        return Path(f"C:/tools/{name}.exe") if self.media else None

    def model_dir(self, model):
        return None


class Recorder:
    def __init__(self, cancelled: bool = False):
        self.warnings: list[tuple[str, str]] = []
        self.logs: list[tuple[str, dict | None]] = []
        self._cancelled = cancelled

    def stage(self, *a, **k):
        pass

    def progress(self, *a, **k):
        pass

    def log(self, message, fields=None):
        self.logs.append((message, fields))

    def warning(self, code, message):
        self.warnings.append((code, message))

    def cancelled(self):
        return self._cancelled


def load(name: str) -> tuple[dict, dict]:
    case = json.loads((FIXTURES / "cases" / name / "case.json").read_text(encoding="utf-8"))
    expected = json.loads((FIXTURES / "expected" / f"{name}.json").read_text(encoding="utf-8"))
    return case, expected


def job_for(tmp_path: Path, name: str, *, cached: bool = True, options=None) -> TranscriptionJob:
    case, _ = load(name)
    task = tmp_path / "task"
    task.mkdir(parents=True)
    if cached:
        shutil.copytree(FIXTURES / "cases" / name / "cache", task / "cache")
    return TranscriptionJob(source=SOURCE, language=case["language"], task_dir=task, cache_dir=task / "cache",
                            target="final-srt", options=options or {})


@pytest.fixture
def engine(tmp_path: Path, monkeypatch):
    launcher_only(monkeypatch)
    store = Store(tmp_path, {keys.OPENROUTER_STT_KEY: [("", "or-key")]})
    monkeypatch.setattr(audio, "probe_media_duration", lambda path, **k: pytest.fail("no duration stubbed"))
    yield mai2.Mai2Engine(store, Runtime())
    keys.use_store(None)
    audio.use_runtime(None)


def with_duration(monkeypatch, name: str) -> None:
    case, _ = load(name)
    monkeypatch.setattr(audio, "probe_media_duration", lambda path, **k: case["duration"])


def baseline_lines(expected: dict, variant: str, *, scale: float = 1.0) -> list[dict]:
    """The baseline's lines as `transcript.json` carries them (`joint.document`'s rules, written out here), one
    person's pieces around an interjection joined."""
    segments, merges = L.overlap_cues(expected["lines"][variant]["segments"],
                                      params=seg.split_params_for_length_scale(scale))
    assert merges == expected["lines"][variant]["merges"]
    return [{"id": str(i + 1), "start": s["start"], "end": s["end"], "text": s["text"], "speaker": s["line_speaker"],
             **({"words": [{"text": w["word"], "start": w["start"], "end": w["end"]} for w in s["words"]]}
                if s.get("words") else {})}
            for i, s in enumerate(segments)]


def no_network(monkeypatch) -> list:
    asked = []

    def refuse(*args, **kwargs):
        asked.append(args)
        raise AssertionError("an offline test must not call MAI2")

    monkeypatch.setattr(mai2.Caller, "__call__", refuse)
    return asked


# --- the spec and readiness ---------------------------------------------------------------------------------


def test_the_spec_says_what_the_engine_needs() -> None:
    spec = mai2.SPEC
    assert isinstance(mai2.Mai2Engine(), TranscriptionEngine)
    assert (spec.id, spec.kind, spec.provider) == ("mai2", "cloud-api", "local")
    assert spec.keys == ("VERCEL_STT_KEY", "OPENROUTER_STT_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_ENDPOINT")
    assert spec.label == "MAI-Transcribe-2.5"
    assert spec.environment.components == ("media",) and spec.environment.gpu == "none"
    assert not spec.environment.models and spec.environment.optional_components == ("asr-runtime",)
    assert spec.environment.optional_models == ("speaker-embedding", *cloud.JOINT_MODELS)
    assert spec.features.speakers and spec.features.word_timestamps and not spec.features.separate
    assert "$0.10/小时" in spec.billing


def test_readiness_names_the_missing_keys(tmp_path: Path) -> None:
    store = Store(tmp_path, {})
    issues = mai2.Mai2Engine(store, Runtime()).readiness(ReadinessContext(target="final-srt")).issues
    assert [i.code for i in issues] == ["missing_key"]
    store.pools = {keys.AZURE_SPEECH_KEY: [("", "az")]}  # a key without its endpoint opens no route
    assert not mai2.Mai2Engine(store, Runtime()).readiness(ReadinessContext()).ready
    store.pools[keys.AZURE_SPEECH_ENDPOINT] = [("", "https://r.test")]
    assert mai2.Mai2Engine(store, Runtime()).readiness(ReadinessContext()).ready
    store.pools = {keys.OPENROUTER_STT_KEY: [("", "or")]}
    assert mai2.Mai2Engine(store, Runtime()).readiness(ReadinessContext()).ready
    store.pools = {keys.VERCEL_STT_KEY: [("", "vc")]}
    assert mai2.Mai2Engine(store, Runtime()).readiness(ReadinessContext()).ready


def test_readiness_needs_the_media_tools_and_a_store(tmp_path: Path) -> None:
    store = Store(tmp_path, {keys.OPENROUTER_STT_KEY: [("", "or")]})
    assert [i.code for i in mai2.Mai2Engine(store, Runtime(media=False)).readiness(ReadinessContext()).issues] == [
        "missing_component"]
    assert [i.code for i in mai2.Mai2Engine(store, None).readiness(ReadinessContext()).issues] == ["runtime_unavailable"]
    assert [i.code for i in mai2.Mai2Engine(None, Runtime()).readiness(ReadinessContext()).issues] == [
        "config_unavailable"]


def test_the_route_prefers_vercel_then_openrouter_then_the_azure_resource(tmp_path: Path) -> None:
    store = Store(tmp_path, {keys.VERCEL_STT_KEY: [("", "vc-key")], keys.OPENROUTER_STT_KEY: [("", "or-key")],
                             keys.AZURE_SPEECH_KEY: [("", "az")], keys.AZURE_SPEECH_ENDPOINT: [("", "https://r.test")]})
    caller = mai2.route(store)
    assert (caller.via, caller.key) == ("vercel", "vc-key")
    del store.pools[keys.VERCEL_STT_KEY]
    caller = mai2.route(store)
    assert (caller.via, caller.key) == ("openrouter", "or-key")
    del store.pools[keys.OPENROUTER_STT_KEY]
    caller = mai2.route(store)
    assert (caller.via, caller.key, caller.endpoint) == ("azure", "az", "https://r.test")
    store.pools = {}
    assert mai2.route(store) is None


# --- reading the two answer formats -----------------------------------------------------------------------


def test_both_recorded_answer_formats_are_read() -> None:
    openrouter = json.loads(next((FIXTURES / "cases" / "mai2-openrouter-windows" / "cache" / "mai2")
                                 .glob("w-*.raw.json")).read_text(encoding="utf-8"))
    azure = json.loads(next((FIXTURES / "cases" / "mai2-azure-repair" / "cache" / "mai2")
                            .glob("w-*.raw.json")).read_text(encoding="utf-8"))
    assert "words" in openrouter and "phrases" in azure
    for answer, count in ((openrouter, len(openrouter["words"])),
                          (azure, sum(len(p["words"]) for p in azure["phrases"]))):
        words = mai2.answer_words(answer, 100.0)
        assert len(words) == count and words
        assert all(w["start"] >= 100.0 and w["end"] >= w["start"] and w["text"] for w in words)
        assert {w["speaker"] for w in words} <= {f"S{n}" for n in range(10)}
    first = azure["phrases"][0]["words"][0]
    assert mai2.azure_words(azure, 0.0)[0]["start"] == first["offsetMilliseconds"] / 1000
    w0 = openrouter["words"][0]
    assert mai2.openrouter_words(openrouter, 0.0)[0] == {"start": w0["start"], "end": w0["end"],
                                                         "speaker": f"S{w0['speaker']}", "text": w0["word"]}


def test_the_requests_name_mai_transcribe_2_5_on_every_route(tmp_path: Path, monkeypatch) -> None:
    clip = tmp_path / "clip.mp3"
    clip.write_bytes(b"mp3")
    sent = []
    phrases = {"phrases": [{"speaker": 1, "text": "x", "words": [
        {"text": "x", "offsetMilliseconds": 500, "durationMilliseconds": 200}]}]}

    def handler(request):
        sent.append(request)
        if "vercel" in str(request.url):
            return httpx.Response(200, json={"text": "x", "providerMetadata": {"azure": phrases}})
        return httpx.Response(200, json=phrases if "cognitive" in str(request.url) else {"words": []})

    monkeypatch.setattr(mai2, "_client", lambda: httpx.Client(transport=httpx.MockTransport(handler)))
    got = mai2.Caller("vercel", "vk")(clip, locale="ja")
    assert got == phrases  # the Azure part alone, the shape the cache keeps
    assert mai2.answer_words({"providerMetadata": {"azure": phrases}}, 1.0) == mai2.azure_words(phrases, 1.0)
    request = sent[-1]
    assert str(request.url) == mai2.VERCEL_API and request.headers["authorization"] == "Bearer vk"
    assert request.headers["ai-model-id"] == "microsoft/mai-transcribe-2.5"
    body = json.loads(request.content)
    assert body["mediaType"] == "audio/mpeg" and body["providerOptions"]["azure"] == {
        "timestamps": "word", "diarization": {"enabled": True}, "locales": ["ja"]}  # no switch for the masks: `fish` fills them

    mai2.Caller("openrouter", "ok")(clip, locale="ja")
    assert json.loads(sent[-1].content)["model"] == "microsoft/mai-transcribe-2.5"
    mai2.Caller("azure", "ak", "https://r.cognitiveservices.azure.com")(clip, locale="ja")
    assert b'"model": "MAI-Transcribe-2.5"' in sent[-1].content
    assert mai2.azure_definition(None)["enhancedMode"]["model"] == "MAI-Transcribe-2.5"


def test_a_vercel_answer_without_word_times_is_an_error() -> None:
    with pytest.raises(mai2.Mai2Error, match="without word times"):
        mai2.vercel_answer({"providerMetadata": {"azure": {"phrases": [{"text": "hello", "words": []}]}}})
    with pytest.raises(mai2.Mai2Error, match="without the Azure phrases"):
        mai2.vercel_answer({"text": "hello"})


def test_a_task_keeps_the_window_its_answers_were_cached_with(tmp_path: Path) -> None:
    cached = FIXTURES / "cases" / "mai2-openrouter-windows" / "cache"
    audio_id = mai2.audio_fingerprint(SOURCE)
    assert mai2.kept_window(cached, audio_id, "openrouter") == 3000.0
    assert mai2.kept_window(cached, audio_id, "vercel") == 3000.0  # moved to another route: the calls it made stand
    assert mai2.kept_window(tmp_path / "empty", audio_id, "openrouter") == 3000.0
    assert mai2.kept_window(tmp_path / "empty", audio_id, "vercel") == 7140.0
    assert mai2.kept_window(cached, "another recording", "vercel") == 7140.0


# --- a run ---------------------------------------------------------------------------------------------------


def test_windows_stitch_into_the_baselines_lines(engine, tmp_path: Path, monkeypatch) -> None:
    """Two OpenRouter windows (at most 50 min) of a 57-min source: `transcript.json` holds the baseline's lines with
    each line's speaker (each window's labels kept apart, `stitch`)."""
    name = "mai2-openrouter-windows"
    _, expected = load(name)
    with_duration(monkeypatch, name)
    asked = no_network(monkeypatch)
    report = Recorder()
    result = engine.transcribe(job_for(tmp_path, name), report)
    assert not asked
    document = read_transcript(result.transcript_json)
    assert result.transcript_json == tmp_path / "task" / "transcript.json"
    assert (document.engine, document.model, document.language, document.duration) == (
        "mai2", "mai-transcribe-2.5", "ja", 3400.0)
    assert [line.to_dict() for line in document.lines] == baseline_lines(expected, "scale-1.0")
    assert document.metadata["log"] == expected["transcript"]["log"]  # the two windows
    assert document.metadata["via"] == "openrouter" and document.metadata["repair"] == "unavailable"
    assert {"silero", "sbd", "voiceprint"} <= set(document.metadata["missing"])
    assert document.metadata["sentence_boundary_model"] is False
    assert len({line.speaker for line in document.lines}) > 1
    assert {line.speaker.split(":")[0] for line in document.lines} == {"w0", "w1"}
    # every window cached: nothing to upload, nothing to pay, no estimate and no upload notice
    assert report.warnings == []


def test_without_repair_the_transcript_is_the_baseline_less_what_the_reask_inserted(
        engine, tmp_path: Path, monkeypatch) -> None:
    """The Azure case was recorded with repair on (a gap Silero heard speech in, re-asked). In the launcher nothing
    hears the gap: the units are the baseline's less exactly the `inserted` words, all inside the logged gaps."""
    name = "mai2-azure-repair"
    case, expected = load(name)
    want = [u for turn in expected["transcript"]["turns"] for u in turn["units"]]
    (entry,) = [e for e in expected["transcript"]["log"] if e.get("repair") == "miss"]
    got = mai2.transcribe(SOURCE, cache_root=FIXTURES / "cases" / name / "cache", language=case["language"],
                          via="azure", repair="off", caller=None, offline=True, duration=case["duration"])
    units = json.loads(json.dumps([u.as_dict() for u in got.units()]))
    dropped = [u for u in want if u not in units]
    assert [u for u in want if u in units] == units  # nothing else moved
    assert len(dropped) == entry["inserted"] > 0
    assert all(any(lo - 0.3 <= u["start"] and u["end"] <= hi + 0.3 for lo, hi in entry["gaps"]) for u in dropped)
    assert got.log == []

    store = Store(tmp_path, {keys.AZURE_SPEECH_KEY: [("", "az")], keys.AZURE_SPEECH_ENDPOINT: [("", "https://r")]})
    with_duration(monkeypatch, name)
    no_network(monkeypatch)
    result = mai2.Mai2Engine(store, Runtime()).transcribe(job_for(tmp_path, name), Recorder())
    document = read_transcript(result.transcript_json)
    assert document.metadata["via"] == "azure" and "log" not in document.metadata
    assert document.metadata["repair"] == "unavailable"
    assert sum(len(line.words or ()) for line in document.lines) == len(units)


def test_the_estimate_names_the_route_the_hours_and_what_a_repair_adds() -> None:
    plain = mai2.estimate_notice(3600.0, via="vercel", repair="off")
    assert "MAI-Transcribe-2.5（vercel）" in plain and "1.00 小时，约 $0.10" in plain and "补问" not in plain
    assert "6%" in mai2.estimate_notice(3600.0, via="vercel", repair="on")


def test_the_estimate_comes_before_the_first_upload(engine, tmp_path: Path, monkeypatch) -> None:
    """A new task: the estimate and the upload notice go out once, before the first window."""
    name = "mai2-openrouter-windows"
    with_duration(monkeypatch, name)
    first = json.loads((FIXTURES / "cases" / name / "cache" / "mai2" / "w-0.0-2995.0.raw.json").read_text(
        encoding="utf-8"))
    report = Recorder()
    uploads = []

    def answer(caller, clip, *, locale):
        uploads.append((caller.via, caller.key, locale, clip.parent.name, [code for code, _ in report.warnings]))
        return first

    def clip(src, start, end, out, **k):  # the window's cache name, so the test can see which window went
        path = Path(out).parent / f"w-{start:.1f}-{end:.1f}" / "window.mp3"
        path.parent.mkdir(parents=True)
        path.write_bytes(b"mp3")
        return path

    monkeypatch.setattr(mai2.Caller, "__call__", answer)
    monkeypatch.setattr(mai2, "extract_upload_mp3", clip)
    result = engine.transcribe(job_for(tmp_path, name, cached=False), report)
    # no pause to cut at: the windows end at their nominal points
    assert [u[:4] for u in uploads] == [("openrouter", "or-key", "ja", "w-0.0-3000.0"),
                                        ("openrouter", "or-key", "ja", "w-2940.0-3400.0")]
    assert [u[4] for u in uploads] == [["cloud-asr-cost", "cloud-asr-upload"]] * 2
    assert "MAI-Transcribe-2.5（openrouter）" in report.warnings[0][1] and "0.94 小时" in report.warnings[0][1]
    assert read_transcript(result.transcript_json).model == "mai-transcribe-2.5"
    identity = json.loads((tmp_path / "task" / "cache" / "mai2" / "identity.json").read_text(encoding="utf-8"))
    assert (identity["model"], identity["window"]) == ("mai-transcribe-2.5", 3000.0)


def test_a_cancelled_task_makes_no_call(engine, tmp_path: Path, monkeypatch) -> None:
    with_duration(monkeypatch, "mai2-openrouter-windows")
    asked = no_network(monkeypatch)
    with pytest.raises(cloud.EngineCancelled):
        engine.transcribe(job_for(tmp_path, "mai2-openrouter-windows", cached=False), Recorder(cancelled=True))
    assert not asked

    def clip(src, start, end, out, **k):
        Path(out).write_bytes(b"mp3")
        return Path(out)

    monkeypatch.setattr(mai2, "extract_upload_mp3", clip)

    class LateCancel(Recorder):
        def cancelled(self):  # not yet when the run starts; by the first upload it is
            self.asks = getattr(self, "asks", 0) + 1
            return self.asks > 1

    with pytest.raises(cloud.EngineCancelled):
        engine.transcribe(job_for(tmp_path / "again", "mai2-openrouter-windows", cached=False), LateCancel())
    assert not asked


def test_without_keys_the_run_stops_at_its_first_call(tmp_path: Path, monkeypatch) -> None:
    with_duration(monkeypatch, "mai2-openrouter-windows")
    launcher_only(monkeypatch)
    monkeypatch.setattr(mai2, "extract_upload_mp3", lambda src, start, end, out, **k: Path(out))
    with pytest.raises(mai2.Mai2Error, match="缺少服务商 key"):
        mai2.Mai2Engine(Store(tmp_path, {}), Runtime()).transcribe(
            job_for(tmp_path, "mai2-openrouter-windows", cached=False), Recorder())
    keys.use_store(None)


def test_a_bad_length_scale_is_refused(engine, tmp_path: Path) -> None:
    with pytest.raises(cloud.CloudEngineError, match="length_scale"):
        engine.transcribe(job_for(tmp_path, "mai2-openrouter-windows", options={"split_length_scale": 3}),
                          Recorder())


def test_the_retry_after_a_busy_gateway(monkeypatch, tmp_path: Path) -> None:
    statuses = iter([503, 200])

    def handler(request):
        status = next(statuses)
        return httpx.Response(status, json={"words": []} if status == 200 else {"error": "busy"})

    monkeypatch.setattr(mai2, "_client", lambda: httpx.Client(transport=httpx.MockTransport(handler)))
    clip = tmp_path / "clip.mp3"
    clip.write_bytes(b"mp3")
    waits = []
    assert mai2.Caller("openrouter", "k", sleep=waits.append)(clip, locale="ja") == {"words": []}
    assert waits == [mai2.RETRY_WAITS[0]]


# --- the launcher's environment -----------------------------------------------------------------------------


def run_in_launcher(tmp_path: Path, *, module: str, engine: str, case: str, pools: dict[str, str]) -> None:
    """In a fresh interpreter that cannot import FineSub, numpy, torch or onnx, `engines.<module>.<engine>`
    imports and runs a whole transcription of `case` (from its cached answers), and loads no model code.
    Shared by the cloud engines' tests."""
    data, _ = load(case)
    task = tmp_path / "task"
    shutil.copytree(FIXTURES / "cases" / case / "cache", task / "cache")
    script = f"""
import builtins, sys
sys.path.insert(0, {str(ROOT / 'src')!r})
real = builtins.__import__
def guard(name, *a, **k):
    if name.split('.')[0] in {{'finesub', 'finesub_bootstrap', 'numpy', 'torch', 'onnx', 'onnxruntime'}}:
        raise ImportError('not in the launcher: ' + name)
    return real(name, *a, **k)
builtins.__import__ = guard
from pathlib import Path
from nonoka_x import config
from nonoka_x.transcription import ReadinessContext, TranscriptionJob, EventReporter, audio, read_transcript
from nonoka_x.transcription.engines import {module}
POOLS = {pools!r}
class Store:
    root = Path({str(tmp_path)!r})
    def key_pool(self, name):
        return (config.KeyEntry('', POOLS[name]),) if name in POOLS else ()
    def state_file(self, name):
        return self.root / 'state' / (name + '.json')
class Runtime:
    def component_ready(self, c): return c == 'media'
    def tool_path(self, n): return None
    def model_dir(self, m): return None
from nonoka_x.transcription import enhance
enhance.missing_modules = lambda *names: list(names)  # this interpreter has them; the launcher does not
audio.probe_media_duration = lambda path, **k: {data['duration']!r}
engine = {module}.{engine}(Store(), Runtime())
assert engine.readiness(ReadinessContext()).ready
job = TranscriptionJob(source=Path({str(SOURCE)!r}), language={data['language']!r}, task_dir=Path({str(task)!r}),
                       cache_dir=Path({str(task / 'cache')!r}), target='final-srt')
result = engine.transcribe(job, EventReporter(lambda kind, payload: None))
assert read_transcript(result.transcript_json).lines
loaded = sorted(m for m in sys.modules if m.split('.')[0] in {{'numpy', 'torch', 'finesub', 'finesub_bootstrap', 'onnx'}})
assert not loaded, loaded
print('ok')
"""
    done = subprocess.run([sys.executable, "-I", "-c", script], cwd=ROOT, capture_output=True, text=True,
                          encoding="utf-8")
    assert done.returncode == 0 and done.stdout.strip() == "ok", done.stdout + done.stderr


def test_the_engine_runs_where_only_the_launcher_is_installed(tmp_path: Path) -> None:
    run_in_launcher(tmp_path, module="mai2", engine="Mai2Engine", case="mai2-openrouter-windows",
                    pools={"OPENROUTER_STT_KEY": "or-key"})
