"""The fallback engine (`transcription/fallback.py`): the stretch cut out, the other engine's words put together into
segments, its cache and counts, and who the option is for. When it is asked at all is `wrongscript.settle`'s
(`test_joint_backends.py`)."""

from __future__ import annotations

import wave

import numpy as np
import pytest

from nonoka_x.transcription import fallback
from nonoka_x.transcription.engines import moss_pro as mosspro
from nonoka_x.transcription import joint as joint_stage
from nonoka_x.transcription.cache import CallCache, audio_fingerprint, take_tally
from nonoka_x.transcription.engines.moss_pro import SpeechSpans
from nonoka_x.transcription.units import Transcript, Unit, turns_from_units

from tests.joint_support import Report, everything_installed, run_joint

RATE = fallback.RATE
#: A pause inside a sentence (0.5 s), a sentence's end, a long pause (3 s) with no mark before it, another speaker.
EN = [("so", 1.0, 1.2, "A"), ("anyway.", 1.7, 2.0, "A"), ("we", 2.0, 2.2, "A"), ("go", 5.2, 5.6, "A"), ("yes", 5.8, 6.1, "B")]


@pytest.fixture
def ramp(monkeypatch):
    """600 s whose every sample tells its second, all of it voiced."""
    monkeypatch.setattr(mosspro, "_silero_spans", lambda pcm, probs=None: [(0.0, len(pcm) / RATE)])
    monkeypatch.setattr(mosspro.moss_timing, "frame_probabilities", lambda pcm, tail=False: np.ones(1, np.float32))
    return SpeechSpans("unread.wav", pcm=np.repeat(np.arange(600, dtype=np.int16), RATE))


def words(rows):
    return turns_from_units([Unit(a, b, t, s) for t, a, b, s in rows])


def test_the_stretch_is_a_recording_of_its_own_and_its_words_come_back_as_segments(ramp, tmp_path):
    seen = []

    def engine(clip, *, cache_root, duration, speech):
        with wave.open(str(clip)) as f:
            pcm = np.frombuffer(f.readframes(f.getnframes()), np.int16)
        seen.append(((f.getframerate(), f.getnchannels()), pcm[0], pcm[-1], duration, cache_root.name))
        assert np.array_equal(speech.pcm(), pcm)
        cache = CallCache(cache_root, "mai2", identity={"audio": audio_fingerprint(clip)})
        cache.fetch("w", lambda: {"ok": 1}, seconds=duration)
        return Transcript("mai2", "m", duration, "word", words(EN)), {}

    CallCache(tmp_path, "moss-pro", identity={}).fetch("s", lambda: {}, seconds=600)
    ask = fallback.filler(engine, speech=ramp, cache_root=tmp_path, song=False)
    got = ask(300.04, 420.0)
    # one speaker's sentences, each with the source's times
    assert [(s["text"], s["speaker"], round(s["start"], 1), round(s["end"], 1)) for s in got] == [
        ("so anyway.", "A", 301.0, 302.0), ("we", "A", 302.0, 302.2), ("go", "A", 305.2, 305.6), ("yes", "B", 305.8, 306.1)]
    assert seen == [((RATE, 1), 300, 419, 120.0, "300.0-420.0")]
    # asked again (a rerun): the same samples, so the answer is read back; both in the task's one count
    ask(300.0, 420.0)
    assert take_tally(tmp_path) == {"mai2": {"audio_sec": 120.0, "cached": 1, "sent": 1},
                                    "moss-pro": {"audio_sec": 600.0, "sent": 1}}


def test_a_failed_fallback_stops_the_task_and_its_requests_are_counted(ramp, tmp_path):
    def engine(clip, *, cache_root, **_):
        def refused():
            raise RuntimeError("no network")
        CallCache(cache_root, "scribe", identity={}).fetch("w", refused, seconds=1)

    with pytest.raises(RuntimeError, match="no network"):
        fallback.filler(engine, speech=ramp, cache_root=tmp_path, song=False)(0.0, 60.0)
    assert take_tally(tmp_path) == {"scribe": {"failed": 1}}


def test_words_past_the_stretch_are_held_to_it_and_none_is_nothing(ramp, tmp_path):
    rows = [("late", 58.0, 63.0, None)]
    ask = fallback.filler(lambda clip, **_: (Transcript("scribe", "m", 60, "word", words(rows)), {}), speech=ramp,
                          cache_root=tmp_path, song=False)
    assert ask(100.0, 160.0) == [{"start": 158.0, "end": 160.0, "text": "late", "speaker": None}]
    rows.clear()
    assert ask(100.0, 160.0) == []


def test_only_a_word_backend_can_be_the_fallback():
    assert (fallback.chosen("gemini"), fallback.chosen("mai2"), fallback.chosen(None)) == ("gemini-transcribe", "mai2", None)
    for name in ("qwen-asr", "moss-local", "nope"):
        with pytest.raises(ValueError, match="fallback engine must be one of"):
            fallback.chosen(name)


def _silence(tmp_path, monkeypatch):
    """8 s of silence, read without ffmpeg or Silero: CI's Linux job has neither."""
    from nonoka_x.transcription import audio as ffmpeg

    source = tmp_path / "talk.wav"
    with wave.open(str(source), "wb") as f:
        f.setnchannels(1), f.setsampwidth(2), f.setframerate(RATE)
        f.writeframes(np.zeros(RATE * 8, np.int16).tobytes())
    monkeypatch.setattr(ffmpeg, "probe_media_duration", lambda src: 8.0)
    monkeypatch.setattr(ffmpeg, "decode_pcm16k", lambda src, **_: bytes(RATE * 8 * 2))
    monkeypatch.setattr(mosspro.moss_timing, "frame_probabilities",
                        lambda pcm, tail=False: np.zeros(len(pcm) // mosspro.moss_timing.HOP, np.float32))
    return source


@pytest.mark.parametrize("backend, option, engine", [
    ("moss-pro", None, None), ("moss-pro", "gemini", "Gemini Transcribe 1"),
    ("qwen-asr", "mai2", "MAI-Transcribe-2.5"), ("scribe", "mai2", None),
])
def test_the_option_reaches_the_engines_that_check_the_language(backend, option, engine, tmp_path, monkeypatch):
    source = _silence(tmp_path, monkeypatch)
    everything_installed(monkeypatch, "sbd", "aligner")
    seen = []

    def transcribe(name, src, *, duration, flaws, **_):
        seen.append((flaws.engine or None, flaws.settled))
        return Transcript(name, "m", duration, "segment", words([("hello there.", 0.5, 3.0, "S01")])), {}

    monkeypatch.setattr(joint_stage, "transcribe", transcribe)
    run_joint(source, backend, tmp_path, language="en", fallback=option)
    assert seen == [(engine, engine is not None)]


@pytest.mark.parametrize("language, option, said", [
    (None, "mai2", True), ("tr", "mai2", True), ("ja", "mai2", False), (None, None, False)])
def test_the_option_says_when_no_language_is_checked(language, option, said, tmp_path, monkeypatch):
    source = _silence(tmp_path, monkeypatch)
    everything_installed(monkeypatch, "sbd", "aligner")
    monkeypatch.setattr(joint_stage, "transcribe", lambda name, src, *, duration, **_: (
        Transcript(name, "m", duration, "segment", words([("hello there.", 0.5, 3.0, "S01")])), {}))
    report = Report()
    run_joint(source, "moss-pro", tmp_path, language=language, report=report, fallback=option)
    assert ("asr-fallback-unchecked" in [code for code, _ in report.warnings]) is said
