"""The cloud engines replay recorded answers into the transcripts FineSub's own code makes of them.

Every case under `tests/fixtures/transcription/cases/` holds the raw provider answers in each backend's own cache
layout, recorded through FineSub's unmodified `speech/joint/` (`record_original.py`, which says how). Replaying them
offline through `nonoka_x.transcription.engines` -- the windows' cuts at pauses, the stitching, the re-asks of a gap,
Gemini's window plan and time fixes, MOSS Pro's pieces, continuations and wrong-script retry -- must give the same
turns, units and log, and the same warnings. No network, no ffmpeg, no model: the Silero gate is the case's recorded
speech spans and probabilities, and the voiceprint model is absent, as when the baseline was recorded.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")

from nonoka_x.transcription.engines import gemini, mai2, moss_pro, qwen, scribe  # noqa: E402
from nonoka_x.transcription.reporting import compose, reporting_to  # noqa: E402
from tests.joint_support import Report  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures" / "transcription"
SOURCE = FIXTURES / "source.bin"
CASES = sorted(p.name for p in (FIXTURES / "cases").iterdir() if (p / "case.json").is_file())
ENGINES = {"mai2": mai2, "gemini-transcribe": gemini, "moss-pro": moss_pro, "qwen-asr": qwen, "scribe": scribe}


class NoVoiceprints:
    error = "no voiceprint model in the baseline"

    def embed(self):
        return None


def no_calls(*args, **kwargs):
    raise AssertionError("a replay must not call the provider")


def speech_of(case: dict) -> moss_pro.SpeechSpans:
    speech = moss_pro.SpeechSpans(SOURCE, spans=[tuple(s) for s in case["speech_spans"]],
                                  pcm=np.zeros(int(case["duration"] * 16000), np.int16), song=False)
    speech._scored = np.concatenate([np.full(int(n), v, np.float32) for v, n in case["probabilities"]])
    return speech


def replay(name: str):
    case = json.loads((FIXTURES / "cases" / name / "case.json").read_text(encoding="utf-8"))
    kwargs = {key: case[key] for key in ("via", "repair") if key in case}
    return ENGINES[case["backend"]].transcribe(
        SOURCE, cache_root=FIXTURES / "cases" / name / "cache", language=case["language"], duration=case["duration"],
        offline=True, caller=no_calls, speech=speech_of(case), voiceprints=NoVoiceprints(), **kwargs)


def as_dict(t) -> dict:
    return json.loads(json.dumps({
        "provider": t.provider, "model": t.model, "duration": t.duration, "unit": t.unit,
        "turns": [{"speaker": turn.speaker, "units": [u.as_dict() for u in turn.units]} for turn in t.turns],
        "log": t.log}))


@pytest.mark.parametrize("name", CASES)
def test_replay_matches_the_baseline(name: str) -> None:
    expected = json.loads((FIXTURES / "expected" / f"{name}.json").read_text(encoding="utf-8"))
    report = Report()
    with reporting_to(report):
        transcript = replay(name)
    got = as_dict(transcript)
    want = expected["transcript"]
    assert got["log"] == want["log"], f"{name}: the backend's log differs"
    assert [t["speaker"] for t in got["turns"]] == [t["speaker"] for t in want["turns"]], f"{name}: turns differ"
    assert got == want, f"{name}: units differ from the baseline"
    assert report.warnings == [(code, compose(message, impact=impact))
                               for _, code, message, impact in expected["events"]]


def test_the_cases_cover_what_the_baseline_is_for() -> None:
    logs = {name: json.loads((FIXTURES / "expected" / f"{name}.json").read_text(encoding="utf-8"))["transcript"]["log"]
            for name in CASES}
    flat = json.dumps(logs)
    for marker in ('"windows"', '"early_stop"', '"split"', '"no_speaker_windows"', '"capped"', '"recovered"',
                   '"wrong_script"', '"keys"', '"repair": "miss"', '"timing"'):
        assert marker in flat, marker
