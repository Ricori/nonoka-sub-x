"""What the joint-ASR engines share: readiness, and where a run happens.

MAI-Transcribe-2.5 (`mai2`), Gemini Transcribe 1 (`gemini`), MOSS Pro (`moss_pro`), ElevenLabs Scribe (`scribe`) and
Qwen-Audio 3.1 ASR (`qwen`) each wrap their backend as a `TranscriptionEngine` on top of `CloudEngine`; so do the
local MOSS engines (`moss_local`). What a run does is `..joint.run`: the backend's transcript, every provider call
cached under `job.cache_dir` (`cache.CallCache`) so a rerun spends no quota, lines, `transcript.json`. The cache is
keyed by the audio's fingerprint and **discards the answers of another recording**, so the directory must be the
task's own (one per task, never shared).

Where it happens (`CloudEngine.transcribe`): the repairs, the cuts at pauses and the times inside a segment need numpy,
torch and the models of the Python environment layer, which the launcher does not have. With that layer installed
the run goes to a process of it (`child`); without it, a cloud engine runs here, without those repairs. The launcher
needs httpx and the managed ffmpeg/ffprobe (the `media` tools) alone.

Before the first upload the run says once that the audio leaves this machine; before every request it asks the
reporter whether the task was cancelled (`..joint.Uploads`; a run in the layer's process is ended instead).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Mapping

from .. import (
    EngineEnvironment,
    EngineSpec,
    Issue,
    Readiness,
    ReadinessContext,
    Reporter,
    TranscriptionJob,
    TranscriptionResult,
    audio,
    keys,
)
from ..enhance import missing_modules
from ..reporting import reporting_to

#: The runtime facade's id of ffmpeg + ffprobe (`nonoka_x.runtime.MEDIA`).
MEDIA = "media"
#: The Python environment layer (`nonoka_x.runtime.ASR_RUNTIME`).
LAYER = "asr-runtime"
#: The optional `models-joint` layer's models (`enhance.MODELS`): sentence ends, the forced aligner, singing.
JOINT_MODELS = ("sentence-boundary", "qwen-aligner", "fireredvad-aed")
#: What a cloud engine needs, and what its repairs use when it is there.
CLOUD_ENVIRONMENT = EngineEnvironment(
    components=(MEDIA,),
    optional_components=(LAYER,),
    optional_models=("speaker-embedding", *JOINT_MODELS),
)
#: What decoding the source, Silero and the line timing take: without them here, a run goes to the layer's process.
LAYER_MODULES = ("numpy", "torch", "silero_vad")


class EngineCancelled(RuntimeError):
    """The task was cancelled while the engine ran."""


class CloudEngineError(RuntimeError):
    """An engine cannot run as asked (no key, a bad option)."""


# --- readiness ---------------------------------------------------------------------------------------------


def media_issues(runtime: Any | None) -> list[Issue]:
    """The media tools (ffmpeg, ffprobe) through the runtime facade; never `PATH`."""

    if runtime is None:
        return [Issue("runtime_unavailable", "无法查询本机运行环境（媒体工具 ffmpeg / ffprobe）")]
    try:
        ready = bool(runtime.component_ready(MEDIA))
    except LookupError:
        ready = False
    return [] if ready else [Issue("missing_component", "还没装好工具层（FFmpeg、FFprobe），请到「设置 → 运行环境」安装")]


def has_key(store: Any, name: str) -> bool:
    return bool(keys.pool(name, store=store))


# --- the engine --------------------------------------------------------------------------------------------


class CloudEngine:
    """The `TranscriptionEngine` around one backend (`spec.id` is its name); subclasses give `spec`, `label` and
    `key_issues`.

    `store` is Nonoka's key store (a `nonoka_x.config.ConfigStore`: `key_pool`, `state_file`), `runtime` the
    runtime facade (`nonoka_x.runtime.RuntimeManager`: `component_ready`, `tool_path`, `model_dir`, `worker_python`).
    """

    spec: EngineSpec
    #: The provider's name as the user sees it (the upload notice, the log).
    label: str
    #: Whether the backend decodes on this machine and needs no key of its own.
    local = False

    def __init__(self, store: Any | None = None, runtime: Any | None = None) -> None:
        self._store = store
        self._runtime = runtime

    # readiness

    def readiness(self, context: ReadinessContext) -> Readiness:
        issues = media_issues(self._runtime)
        if self._store is None:
            issues.append(Issue("config_unavailable", f"无法读取密钥，{self.spec.label} 不可用"))
        else:
            issues.extend(self.key_issues(self._store, context.options or {}))
        return Readiness(tuple(issues))

    def key_issues(self, store: Any, options: Mapping[str, Any]) -> list[Issue]:
        """What the saved keys lack for a run with these options (`job.options`)."""
        raise NotImplementedError

    # transcription

    def transcribe(self, job: TranscriptionJob, report: Reporter) -> TranscriptionResult:
        from .. import joint

        if report.cancelled():
            raise EngineCancelled("task cancelled before transcription started")
        options = joint.read_options(job.options, self.spec.id)  # a bad option fails before a process is started
        names = joint.key_names(self.spec.id, options)
        if self._store is None and names:
            raise CloudEngineError(f"{self.spec.label}: no key store")
        python = self._layer_python()
        if python is not None:
            from .child import run_in_layer

            return run_in_layer(python, self.spec.id, job, report, label=self.label, key_names=names,
                                store=self._store, runtime=self._runtime)
        keys.use_store(self._store)
        audio.use_runtime(self._runtime)
        with reporting_to(report):
            return joint.run(job, report, backend=self.spec.id, label=self.label)

    def _layer_python(self) -> Path | None:
        """The Python of the environment layer, when it is installed and this interpreter is not it."""

        if self._runtime is None or not missing_modules(*LAYER_MODULES):
            return None
        worker_python = getattr(self._runtime, "worker_python", None)
        python = worker_python() if callable(worker_python) else None
        return Path(python) if python is not None and Path(python).is_file() else None


__all__ = [
    "CLOUD_ENVIRONMENT",
    "JOINT_MODELS",
    "MEDIA",
    "CloudEngine",
    "CloudEngineError",
    "EngineCancelled",
    "has_key",
    "media_issues",
]
