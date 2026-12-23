"""What the `test_joint_*` files share. They are FineSub 0.9.0's `test/test_speech_joint*.py`, on Nonoka's port of
`speech/joint/`; the cases about FineSub's own pipeline, command line and artifacts were left behind.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from nonoka_x.transcription.reporting import Channel, reporting_to


class NullReporter(Channel):
    pass


class WarningRecorder(NullReporter):
    """Keeps `(code, message)` of every warning, in order; every other report is dropped."""

    def __init__(self, entries: list[tuple[str, str]] | None = None) -> None:
        super().__init__()
        self.entries = [] if entries is None else entries

    def warning(self, code: str, message: str, *, impact: str = "", action: str = "") -> None:
        self.entries.append((code, message))

    def codes(self) -> list[str]:
        return [code for code, _ in self.entries]


class WarningCodeRecorder(NullReporter):
    """Keeps only the code of every warning, in order; every other report is dropped."""

    def __init__(self, codes: list[str] | None = None) -> None:
        super().__init__()
        self.codes = [] if codes is None else codes

    def warning(self, code: str, message: str, *, impact: str = "", action: str = "") -> None:
        self.codes.append(code)


class Report:
    """A task's reporter (`nonoka_x.transcription.Reporter`) that keeps what it is told."""

    def __init__(self) -> None:
        self.warnings: list[tuple[str, str]] = []
        self.logs: list[str] = []
        self.stop = False

    def stage(self, stage: str, message: str = "") -> None: ...

    def progress(self, stage: str, **_: Any) -> None: ...

    def log(self, message: str, fields: Any = None) -> None:
        self.logs.append(message)

    def warning(self, code: str, message: str) -> None:
        self.warnings.append((code, message))

    def cancelled(self) -> bool:
        return self.stop


def run_joint(source: str | Path, backend: str, root: Path, *, language: str | None, report: Report | None = None,
              target: str = "raw-srt", **options: Any) -> dict[str, Any]:
    """`joint.run` for a task in `root`, in this process; its `transcript.json`."""
    from nonoka_x.transcription import TranscriptionJob, joint

    task = root / "task"
    task.mkdir(parents=True, exist_ok=True)
    report = report or Report()
    job = TranscriptionJob(source=Path(source), language=language or "auto", task_dir=task, cache_dir=root / "cloud",
                           target=target, options=options)
    with reporting_to(report):
        result = joint.run(job, report, backend=backend, label=backend)
    return json.loads(Path(result.transcript_json).read_text(encoding="utf-8"))


def everything_installed(monkeypatch: Any, *missing: str) -> None:
    """Every repair can run but `missing`: this machine's models and modules do not decide a test."""
    from nonoka_x.transcription import enhance

    monkeypatch.setattr(enhance, "unavailable", lambda feature: "not here" if feature in missing else None)


def launcher_only(monkeypatch: Any) -> None:
    """As in the launcher: no numpy, torch or model, so nothing reads the source and no layer runs the job."""
    from nonoka_x.transcription import enhance

    everything_installed(monkeypatch, *enhance.LABELS)


def warnings_of(monkeypatch: Any, module: Any) -> list[tuple[str, str]]:
    """What `module` warns of, while this test runs."""
    kept = WarningRecorder()
    monkeypatch.setattr(module, "current_reporter", lambda: kept)
    return kept.entries
