"""The voices a transcription compared reach the speaker judge: written beside `transcript.json` where the source is
decoded (`nonoka_x.transcription.joint.attach_voices`), read back by the correction package's adapter, which has no
numpy, and shown by FineSub's judge in its own shape (`speech/joint/voices.ensure`)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")

from finesub.speech.joint import voices as judge_voices  # noqa: E402
from finesub.subtitles.stable_rows import read_rows  # noqa: E402
from finesub_correct import engine  # noqa: E402
from nonoka_x.transcription import TranscriptionJob, joint, voices  # noqa: E402
from nonoka_x.transcription import lines as L  # noqa: E402
from nonoka_x.transcription.reporting import reporting_to  # noqa: E402
from tests.joint_support import Report  # noqa: E402

RATE = 16000
#: Two lines at one start: the stable puts them by speaker, `transcript.json` in the order they were built.
LINES = [
    {"start": 0.0, "end": 4.0, "text": "そうなんだ", "line_speaker": "w0:B",
     "words": [{"word": "そうなんだ", "start": 0.0, "end": 4.0}]},
    {"start": 0.0, "end": 1.0, "text": "うん", "line_speaker": "w0:A",
     "words": [{"word": "うん", "start": 0.0, "end": 1.0}]},
    {"start": 5.0, "end": 9.0, "text": "それでね", "line_speaker": "w1:A", L.SPEAKER_MARGIN: 0.4,
     L.SPEAKER_VOICE: {"tier": "low", "alternative": "w0:B"},
     "words": [{"word": "それで", "start": 5.0, "end": 8.0}, {"word": "ね", "start": 8.0, "end": 9.0}],
     L.CUE_PIECES: [{"word": 0, "start": 5.0, "end": 8.0, "speaker": "w1:A"},
                    {"word": 1, "start": 8.0, "end": 9.0, "speaker": "w1:A"}]},
    {"start": 10.0, "end": 14.0, "text": "はい", "line_speaker": "w0:A",
     "words": [{"word": "はい", "start": 10.0, "end": 14.0}]},
]


class Prints:
    """A voiceprint model that hears the sample's level: `w0:B` low, the two `A` labels the same."""

    def embed(self):
        def vector(samples, mask=None):
            loud = float(np.abs(np.asarray(samples, dtype=np.float32)).max()) > 0.5
            return np.array([1.0, 0.1]) if loud else np.array([0.1, 1.0])

        return vector


class Speech:
    available = True

    def pcm(self):
        pcm = np.full(RATE * 15, 30000, np.int16)
        pcm[: RATE * 4] = 3000
        return pcm


def handed_over(tmp_path: Path, target: str = "final-srt"):
    """The transcript of `LINES` with its attachment, and the stable the adapter makes of it."""
    job = TranscriptionJob(source=tmp_path / "a.wav", target=target, task_dir=tmp_path, cache_dir=tmp_path,
                           language="ja", options={})
    with reporting_to(Report()):
        name = joint.attach_voices(job, LINES, joint.Ears(Speech(), Prints()))
    document = joint.document(engine="qwen-asr", model="m", language="ja", duration=15.0, lines=LINES,
                              metadata={"backend": "qwen-asr", **({"voices": name} if name else {})})
    path = tmp_path / "transcript.json"
    joint.write_transcript(document, path)
    read = engine.read_transcript(path)
    stable = tmp_path / "native" / "talk-stable.json"
    engine.write_stable(engine.stable_from_transcript(read), stable)
    engine.attach_voices(read, stable)
    return path, stable


def test_the_judge_reads_the_comparison_in_its_own_order_and_tiers(tmp_path: Path) -> None:
    _, stable = handed_over(tmp_path)
    rows = read_rows(stable)
    assert [row["line_speaker"] for row in rows] == ["w0:A", "w0:B", "w1:A", "w0:A"]
    found = judge_voices.ensure(stable, None, warn=pytest.fail)
    assert "unavailable" not in found
    assert found["tiers"] == {"high": 0.90, "mid": 0.75}  # Qwen's
    pair = judge_voices.pairs(found)
    assert judge_voices.tier(pair("w0:A", "w1:A"), found["tiers"]) == "high"
    assert judge_voices.tier(pair("w0:B", "w1:A"), found["tiers"]) is None
    # each row's print follows its row: the long line of B, second here and first in the transcript
    assert [None if row is None else row["seconds"] > 0 for row in found["rows"]][1:] == [True, True, True]
    assert judge_voices.cosine(judge_voices.piece(found, [2, 3]), judge_voices.label_print(found, "w1:A")) > 0.99
    assert judge_voices.read(stable, rows) == json.loads(judge_voices.voices_path(stable).read_text(encoding="utf-8"))


def test_the_marks_reach_the_judge_s_rows(tmp_path: Path) -> None:
    from finesub.speech.diarization.stage import write_joint_rows

    _, stable = handed_over(tmp_path)
    write_joint_rows(stable, backend="moss-diarization-aligner", model="m")
    marked = read_rows(stable)[2]
    assert [piece["word"] for piece in marked["cue_pieces"]] == [0, 1]
    track = {row["line_speaker"]: row["speaker"]["track"] for row in read_rows(stable)}
    assert marked["speaker"]["voice"] == {"tier": "low", "alternative": track["w0:B"]}
    assert marked["speaker"][L.SPEAKER_MARGIN] == 0.4


def test_a_run_that_stops_at_the_raw_subtitles_compares_nothing_but_keeps_the_marks(tmp_path: Path) -> None:
    _, stable = handed_over(tmp_path, target="raw-srt")
    kept = json.loads((tmp_path / voices.FILENAME).read_text(encoding="utf-8"))
    assert kept["comparison"] is None and set(kept["marks"]) == {"2"}
    assert not judge_voices.attached_path(stable).exists()
    found = judge_voices.ensure(stable, None, warn=pytest.fail)
    assert found["unavailable"] and all(pair["cos"] is None for pair in found["pairs"])


def test_an_attachment_made_for_other_lines_is_not_read(tmp_path: Path) -> None:
    path, stable = handed_over(tmp_path)
    document = json.loads(path.read_text(encoding="utf-8"))
    document["lines"][0]["speaker"] = "someone else"
    path.write_text(json.dumps(document), encoding="utf-8")
    assert engine.read_transcript(path)["voices"] == {}
    (tmp_path / voices.FILENAME).write_text("{broken", encoding="utf-8")
    assert engine.read_transcript(path)["voices"] == {}
    # and the judge does not take a comparison for another assignment of labels
    segments = read_rows(stable)
    segments[0]["line_speaker"] = "someone else"
    assert judge_voices.attached(stable, segments) is None
