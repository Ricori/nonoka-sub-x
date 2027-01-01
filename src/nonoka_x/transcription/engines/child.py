"""A joint-ASR engine run in a process of the Python environment layer (`python -s -B -m ...engines.child`).

The launcher has no numpy or torch (`cloud`): `run_in_layer` starts the layer's Python on this module, hands it the
job on stdin -- the installed models' and tools' paths and the keys the run may read with it, never on the command line or
in the environment -- and passes its reports on. One JSON object a line on stdout: `reporter` (a call on the
task's reporter), then `result` or `error`. A cancelled task ends the process.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Iterable, Mapping

from ... import config
from .. import Reporter, TranscriptionJob, TranscriptionResult
from . import EngineCrashed, JointAsrError
from ..wrongscript import WrongScriptError
from .cloud import EngineCancelled

#: The managed tools a run may call.
TOOLS = ("ffmpeg", "ffprobe", "tokcount")
#: The state files the backends keep (`keys.KeyLedger`, `scribe.KeyPool`).
STATE_FILES = ("cloud-asr-quota", "cloud-asr-scribe")
#: What the child's `error` line may name, raised here as the same class.
ERRORS = {"EngineCancelled": EngineCancelled, "WrongScriptError": WrongScriptError}


# --- the launcher's side -----------------------------------------------------------------------------------


def _found(look_up: Any, names: Iterable[str]) -> dict[str, str]:
    out = {}
    for name in names:
        try:
            path = look_up(name)
        except LookupError:
            path = None
        if path is not None:
            out[name] = str(path)
    return out


def request(engine_id: str, job: TranscriptionJob, *, key_names: Iterable[str], store: Any, runtime: Any) -> dict:
    """What the child is told (module docstring)."""
    from ..enhance import MODELS
    from .moss_local import MODEL_NAME

    from .. import keys

    models = dict.fromkeys([MODEL_NAME, *(name for names in MODELS.values() for name in names)])
    if store is not None:
        keys.register_key_specs()
    return {
        "engine": engine_id,
        "job": job.to_dict(),
        "models": _found(runtime.model_dir, models),
        "tools": _found(runtime.tool_path, TOOLS),
        "keys": {name: [{"label": entry.label, "value": entry.value} for entry in store.key_pool(name)]
                 for name in key_names} if store is not None else {},
        "state": {name: str(store.state_file(name)) for name in STATE_FILES} if store is not None else {},
    }


def environment(runtime: Any) -> dict[str, str]:
    env = dict(runtime.worker_environment())
    src_root = Path(__file__).resolve().parents[3]
    env["PYTHONPATH"] = os.pathsep.join(part for part in (str(src_root), env.get("PYTHONPATH", "")) if part)
    env["HF_HUB_OFFLINE"] = "1"
    env["PYTHONUTF8"] = "1"
    cache_root = getattr(getattr(getattr(runtime, "layers", None), "paths", None), "cache", None)
    if isinstance(cache_root, Path):
        triton_cache = cache_root / "moss-local" / "triton"
        triton_cache.mkdir(parents=True, exist_ok=True)
        env.setdefault("TRITON_CACHE_DIR", str(triton_cache))
    return env


def run_in_layer(python: Path, engine_id: str, job: TranscriptionJob, report: Reporter, *, label: str,
                 key_names: Iterable[str], store: Any, runtime: Any) -> TranscriptionResult:
    from ...runtime.fsops import no_window

    payload = json.dumps(request(engine_id, job, key_names=key_names, store=store, runtime=runtime),
                         ensure_ascii=False) + "\n"
    process = subprocess.Popen(
        [str(python), "-s", "-B", "-m", __name__],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=environment(runtime),
        creationflags=no_window(),
    )
    assert process.stdin is not None and process.stdout is not None and process.stderr is not None
    try:
        process.stdin.write(payload)
        process.stdin.close()
    except OSError:  # it ended before reading: the exit below says why
        pass

    answer: dict[str, Any] = {}

    def read_stdout() -> None:
        for line in process.stdout:
            text = line.strip()
            if not text:
                continue
            try:
                message = json.loads(text)
            except ValueError:
                report.log(text)
                continue
            if not isinstance(message, Mapping):
                continue
            kind = message.get("type")
            if kind == "reporter":
                call = getattr(report, str(message.get("method") or ""), None)
                if callable(call):
                    call(*(message.get("args") or ()), **(message.get("kwargs") or {}))
            elif kind == "result" and isinstance(message.get("payload"), Mapping):
                answer["result"] = dict(message["payload"])
            elif kind == "error":
                answer["error"] = message

    # Drained while it runs: a full stderr pipe blocks the child for good. Only the end is kept, for the error.
    stderr_lines: deque[str] = deque(maxlen=50)

    def read_stderr() -> None:
        for line in process.stderr:
            if line.strip():
                stderr_lines.append(line.strip())

    readers = [threading.Thread(target=target, name=f"nonoka-joint-{name}", daemon=True)
               for name, target in (("stdout", read_stdout), ("stderr", read_stderr))]
    for reader in readers:
        reader.start()
    try:
        while process.poll() is None:
            if report.cancelled():
                raise EngineCancelled("task cancelled during transcription")
            time.sleep(0.1)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        for reader in readers:
            reader.join(timeout=5)
    error = answer.get("error")
    if error is not None:
        raise ERRORS.get(str(error.get("kind")), JointAsrError)(str(error.get("message") or f"{label} 转写进程失败"))
    if process.returncode != 0 or "result" not in answer:
        detail = stderr_lines[-1] if stderr_lines else f"exit code {process.returncode}"
        raise EngineCrashed(f"{label} 子进程异常退出：{detail}")
    return TranscriptionResult.from_dict(answer["result"])


# --- the layer's side --------------------------------------------------------------------------------------


class _Runtime:
    """The runtime facade's reads, over the paths the request carries."""

    def __init__(self, models: Mapping[str, str], tools: Mapping[str, str]) -> None:
        self._models = {str(k): Path(v) for k, v in models.items() if v}
        self._tools = {str(k): Path(v) for k, v in tools.items() if v}

    def model_dir(self, model_id: str) -> Path | None:
        path = self._models.get(model_id)
        return path if path is not None and path.is_dir() else None

    def tool_path(self, name: str) -> Path | None:
        path = self._tools.get(name)
        return path if path is not None and path.is_file() else None

    def worker_python(self) -> Path | None:
        return None


class _Store:
    """The key store's reads, over the keys the request carries."""

    def __init__(self, keys: Mapping[str, Any], state: Mapping[str, str]) -> None:
        self._keys = {str(name): tuple(config.KeyEntry(label=str(e.get("label") or ""), value=str(e.get("value") or ""))
                                       for e in entries) for name, entries in keys.items()}
        self._state = {str(name): Path(path) for name, path in state.items()}

    def key_pool(self, name: str) -> tuple[Any, ...]:
        return self._keys.get(name, ())

    def state_file(self, name: str) -> Path:
        return self._state[name]


class _WireReporter:
    def __init__(self, emit: Any) -> None:
        self._emit = emit

    def _call(self, method: str, *args: Any, **kwargs: Any) -> None:
        self._emit({"type": "reporter", "method": method, "args": list(args), "kwargs": kwargs})

    def stage(self, stage: str, message: str = "") -> None:
        self._call("stage", stage, message)

    def progress(self, stage: str, *, completed: int, total: int | None = None, unit: str = "",
                 message: str = "") -> None:
        self._call("progress", stage, completed=completed, total=total, unit=unit, message=message)

    def log(self, message: str, fields: Mapping[str, Any] | None = None) -> None:
        self._call("log", message, dict(fields or {}))

    def warning(self, code: str, message: str, *, impact: str = "", action: str = "") -> None:
        from ..reporting import compose

        self._call("warning", code, compose(message, impact=impact, action=action))

    def cancelled(self) -> bool:
        return False  # the launcher ends the process


def main() -> int:
    # Whatever a library prints goes to stderr: stdout carries the protocol alone.
    wire, sys.stdout = sys.stdout, sys.stderr
    lock = threading.Lock()  # several threads call the provider at once

    def emit(payload: Mapping[str, Any]) -> None:
        with lock:
            wire.write(json.dumps(dict(payload), ensure_ascii=False, default=str) + "\n")
            wire.flush()

    try:
        from .. import joint

        told = json.loads(sys.stdin.readline())
        job = TranscriptionJob.from_dict(told["job"])
        engine = joint.engine_class(told["engine"])(
            store=_Store(told.get("keys") or {}, told.get("state") or {}),
            runtime=_Runtime(told.get("models") or {}, told.get("tools") or {}),
        )
        emit({"type": "result", "payload": engine.transcribe(job, _WireReporter(emit)).to_dict()})
        return 0
    except Exception as exc:  # noqa: BLE001 - the launcher raises it again
        import traceback

        traceback.print_exc()
        emit({"type": "error", "kind": type(exc).__name__, "message": str(exc)})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
