"""An engine run in a process of the Python environment layer (`engines/child.py`): what the process is told, what
comes back, and how it ends."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from nonoka_x import config
from nonoka_x.transcription import TranscriptionJob, read_transcript
from nonoka_x.transcription.engines import EngineCrashed, JointAsrError, child, cloud, mai2
from tests.joint_support import Report
from tests.test_engine_mai2 import SOURCE, job_for, load

ROOT = Path(__file__).resolve().parents[1]


class Store:
    def __init__(self, root: Path, pools: dict[str, list[tuple[str, str]]] | None = None) -> None:
        self.root, self.pools = root, pools or {}

    def key_pool(self, name):
        return tuple(config.KeyEntry(label, value) for label, value in self.pools.get(name, ()))

    def state_file(self, name):
        return self.root / "state" / f"{name}.json"


class Runtime:
    """An installed layer whose Python is this one."""

    def __init__(self, root: Path) -> None:
        self.layers = SimpleNamespace(paths=SimpleNamespace(cache=root / "层缓存"))

    def component_ready(self, component):
        return True

    def tool_path(self, name):
        return Path(sys.executable) if name in ("ffmpeg", "ffprobe") else None

    def model_dir(self, model):
        return None

    def worker_python(self):
        return Path(sys.executable)

    def worker_environment(self):
        return {**os.environ, "PYTHONIOENCODING": "utf-8"}


class Steps(Report):
    """Keeps the progress, and cancels after a while: a child that blocks fails the test instead of hanging it."""

    def __init__(self, seconds: float = 30.0) -> None:
        super().__init__()
        self.steps: list[tuple] = []
        self.until = time.monotonic() + seconds

    def stage(self, stage, message=""):
        self.steps.append((stage, message))

    def progress(self, stage, *, completed, total=None, unit="", message=""):
        self.steps.append((stage, completed, total, unit, message))

    def cancelled(self):
        return time.monotonic() > self.until


def job(tmp_path: Path) -> TranscriptionJob:
    return TranscriptionJob(source=tmp_path / "a.wav", target="raw-srt", task_dir=tmp_path,
                            cache_dir=tmp_path / "cache", language="ja", options={})


def run_code(monkeypatch, tmp_path: Path, code: str, report: Any) -> Any:
    """`run_in_layer` with `code` for the child."""
    real = subprocess.Popen
    monkeypatch.setattr(child.subprocess, "Popen",
                        lambda command, **kwargs: real([sys.executable, "-c", code], **kwargs))
    return child.run_in_layer(Path(sys.executable), "moss-local", job(tmp_path), report, label="MOSS 0.9B",
                              key_names=(), store=None, runtime=Runtime(tmp_path))


def test_the_keys_go_on_stdin_and_nowhere_else(monkeypatch, tmp_path: Path) -> None:
    code = ("import json, os, sys\n"
            "told = json.loads(sys.stdin.readline())\n"
            "assert told['keys'] == {'ELEVENLABS': [{'label': 'one', 'value': 'secret-value'}]}, told['keys']\n"
            "assert 'secret-value' not in ' '.join(sys.argv) + json.dumps(dict(os.environ))\n"
            "assert set(told['state']) == {'cloud-asr-quota', 'cloud-asr-scribe'}\n"
            "print(json.dumps({'type': 'result', 'payload': {'transcript_json': 'transcript.json'}}))\n")
    started = []
    real = subprocess.Popen

    def popen(command, **kwargs):
        started.append((command, kwargs["env"]))
        return real([sys.executable, "-c", code], **kwargs)

    monkeypatch.setattr(child.subprocess, "Popen", popen)
    store = Store(tmp_path, {"ELEVENLABS": [("one", "secret-value")], "MOSS_PRO": [("", "not this run's")]})
    child.run_in_layer(Path(sys.executable), "scribe", job(tmp_path), Steps(), label="Scribe",
                       key_names=("ELEVENLABS",), store=store, runtime=Runtime(tmp_path))
    (command, env), = started
    assert command[1:] == ["-s", "-B", "-m", "nonoka_x.transcription.engines.child"]
    assert "secret-value" not in json.dumps([command, env])
    assert env["HF_HUB_OFFLINE"] == "1" and env["TRITON_CACHE_DIR"].endswith(os.path.join("moss-local", "triton"))


def test_a_child_that_writes_much_to_stderr_does_not_block(monkeypatch, tmp_path: Path) -> None:
    code = (
        "import json, sys\n"
        "sys.stdin.readline()\n"
        "sys.stderr.write('warning line\\n' * 20000); sys.stderr.flush()\n"
        "print(json.dumps({'type': 'reporter', 'method': 'progress', 'args': ['asr'],"
        " 'kwargs': {'completed': 3, 'total': 9, 'unit': 'm', 'message': 'x'}}))\n"
        "print(json.dumps({'type': 'result', 'payload': {'transcript_json': 'transcript.json'}}))\n"
    )
    report = Steps()
    result = run_code(monkeypatch, tmp_path, code, report)
    assert result.transcript_json == Path("transcript.json")
    assert report.steps == [("asr", 3, 9, "m", "x")]


def test_a_crashed_child_is_reported_with_its_last_stderr_line(monkeypatch, tmp_path: Path) -> None:
    code = "import sys; sys.stdin.readline(); sys.stderr.write('first\\nCUDA broke\\n'); sys.exit(3)"
    with pytest.raises(EngineCrashed, match="CUDA broke"):
        run_code(monkeypatch, tmp_path, code, Steps())


@pytest.mark.parametrize("kind, raised", [("EngineCancelled", cloud.EngineCancelled), ("ValueError", JointAsrError)])
def test_the_child_s_error_is_raised_again(monkeypatch, tmp_path: Path, kind, raised) -> None:
    line = json.dumps({"type": "error", "kind": kind, "message": "为什么停下"})
    code = f"import sys; sys.stdin.readline(); print({line!r}); sys.exit(1)"
    with pytest.raises(raised, match="为什么停下"):
        run_code(monkeypatch, tmp_path, code, Steps())


def test_a_cancelled_task_ends_the_process(monkeypatch, tmp_path: Path) -> None:
    started = []
    real = subprocess.Popen

    def popen(command, **kwargs):
        started.append(real([sys.executable, "-c", "import time; time.sleep(60)"], **kwargs))
        return started[-1]

    monkeypatch.setattr(child.subprocess, "Popen", popen)
    before = time.monotonic()
    with pytest.raises(cloud.EngineCancelled):
        child.run_in_layer(Path(sys.executable), "moss-local", job(tmp_path), Steps(seconds=0.5), label="MOSS 0.9B",
                           key_names=(), store=None, runtime=Runtime(tmp_path))
    assert started[0].returncode is not None and time.monotonic() - before < 10


def test_a_cloud_engine_runs_in_the_layer_when_it_is_installed(monkeypatch, tmp_path: Path) -> None:
    """End to end: the launcher side has no numpy, so the run goes to a real process of "the layer", which replays the
    recorded answers and reports back. ffprobe is a stand-in that prints the case's duration."""
    case, _ = load("mai2-openrouter-windows")
    probe = tmp_path / "ffprobe"
    probe.write_text(f"#!{sys.executable}\nprint({case['duration']!r})\n", encoding="utf-8")
    probe.chmod(0o755)
    if os.name == "nt":
        pytest.skip("the stand-in ffprobe is a script")
    runtime = Runtime(tmp_path)
    runtime.tool_path = lambda name: probe if name in ("ffmpeg", "ffprobe") else None
    monkeypatch.setattr(cloud, "missing_modules", lambda *names: list(names))
    report = Steps(seconds=60.0)
    engine = mai2.Mai2Engine(Store(tmp_path, {"OPENROUTER_STT_KEY": [("", "or")]}), runtime)
    result = engine.transcribe(job_for(tmp_path, "mai2-openrouter-windows", options={"repair": "off",
                                                                                     "song_rescue": "off"}), report)
    document = read_transcript(result.transcript_json)
    assert document.lines and document.metadata["via"] == "openrouter"
    assert "silero" not in document.metadata["missing"]  # it ran where numpy is
    assert ("asr", "正在使用 MAI-Transcribe-2.5 识别") in report.steps
    assert report.warnings == [] and any("转写完成" in line for line in report.logs)


def test_a_failure_in_the_layer_comes_back_as_its_message(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(cloud, "missing_modules", lambda *names: list(names))
    runtime = Runtime(tmp_path)
    runtime.tool_path = lambda name: None  # no ffprobe: the run cannot read the source
    engine = mai2.Mai2Engine(Store(tmp_path, {"OPENROUTER_STT_KEY": [("", "or")]}), runtime)
    with pytest.raises(JointAsrError, match="ff"):
        engine.transcribe(job_for(tmp_path, "mai2-openrouter-windows"), Steps(seconds=60.0))
    assert SOURCE.is_file()
