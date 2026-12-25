"""FineSub as a transcription engine: the transcription package's adapter (`finesub_transcribe.engine`).

Moved from the core (`nonoka_x.transcription.engines.finesub`, WP4a) into the
transcription package (WP-P1). That the algorithms receive the baseline
arguments through it is the quality gate's call equivalence, which runs the
worker and, since WP-P1, the package's own process
(`tests/test_finesub_call_equivalence.py`); here are the adapter's own
pieces, run in this process: the job -> `run_transcription` keywords, the
products, `transcript.json`, and the core's reading of what the package
declares (its spec, its readiness).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from finesub_transcribe import engine as engine_module  # noqa: E402
from finesub_transcribe.engine import (  # noqa: E402
    TranscriptError,
    engine_device,
    engine_stage,
    project_transcript,
    run_plan,
)

from nonoka_x import engine_host  # noqa: E402
from nonoka_x.transcription import (  # noqa: E402
    TranscriptDocument,
    TranscriptionResult,
    read_transcript,
)

ENGINES = ROOT / "engines"
PACKAGE = engine_host.discover(ENGINES)["finesub-transcribe"]
SPEC = PACKAGE.engine_spec()
STABLE_FIXTURE = ROOT / "tests" / "fixtures" / "finesub" / "sample-stable.json"
NATIVE = Path("native") / "finesub-transcribe"

#: `run_pipeline` keywords the worker passes that only the stages after the
#: stable read (the correction request, the speaker exports); the engine
#: leaves them to the correction.
CORRECTION_ONLY = frozenset({
    "llm_media", "llm_retrieval", "llm_difficulty", "llm_proofread", "llm_fast",
    "extra_style", "task_summary", "speaker_tracks", "knowledge_subjects",
})


class RecordingReporter:
    """FineSub's reporter protocol, recorded."""

    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []

    def __getattr__(self, method: str) -> Any:
        if method.startswith("_"):
            raise AttributeError(method)

        def record(*args: Any, **kwargs: Any) -> None:
            self.events.append((method, args))

        return record


class SpecTests(unittest.TestCase):
    """What the core learns of the engine without starting it: `PACKAGE.json`."""

    def test_spec(self) -> None:
        self.assertEqual(SPEC.id, "finesub")
        self.assertEqual(SPEC.kind, "local-gpu")
        self.assertEqual(SPEC.provider, "local")
        self.assertEqual(SPEC.keys, ())
        self.assertEqual(SPEC.features.diarization_levels, ("off", "acoustics", "judge-text", "judge-audio"))
        self.assertTrue(SPEC.features.speakers and SPEC.features.word_timestamps and SPEC.features.separate)
        self.assertEqual(SPEC.environment.components, ("asr-runtime", "media"))
        self.assertEqual(SPEC.environment.models, ("separator", "whisper", "qwen-referee"))
        self.assertEqual(SPEC.environment.optional_models, ("nemotron3", "speaker-embedding"))
        self.assertEqual(type(SPEC).from_dict(json.loads(json.dumps(SPEC.to_dict()))), SPEC)

    def test_the_declared_ids_are_the_runtime_facades(self) -> None:
        from nonoka_x import runtime
        from nonoka_x.model_install import DIARIZATION_MODEL_IDS, PIPELINE_MODEL_IDS

        self.assertEqual(SPEC.environment.components, (runtime.ASR_RUNTIME, runtime.MEDIA))
        self.assertEqual(SPEC.environment.models, PIPELINE_MODEL_IDS)
        self.assertEqual(SPEC.environment.optional_models, DIARIZATION_MODEL_IDS)

    def test_the_gpu_tiers_are_the_engines(self) -> None:
        from finesub.speech.runtime.resources import gpu_tier_cli_choices

        self.assertEqual(PACKAGE.gpu_tiers, tuple(gpu_tier_cli_choices()))

    def test_the_proxy_engine_is_a_transcription_engine(self) -> None:
        from nonoka_x.transcription import TranscriptionEngine

        self.assertIsInstance(engine_host.PackageTranscriptionEngine(PACKAGE), TranscriptionEngine)


class FakeRuntime:
    """The runtime facade as the readiness check asks it: `status()` and `tool_path()`."""

    def __init__(self, *, state: str = "ready", missing_models: set[str] = frozenset(),
                 tools: bool = True, managed: bool = True) -> None:
        self.state, self.missing_models, self.tools, self.managed = state, set(missing_models), tools, managed

    def status(self) -> dict:
        if not self.managed:
            return {}
        return {
            "runtime": {"state": self.state},
            "models": [
                {"id": model, "state": "missing" if model in self.missing_models else "ready"}
                for model in SPEC.environment.models
            ],
        }

    def tool_path(self, name: str) -> Path | None:
        return Path(f"{name}.exe") if self.tools else None


class ReadinessTests(unittest.TestCase):
    """The sidecar's `raw-srt` tier, from what the package declares, with its codes and words unchanged (WP5)."""

    def readiness(self, runtime: FakeRuntime | None, *, platform: str = "win32", missing_modules=frozenset(),
                  which: bool = False) -> list[dict]:
        def find_spec(name, *_args, **_kwargs):
            return None if name in missing_modules else object()

        with (
            mock.patch.object(engine_host.sys, "platform", platform),
            mock.patch("shutil.which", return_value="x" if which else None),
            mock.patch("importlib.util.find_spec", side_effect=find_spec),
        ):
            readiness = engine_host.runtime_engine_readiness(PACKAGE, runtime)
        return [issue.to_dict() for issue in readiness.issues]

    def test_ready_when_the_managed_runtime_and_models_are_there(self) -> None:
        self.assertEqual(self.readiness(FakeRuntime(), missing_modules={"torch"}), [])

    def test_missing_models_are_named(self) -> None:
        issues = self.readiness(FakeRuntime(missing_models={"whisper", "qwen-referee"}))
        self.assertEqual(issues, [{"code": "missing_model", "message": "还没装好 Whisper 模型层，请到「设置 → 运行环境」下载（缺少 whisper、qwen-referee）"}])

    def test_an_outdated_runtime_asks_for_an_update_instead_of_listing_modules(self) -> None:
        issues = self.readiness(FakeRuntime(state="outdated"), missing_modules={"torch"})
        self.assertEqual([issue["code"] for issue in issues], ["runtime_outdated"])
        self.assertIn("需要更新", issues[0]["message"])

    def test_a_missing_runtime_lists_the_modules_the_launcher_lacks(self) -> None:
        issues = self.readiness(FakeRuntime(state="missing"), missing_modules={"torch", "audio_separator"})
        self.assertEqual(issues, [{"code": "missing_runtime", "message": "还没装好 Python 环境层，请到「设置 → 运行环境」安装（缺少 torch、audio_separator）"}])

    def test_media_tools_from_the_tool_layer_only(self) -> None:
        # WP-H (owner H7): the package's process finds its tools in the tool
        # layer only, so a copy on the user's PATH no longer makes it ready.
        # WP-UI: the words point at the settings page, where the tool layer is installed.
        missing = [{"code": "missing_ffmpeg", "message": "缺少项目必备依赖 FFmpeg 或 FFprobe：请到「设置 → 运行环境」安装工具层"}]
        self.assertEqual(self.readiness(FakeRuntime(tools=False), which=True), missing)
        self.assertEqual(self.readiness(FakeRuntime(tools=False)), missing)
        self.assertEqual(self.readiness(FakeRuntime(), which=False), [])

    def test_a_platform_without_a_tool_layer_says_so(self) -> None:
        from nonoka_x.engine_host import missing_ffmpeg_message

        self.assertEqual(missing_ffmpeg_message({"media_supported": False, "platform": "macos-arm64"}),
                         "缺少项目必备依赖 FFmpeg 或 FFprobe：macos-arm64 上还没有工具层，暂时无法在本机处理媒体")
        self.assertIn("设置 → 运行环境", missing_ffmpeg_message({"media_supported": True}))
        self.assertIn("设置 → 运行环境", missing_ffmpeg_message(None))

    def test_only_windows_runs_the_local_gpu_stack(self) -> None:
        issues = self.readiness(FakeRuntime(), platform="darwin")
        self.assertEqual(issues, [{"code": "unsupported_platform", "message": "本地 GPU 流水线当前仅支持 Windows x64/NVIDIA"}])

    def test_nothing_managed_asks_no_model(self) -> None:
        self.assertEqual(self.readiness(FakeRuntime(managed=False)), [])

    def test_no_runtime_is_not_ready(self) -> None:
        self.assertEqual(
            self.readiness(None),
            [{"code": "runtime_unavailable", "message": "无法查询本机运行环境，Whisper 工程 不可用"}],
        )


def _job(task_dir: Path, target: str = "raw-srt", **options: Any) -> dict[str, Any]:
    return {
        "source": str(task_dir.parent / "media" / "节目.m4a"),
        "language": "ja",
        "task_dir": str(task_dir),
        "cache_dir": str(task_dir / "cache"),
        "target": target,
        "options": options,
    }


class RunPlanTests(unittest.TestCase):
    def test_devices(self) -> None:
        self.assertEqual(engine_device("cuda:1"), ("cuda", "1"))
        self.assertEqual(engine_device("cuda:x"), ("cuda", None))
        self.assertEqual(engine_device("cuda"), ("cuda", None))
        self.assertEqual(engine_device("CPU"), ("cpu", None))
        self.assertEqual(engine_device(None), ("cuda", None))

    def test_diarization_matches_the_worker(self) -> None:
        from nonoka_x import worker

        for block in (None, {"level": "off", "max_speakers": 3}, {"level": "acoustics", "max_speakers": None},
                      {"level": "judge-audio", "max_speakers": 2}):
            self.assertEqual(engine_module.diarize_keywords(block),
                             worker.diarization_kwargs({"diarization": block}), block)

    def test_targets_stop_at_the_stable(self) -> None:
        for target, stage in (("vocal", "vocal"), ("aligned", "aligned"), ("stable", "stable"),
                              ("raw-srt", "stable"), ("translated-srt", "stable"), ("final-srt", "stable")):
            self.assertEqual(engine_stage(target), stage)
        with self.assertRaises(ValueError):
            engine_stage("subtitles")

    def test_defaults(self) -> None:
        task_dir = Path("/data/tasks/t1")
        plan = run_plan(_job(task_dir))
        self.assertEqual(dict(plan.keywords), {
            "output_path": task_dir / NATIVE / "节目.srt",
            "stage": "stable",
            "language": "ja",
            "device": "cuda",
            "gpu_tier": "auto",
            "separate": True,
            "extra_info": "",
            "knowledge": "update",
            "task_id": "t1",
            "task_artifact_dir": task_dir / NATIVE / "llm-artifacts",
            "resume": True,
            "diarize": "off",
        })
        self.assertIsNone(plan.cuda_visible_devices)

    def test_the_core_names_the_directories(self) -> None:
        plan = run_plan(_job(Path("/data/tasks/t1"), native_dir="/n/t", record_dir="/n/c/llm-artifacts"))
        self.assertEqual(plan.keywords["output_path"], Path("/n/t/节目.srt"))
        self.assertEqual(plan.keywords["task_artifact_dir"], Path("/n/c/llm-artifacts"))

    def test_options(self) -> None:
        plan = run_plan(_job(
            Path("/data/tasks/t1"), "aligned", title="标题", device="cuda:1", gpu_tier="standard", separate=False,
            diarization={"level": "acoustics", "max_speakers": 3}, extra_info="背景", knowledge="none", task_id="x",
        ))
        self.assertEqual(plan.keywords["output_path"].name, "标题.srt")
        self.assertEqual(plan.stage, "aligned")
        self.assertEqual(plan.cuda_visible_devices, "1")
        self.assertEqual(
            {key: plan.keywords[key] for key in ("device", "gpu_tier", "separate", "extra_info", "knowledge",
                                                 "task_id", "diarize", "diarize_max_speakers")},
            {"device": "cuda", "gpu_tier": "standard", "separate": False, "extra_info": "背景",
             "knowledge": "none", "task_id": "x", "diarize": "acoustics", "diarize_max_speakers": 3},
        )

    def test_the_keywords_are_run_pipelines(self) -> None:
        from finesub.stages import _PIPELINE_DEFAULTS

        self.assertLessEqual(set(run_plan(_job(Path("/t"), diarization={"level": "acoustics", "max_speakers": 2}))
                                 .keywords), set(_PIPELINE_DEFAULTS))
        self.assertLessEqual(CORRECTION_ONLY, set(_PIPELINE_DEFAULTS))

    def test_evidence_path_matches_the_engine(self) -> None:
        from finesub.speech.diarization.evidence import evidence_path

        timeline = Path("/runs/节目-diar.json")
        self.assertEqual(engine_module.evidence_path(timeline), evidence_path(timeline))


def _stable(segments: list[Any], metadata: Any = None) -> dict[str, Any]:
    document: dict[str, Any] = {"segments": segments}
    if metadata is not None:
        document["metadata"] = metadata
    return document


class ProjectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = Path(tempfile.mkdtemp(prefix="nonoka-projection-"))
        self.addCleanup(shutil.rmtree, self.directory, True)

    def write(self, name: str, value: Any) -> Path:
        path = self.directory / name
        path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        return path

    def test_lines_follow_the_segments(self) -> None:
        stable = self.write("a-stable.json", _stable(
            [
                {"start": 0.5, "end": 1.5, "text": "いや", "lang": "ja", "confidence": 0.9,
                 "words": [{"word": "いや", "start": 0.5, "end": 1.0, "confidence": 0.6, "space_before": False}]},
                {"start": 1.0, "end": 2.0, "text": "", "tags": []},
            ],
            {"asr_align": {"model": "large-v3-turbo", "language": "ja"}},
        ))
        vad = self.write("a-vad.json", {"audio_duration": 184.1575})
        before = stable.read_bytes()
        document = project_transcript(stable, stage="stable", language="ja", vad_json=vad)
        self.assertEqual(stable.read_bytes(), before)
        expected = {
            "schema": 1,
            "engine": "finesub",
            "model": "large-v3-turbo",
            "language": "ja",
            "duration": 184.1575,
            "lines": [
                {"id": "1", "start": 0.5, "end": 1.5, "text": "いや",
                 "words": [{"text": "いや", "start": 0.5, "end": 1.0}]},
                {"id": "2", "start": 1.0, "end": 2.0, "text": ""},
            ],
            "metadata": {"stage": "stable", "projected_from": "finesub.stable_json",
                         "sha256": hashlib.sha256(before).hexdigest()},
        }
        self.assertEqual(document, expected)
        # What the core reads it back as is the same document.
        self.assertEqual(TranscriptDocument.from_dict(document).to_dict(), expected)

    def test_it_is_written_the_way_the_core_writes_one(self) -> None:
        from nonoka_x.transcription import write_transcript

        document = project_transcript(STABLE_FIXTURE, stage="stable", language="ja")
        ours = engine_module.write_transcript(document, self.directory / "ours.json")
        core = write_transcript(TranscriptDocument.from_dict(document), self.directory / "core.json")
        self.assertEqual(ours.read_bytes(), core.read_bytes())

    def test_the_fixture_projects(self) -> None:
        document = project_transcript(STABLE_FIXTURE, stage="stable", language="ja")
        self.assertEqual([line["id"] for line in document["lines"]], ["1", "2", "3"])
        self.assertNotIn("model", document)
        self.assertEqual(document["duration"], max(line["end"] for line in document["lines"]))

    def test_auto_takes_the_recognizers_language_then_the_segments(self) -> None:
        segments = [{"start": 0, "end": 1, "text": "a", "lang": "zh"}, {"start": 1, "end": 2, "text": "b", "lang": "ja"},
                    {"start": 2, "end": 3, "text": "c", "lang": "ja"}]
        recorded = self.write("r.json", _stable(segments, {"asr_align": {"language": "en"}}))
        self.assertEqual(project_transcript(recorded, stage="stable", language="auto")["language"], "en")
        unrecorded = self.write("u.json", _stable(segments, {"asr_align": {"language": None}}))
        self.assertEqual(project_transcript(unrecorded, stage="stable", language="auto")["language"], "ja")
        bare = self.write("b.json", _stable([{"start": 0, "end": 1, "text": "a"}]))
        self.assertEqual(project_transcript(bare, stage="stable", language="auto")["language"], "auto")
        self.assertEqual(project_transcript(recorded, stage="stable", language="zh")["language"], "zh")

    def test_a_segment_the_format_rejects_is_an_error(self) -> None:
        for segments in ([{"start": 2.0, "end": 1.0, "text": "a"}],
                         [{"start": -0.1, "end": 1.0, "text": "a"}],
                         [{"start": 0.0, "end": 1.0}],
                         [{"start": 0.0, "end": 1.0, "text": "a", "words": [{"word": "a", "start": 0.5}]}],
                         [{"start": 0.0, "end": 1.0, "text": "a", "words": {}}]):
            with self.subTest(segments), self.assertRaises(TranscriptError):
                project_transcript(self.write("bad.json", _stable(segments)), stage="stable", language="ja")
        with self.assertRaises(TranscriptError):
            project_transcript(self.write("none.json", {"metadata": {}}), stage="stable", language="ja")


class TranscribeTests(unittest.TestCase):
    """`transcribe` around a stand-in `run_transcription` that writes what the real one would."""

    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="nonoka-engine-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        (self.root / "media").mkdir()
        (self.root / "media" / "节目.m4a").write_bytes(b"audio")
        self.task_dir = self.root / "tasks" / "t1"
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def fake_run_transcription(self, input_path: str, **keywords: Any) -> Any:
        from finesub.stages import default_pipeline_paths

        self.calls.append((input_path, keywords))
        paths = default_pipeline_paths(Path(input_path), keywords["output_path"])
        stage = keywords["stage"]
        paths.vocal_audio.parent.mkdir(parents=True, exist_ok=True)
        paths.vocal_audio.write_bytes(b"OggS")
        paths.metadata_json.write_text("{}", encoding="utf-8")
        if stage in ("aligned", "stable"):
            paths.vad_json.write_text(json.dumps({"audio_duration": 9.5}), encoding="utf-8")
            shutil.copyfile(STABLE_FIXTURE, paths.aligned_json)
        if stage == "stable":
            shutil.copyfile(STABLE_FIXTURE, paths.stable_json)
            if keywords.get("diarize") != "off":
                paths.diar_json.write_text("{}", encoding="utf-8")
                paths.diar_rows_json.write_text("{}", encoding="utf-8")
        return paths

    def transcribe(self, target: str, **options: Any) -> TranscriptionResult:
        with mock.patch("finesub.stages.run_transcription", self.fake_run_transcription), \
                mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("CUDA_VISIBLE_DEVICES", None)
            self.reporter = RecordingReporter()
            result = engine_module.transcribe(_job(self.task_dir, target, **options), self.reporter)
            self.visible = os.environ.get("CUDA_VISIBLE_DEVICES")
        return TranscriptionResult.from_dict(json.loads(json.dumps(result)))

    def test_to_the_stable(self) -> None:
        result = self.transcribe("final-srt", diarization={"level": "acoustics"}, device="cuda:1")
        native = self.task_dir / NATIVE
        self.assertEqual(self.calls[0][1]["stage"], "stable")
        self.assertEqual(self.visible, "1")
        self.assertEqual(result.transcript_json, self.task_dir / "transcript.json")
        self.assertEqual(dict(result.metadata), {"stage": "stable", "transcript": True})
        self.assertEqual(dict(result.native), {
            "finesub.vocal_audio": native / "节目-vocal.ogg",
            "finesub.vad_json": native / "节目-vad.json",
            "finesub.aligned_json": native / "节目-aligned.json",
            "finesub.stable_json": native / "节目-stable.json",
            "finesub.diar_json": native / "节目-diar.json",
            "finesub.diar_rows_json": native / "节目-diar-rows.json",
            "finesub.metadata_json": native / "节目-metadata.json",
        })
        self.assertLessEqual({key.split(".", 1)[1] for key in result.native}, set(engine_module.NATIVE_PRODUCTS))
        self.assertEqual((native / "节目-stable.json").read_bytes(), STABLE_FIXTURE.read_bytes())
        document = read_transcript(result.transcript_json)
        self.assertEqual(document.duration, 9.5)
        self.assertEqual(document.metadata["projected_from"], "finesub.stable_json")

    def test_to_aligned_projects_the_aligned_record(self) -> None:
        result = self.transcribe("aligned")
        self.assertEqual(dict(result.metadata), {"stage": "aligned", "transcript": True})
        self.assertNotIn("finesub.stable_json", result.native)
        self.assertEqual(result.read_transcript().metadata["projected_from"], "finesub.aligned_json")

    def test_to_the_vocal_track_writes_no_transcript(self) -> None:
        result = self.transcribe("vocal")
        self.assertEqual(dict(result.metadata), {"stage": "vocal", "transcript": False})
        self.assertFalse(result.transcript_json.exists())
        self.assertEqual(set(result.native), {"finesub.vocal_audio", "finesub.metadata_json"})

    def test_finesub_reports_to_the_reporter_it_is_handed(self) -> None:
        from finesub.reporting import current_reporter

        seen = []

        def run(input_path: str, **keywords: Any) -> Any:
            seen.append(current_reporter())
            return self.fake_run_transcription(input_path, **keywords)

        reporter = RecordingReporter()
        with mock.patch("finesub.stages.run_transcription", run):
            engine_module.transcribe(_job(self.task_dir, "vocal"), reporter)
        self.assertIs(seen[0], reporter)


class SeparatorAttentionPolicyTests(unittest.TestCase):
    """cuDNN attention needs sm80: older cards never reach it, newer ones keep FineSub's own path."""

    def ops_called(self, capability: tuple[int, int], length: int) -> list[str]:
        import types

        from finesub.speech.preprocessing.separator import accel

        called: list[str] = []

        def op(name: str) -> Any:
            return lambda *_args: (called.append(name), "out")[1:]

        fake_torch = types.SimpleNamespace(
            float16="f16", bfloat16="bf16",
            cuda=types.SimpleNamespace(get_device_capability=lambda _device: capability),
            ops=types.SimpleNamespace(aten=types.SimpleNamespace(
                _scaled_dot_product_cudnn_attention=op("cudnn"),
                _scaled_dot_product_efficient_attention=op("efficient"),
            )),
        )
        q = types.SimpleNamespace(is_cuda=True, dtype="f16", device="cuda:0", shape=(1, 8, length, 64))
        attend = type("Attend", (), {"flash_attn": None})()
        model = types.SimpleNamespace(modules=lambda: [attend])
        with mock.patch.object(accel, "_axis_aware_attention", accel._axis_aware_attention),                 mock.patch.dict(sys.modules, {"torch": fake_torch}):
            engine_module.install_separator_attention_policy()
            installed = accel._axis_aware_attention
            engine_module.install_separator_attention_policy()
            self.assertIs(accel._axis_aware_attention, installed)
            accel.install_axis_attention(model)
            self.assertEqual(attend.flash_attn(q, q, q), "out")
        return called

    def test_turing_never_reaches_cudnn(self) -> None:
        self.assertEqual(self.ops_called((7, 5), 1101), ["efficient"])
        self.assertEqual(self.ops_called((7, 5), 60), ["efficient"])

    def test_ampere_and_newer_are_unchanged(self) -> None:
        self.assertEqual(self.ops_called((8, 0), 1101), ["cudnn"])
        self.assertEqual(self.ops_called((8, 6), 60), ["efficient"])
        self.assertEqual(self.ops_called((12, 0), 1101), ["cudnn"])


class VerificationMemoryPolicyTests(unittest.TestCase):
    """Whisper-pool release and eager Qwen3-ASR VRAM guards in `finesub_transcribe.engine`."""

    def test_eager_batch_limit_scales_with_free_vram_and_caps_cpu(self) -> None:
        self.assertEqual(engine_module._eager_batch_limit(16, device="cuda:0", free_gib=None), 16)
        self.assertEqual(engine_module._eager_batch_limit(16, device="cuda:0", free_gib=3.0), 16)
        self.assertEqual(engine_module._eager_batch_limit(16, device="cuda:0", free_gib=2.0), 8)
        self.assertEqual(engine_module._eager_batch_limit(16, device="cuda:0", free_gib=1.1), 4)
        self.assertEqual(engine_module._eager_batch_limit(16, device="cuda:0", free_gib=0.6), 2)
        self.assertEqual(engine_module._eager_batch_limit(16, device="cuda:0", free_gib=0.2), 1)
        self.assertEqual(engine_module._eager_batch_limit(16, device="cpu", free_gib=None), 4)

    def test_whisper_pool_close_unloads_and_detaches_underlying_model_even_if_referenced(self) -> None:
        import threading
        import types

        unloaded: list[bool] = []

        class FakeCt2:
            def unload_model(self, *, to_cpu: bool = False) -> None:
                unloaded.append(to_cpu)

        class FakeWrapper:
            def __init__(self) -> None:
                self.model = FakeCt2()
                self._encoder_cache = {"k": "v"}

        class FakePool:
            def __init__(self, item: FakeWrapper) -> None:
                self._condition = threading.Condition()
                self._idle = [item]
                self._loaded = 1

            def close(self) -> None:
                with self._condition:
                    models, self._idle, self._loaded = self._idle, [], 0
                models.clear()

        fake_mod = types.SimpleNamespace(FwRefineModelPool=FakePool)
        with mock.patch.dict(sys.modules, {"finesub.speech.recognition.fw_refine_backend": fake_mod}):
            engine_module._install_whisper_pool_release()
            leaked_local = FakeWrapper()
            pool = FakePool(leaked_local)
            pool.close()

        self.assertEqual(unloaded, [False])
        self.assertIsNone(leaked_local.model)
        self.assertEqual(leaked_local._encoder_cache, {})
        self.assertEqual(pool._idle, [])
        self.assertEqual(pool._loaded, 0)

    def test_generate_batch_with_oom_split_halves_on_cuda_oom(self) -> None:
        seen_chunks: list[list[int]] = []

        class FakeReferee:
            _processor = object()

            def _transcription_inputs(self, batch_clips: list[Any], _proc: Any) -> list[Any]:
                return list(batch_clips)

            def _generate(self, inputs: list[int], _budget: int, *, compiled: bool) -> list[tuple[str, str]]:
                self.assert_not_compiled = compiled
                seen_chunks.append(list(inputs))
                if len(inputs) > 2:
                    raise RuntimeError("CUDA out of memory.")
                return [(f"t{x}", "Japanese") for x in inputs]

        ref = FakeReferee()
        clips = [10, 20, 30, 40]
        with mock.patch.object(engine_module, "_release_cuda_cache") as release_cache:
            out = engine_module._generate_batch_with_oom_split(ref, clips, [0, 1, 2, 3], 256)

        self.assertEqual(out, [("t10", "Japanese"), ("t20", "Japanese"), ("t30", "Japanese"), ("t40", "Japanese")])
        self.assertEqual(seen_chunks, [[10, 20, 30, 40], [10, 20], [30, 40]])
        self.assertFalse(ref.assert_not_compiled)
        release_cache.assert_called_once()

    def test_qwen_referee_policy_falls_back_on_low_vram_and_batches_lazily(self) -> None:
        import contextlib
        import threading
        import types

        warnings: list[tuple[str, str]] = []
        load_devices: list[str] = []
        batch_sizes: list[int] = []
        ticks: list[tuple[int, int]] = []

        class FakeModel:
            def __init__(self, device: str) -> None:
                self.device = device
                self.model = None

        class FakeQwenReferee:
            def __init__(self, device: str = "cuda") -> None:
                self._device = device
                self._model = None
                self._processor = object()
                self._accel = "auto"
                self._accel_failed = False
                self._lock = threading.RLock()

            def _ensure_model(self) -> Any:
                if self._model is None:
                    self._model = self._load_model()
                return self._model

            def _load_model(self) -> Any:
                load_devices.append(self._device)
                return FakeModel(self._device)

            def _transcription_inputs(self, batch_clips: list[Any], _proc: Any) -> list[Any]:
                return list(batch_clips)

            def _generate(self, inputs: list[Any], _budget: int, *, compiled: bool) -> list[tuple[str, str]]:
                batch_sizes.append(len(inputs))
                return [(f"len={len(c)}", "Japanese") for c in inputs]

            def transcribe_batch(self, clips: Any, *, max_new_tokens: int | None = None, on_batch: Any = None) -> Any:
                raise AssertionError("eager path should not delegate to original transcribe_batch")

        def fake_plan_batches(lengths: list[int], *, max_clips: int = 16) -> list[list[int]]:
            return [list(range(i, min(i + max_clips, len(lengths)))) for i in range(0, len(lengths), max_clips)]

        fake_qwen_mod = types.SimpleNamespace(
            QwenReferee=FakeQwenReferee,
            ACCEL_ENV="FINESUB_REFEREE_ACCEL",
            MAX_NEW_TOKENS=256,
            BATCH_CLIPS=16,
            plan_batches=fake_plan_batches,
            phase_timing=types.SimpleNamespace(phase=lambda _name: contextlib.nullcontext()),
        )
        fake_reporter = types.SimpleNamespace(
            warning=lambda code, msg, **_kw: warnings.append((code, msg)),
        )
        fake_reporting = types.SimpleNamespace(current_reporter=lambda: fake_reporter)

        with (
            mock.patch.dict(
                sys.modules,
                {
                    "finesub.speech.verification.qwen_referee": fake_qwen_mod,
                    "finesub.reporting": fake_reporting,
                },
            ),
            mock.patch.dict(os.environ, {"FINESUB_REFEREE_ACCEL": "0"}, clear=False),
            mock.patch.object(engine_module, "_release_cuda_cache"),
            contextlib.ExitStack() as stack,
        ):
            # `from finesub.speech.verification import qwen_referee` reads the package's attribute first: once an
            # earlier test imported the real module (since FineSub 0.7.1 its siblings do), that one would win.
            package = sys.modules.get("finesub.speech.verification")
            if package is not None:
                stack.enter_context(mock.patch.object(package, "qwen_referee", fake_qwen_mod, create=True))
            engine_module._install_qwen_referee_memory_policy()

            # 1) Low free VRAM before load triggers CPU fallback while keeping requested _device == "cuda".
            ref_low = FakeQwenReferee(device="cuda")
            with mock.patch.object(engine_module, "_cuda_free_gib", return_value=0.8):
                loaded = ref_low._load_model()
            self.assertEqual(loaded.device, "cpu")
            self.assertEqual(ref_low._device, "cuda")
            self.assertEqual(load_devices, ["cpu"])
            self.assertEqual([code for code, _ in warnings], ["cpu-fallback"])

            # 2) Eager transcribe_batch caps batch size to 4 when post-load free VRAM is 1.1 GiB.
            ref_cuda = FakeQwenReferee(device="cuda")
            clips = [[0] * (i + 1) for i in range(10)]
            with mock.patch.object(engine_module, "_cuda_free_gib", side_effect=[3.0, 1.1]):
                out = ref_cuda.transcribe_batch(clips, on_batch=lambda d, tot: ticks.append((d, tot)))
            self.assertEqual(batch_sizes, [4, 4, 2])
            self.assertEqual(ticks, [(4, 10), (8, 10), (10, 10)])
            self.assertEqual(len(out), 10)
            self.assertEqual(out[0], ("len=1", "Japanese"))
            self.assertEqual(out[-1], ("len=10", "Japanese"))


if __name__ == "__main__":
    unittest.main()
