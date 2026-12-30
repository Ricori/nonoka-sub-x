"""Cloud ASR in production: the lines (`speech/joint/lines.py`), MOSS Pro's timing (`moss_timing.py`), the
"cloud task" helper and the task's speaker rows, and the pipeline's cloud branch end to end with the service
replaced. The adapters themselves are `test_joint_backends.py`."""

from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pytest

from nonoka_x.transcription import lines as L
from nonoka_x.transcription.enhance import moss_timing as T
from nonoka_x.transcription.enhance import sbd
from nonoka_x.transcription import joint as joint_stage
from nonoka_x.transcription.enhance import whisper_align
from nonoka_x.transcription.units import Transcript, Unit, turns_from_units
from nonoka_x.transcription.segmentation import dp as seg

from nonoka_x.transcription.engines.cloud import CloudEngineError
from nonoka_x.transcription.engines.moss_pro import SpeechSpans

from tests.joint_support import WarningCodeRecorder, everything_installed, run_joint


PARAMS = seg.split_params_for_length_scale(1.0)
#: Bound at import, before any fixture swaps it for a stand-in.
_REAL_SBD_LOADED = sbd.loaded
_REAL_TRANSCRIBE = joint_stage.transcribe

def unit(start, end, text, speaker="A"):
    return {"start": start, "end": end, "text": text, "speaker": speaker}


# --- lines ---------------------------------------------------------------------------------------------------


def test_units_keep_a_latin_word_or_number_inside_cjk_text_whole():
    assert L.units_of("第一个bug。拿20分，3.5倍 Hide Together") == [
        "第", "一", "个", "bug。", "拿", "20", "分，", "3.5", "倍", "Hide", "Together"]


def test_an_email_with_an_apostrophe_is_one_unit():
    assert L.units_of("联系o'connor@example.com。") == ["联", "系", "o'connor@example.com。"]


def test_units_keep_an_accented_word_an_email_and_a_url_whole():
    assert L.units_of("我喝了café的naïve咖啡") == ["我", "喝", "了", "café", "的", "naïve", "咖", "啡"]
    assert L.units_of("邮箱foo.bar@example.com，网址https://example.com/a?b=1。见www.x.org/p）好") == [
        "邮", "箱", "foo.bar@example.com，", "网", "址", "https://example.com/a?b=1。", "见", "www.x.org/p）", "好"]


def test_pieces_of_plain_ascii_and_plain_cjk_are_as_before():
    """The accent/e-mail/URL widening (2026-12) changes nothing for text without them."""
    import re

    before = re.compile(r"[A-Za-z0-9]+(?:['.\-][A-Za-z0-9]+)*|.", re.S)
    for text in ("rock'n'roll 3.8 non-heinous U.S. jstv.com A-1 (ok) 1,000 10:30 #tag",
                 "第一个bug。拿20分，3.5倍", "出てギミクが作用する。斜め45度、OK？", "「長夜月」・ー《原神》"):
        assert L._PIECE.findall(text) == before.findall(text)


# The next two tests pin nagisa's split word by word ("ギミク" is out of its vocabulary), as x86 gives it. nagisa is
# a BiLSTM, and CI's macOS job runs it on Apple Silicon: a word split differently there is float jitter, noise rather
# than a defect (owner 2026-12-07). If that job goes red here alone, loosen the assertion to what jitter cannot move
# (the groups spell the text, a particle stays with its word, as the te-form test below does) and note the
# difference here; `L.groups` stays as it is.
def test_japanese_words_split_by_nagisa_and_spell_the_text():
    pytest.importorskip("nagisa")
    ja = "出てギミクが作用する。斜め45度、OK？"
    assert [w for w, _ in L._words(ja)] == ["出", "て", "ギミク", "が", "作用", "する。", "斜め", "45", "度、", "OK？"]
    assert "".join(w for w, _ in L._words(ja)) == "".join(L.units_of(ja))  # nagisa's ？ -> ? does not leak
    assert L.japanese(ja) and not L.japanese("我们今天来玩原神") and not L.japanese("长夜月・ー")


def test_japanese_groups_keep_particles_auxiliaries_and_compounds_with_their_word():
    pytest.importorskip("nagisa")
    text = "なんか最初は出てギミクが作用するファーストコンタクト、ちょっと待ってください"
    units = [unit(k, k + 0.5, u) for k, u in enumerate(L.units_of(text))]
    got = L.groups(units, text, language=None)
    assert [g["text"] for g in got] == ["なんか", "最初は", "出て", "ギミクが", "作用する", "ファーストコンタクト、",
                                        "ちょっと", "待ってください"]
    assert (got[1]["start"], got[1]["end"]) == (units[3]["start"], units[5]["end"])
    zh = "我们今天来玩原神"
    zh_units = [unit(k, k + 0.5, u) for k, u in enumerate(L.units_of(zh))]
    assert L.groups(zh_units, zh, language=None) == zh_units
    stray = "我们今天来玩原神の新角色"  # kana in a Chinese task: by character, as in Chinese
    stray_units = [unit(k, k + 0.5, u) for k, u in enumerate(L.units_of(stray))]
    assert L.groups(stray_units, stray, language="zh") == stray_units


@pytest.mark.parametrize("text, cut_before, glued_to", [
    ("ゲームで遊ぶ", "遊ぶ", None),  # で after a noun is the case particle: a cut may go before the verb
    ("本を読んで遊ぶ", None, "読んで遊ぶ"),  # a te-form keeps the verb after it
    ("ちょっと待ってください", None, "待ってください"),
    ("急に走り出すんだ", None, "走り出すんだ"),  # a compound verb is one word
])
def test_japanese_groups_tell_the_te_form_from_the_case_particle(text, cut_before, glued_to):
    pytest.importorskip("nagisa")
    got = [g["text"] for g in L.groups([unit(k, k + 0.5, u) for k, u in enumerate(L.units_of(text))], text,
                                       language="ja")]
    assert "".join(got) == text
    if cut_before:
        assert any(g.startswith(cut_before) for g in got)
    if glued_to:
        assert glued_to in got


def test_japanese_groups_keep_the_text_when_nagisa_would_change_it_or_a_word_starts_inside_a_unit():
    pytest.importorskip("nagisa")
    for text in ("ｶﾞﾝﾀﾞﾑ見たよ", "これは3.5倍だね"):  # half-width kana: nagisa changes the length; 3.5 is one unit
        units = [unit(k, k + 0.5, u) for k, u in enumerate(L.units_of(text))]
        got = L.groups(units, text, language="ja")
        assert "".join(g["text"] for g in got) == text
        cuts = lambda xs: {sum(len(x["text"]) for x in xs[:k]) for k in range(len(xs) + 1)}
        assert cuts(got) <= cuts(units)  # a group edge is always a unit edge: no unit is split
    assert any("3.5" in g["text"] for g in got)


def test_dp_words_fold_punctuation_and_space_latin_words_only():
    words = L.dp_words([unit(0.0, 0.4, "Hello"), unit(0.4, 0.45, "!"), unit(0.5, 0.9, "world"),
                        unit(1.0, 1.2, "こん"), unit(1.2, 1.4, "ばんは")], duration=10)
    assert [w["word"] for w in words] == ["Hello!", "world", "こん", "ばんは"]
    assert [w["space_before"] for w in words] == [False, True, False, False]


def test_ungrid_pulls_abutting_words_apart_and_leaves_a_step_back_alone():
    out = L.ungrid([{"start": 0.0, "end": 0.5}, {"start": 0.5, "end": 1.0}, {"start": 0.2, "end": 0.3}])
    assert out[0]["end"] == pytest.approx(0.5 - L.GRID_GAP)
    assert out[1]["end"] == 1.0


def test_word_lines_keep_every_word_once_and_never_mix_speakers():
    units, t = [], 0.0
    for k in range(40):
        speaker = "A" if (k // 7) % 2 == 0 else "B"
        units.append(unit(t, t + 0.3, f"w{k}", speaker))
        t += 0.35 + (1.2 if k % 11 == 10 else 0.0)
    lines, vad = L.word_lines(units, duration=t + 1, params=PARAMS, language="en")
    words = [w["word"] for line in lines for w in line["words"]]
    assert words == [u["text"] for u in units]
    for line in lines:
        assert {u["speaker"] for u in units if u["text"] in {w["word"] for w in line["words"]}} == {line[L.LINE_SPEAKER]}
        assert all(key not in w for w in line["words"] for key in ("speaker", "seam"))
    assert vad and all(a["end"] < b["start"] for a, b in zip(vad, vad[1:]))


def test_speaker_runs_follow_the_order_given():
    runs = L.speaker_runs([unit(0, 1, "a", "A"), unit(5, 6, "b", "A"), unit(2, 3, "c", "B"),
                           unit(3, 4, "d", None), unit(4, 5, "e", None), unit(7, 8, "f", "A")])
    assert [[w["text"] for w in r] for r in runs] == [["a", "b"], ["c"], ["d", "e"], ["f"]]


def _talk(speaker, start, n, step=0.35):
    return [unit(start + k * step, start + k * step + 0.3, f"{speaker}{start:g}.{k}", speaker) for k in range(n)]


def test_gemini_turns_each_run_their_own_dp_and_overlap_rather_than_interleave():
    # Gemini's output order: A's long turn, then B's backchannel that was said during it, then A again.
    a, b, a2 = _talk("A", 0.0, 30), _talk("B", 3.0, 2), _talk("A", 12.0, 8)
    lines, _vad = L.word_lines(a + b + a2, duration=20, params=PARAMS, language="en", per_turn=True)
    turn_of = {u["text"]: k for k, turn in enumerate((a, b, a2)) for u in turn}
    for line in lines:
        assert len({turn_of[w["word"]] for w in line["words"]}) == 1  # no line takes words from two turns
    assert [line["start"] for line in lines] == sorted(line["start"] for line in lines)
    b_line = next(line for line in lines if line[L.LINE_SPEAKER] == "B")
    assert (b_line["start"], [w["word"] for w in b_line["words"]]) == (3.0, ["B3.0", "B3.1"])
    assert any(line[L.LINE_SPEAKER] == "A" and line["start"] < b_line["start"] < line["end"] for line in lines)
    assert [w["word"] for line in lines if line[L.LINE_SPEAKER] == "A" for w in line["words"]] == \
        [u["text"] for u in a + a2]


def test_mai2_is_one_dp_by_start():
    a, b = _talk("A", 0.0, 6), _talk("B", 2.2, 6)
    lines, _vad = L.word_lines(a + b, duration=10, params=PARAMS, language="en")
    words = [w["word"] for line in lines for w in line["words"]]
    assert words == [u["text"] for u in sorted(a + b, key=lambda u: u["start"])]  # interleaved by time


#: MAI2-shaped words (start, end, text, speaker): two speakers abutting within 0.03 s, a zero-length word inside a
#: line, a pause, a tail.
MAI2_WORDS = [
    (0.00, 0.40, "Hello", "S01"), (0.45, 0.80, "there", "S01"), (0.85, 1.00, "my", "S01"), (1.05, 1.50, "friend.", "S01"),
    (1.53, 1.70, "Hi", "S02"), (1.75, 1.90, "how", "S02"), (1.90, 1.90, "are", "S02"), (1.95, 2.40, "you?", "S02"),
    (2.42, 2.70, "Fine,", "S01"), (2.75, 3.20, "thanks.", "S01"),
    (5.00, 5.30, "Good", "S02"), (5.35, 5.45, "to", "S02"), (5.50, 6.00, "hear.", "S02"),
    (6.02, 6.30, "Yes.", "S01"),
]


def test_mai2_lines_widen_into_the_gaps_only():
    def line(start, end):
        return {"start": start, "end": end, "text": "x", "words": [{"start": start, "end": (start + end) / 2},
                                                                    {"start": (start + end) / 2, "end": end}]}

    # 0.5 s to the next line, then 0.15 s (the end takes 0.1, the start the 0.05 left), then abutting, then the audio end.
    lines = [line(0.05, 1.0), line(1.5, 2.0), line(2.15, 3.0), line(3.0, 3.95)]
    out = L.widened(lines, pad=0.1, duration=4.0)
    assert [(l["start"], l["end"]) for l in out] == [(0.0, 1.1), (1.4, 2.1), (2.1, 3.0), (3.0, 4.0)]
    assert [(l["words"][0]["start"], l["words"][-1]["end"]) for l in out] == [(l["start"], l["end"]) for l in out]
    assert out[0]["words"][0]["end"] == 0.525  # inner word edges stay
    assert lines[0]["start"] == 0.05  # the input is not touched


def test_widening_never_shrinks_a_line_or_adds_words():
    # Overlapping lines keep their overlapping edges; a line already past the audio's end keeps its end.
    out = L.widened([{"start": 0.0, "end": 1.0, "text": "a"}, {"start": 0.9, "end": 4.2, "text": "b"}],
                    pad=0.1, duration=4.0)
    assert [(l["start"], l["end"]) for l in out] == [(0.0, 1.0), (0.9, 4.2)]
    assert all("words" not in l for l in out)
    assert L.widened([{"start": 1.0, "end": 2.0, "text": "c", "words": []}], pad=0.1, duration=4.0) == [
        {"start": 0.9, "end": 2.1, "text": "c", "words": []}]


def test_mai2_and_scribe_lines_are_widened_and_chinese_takes_clause_evidence(cloud_source, tmp_path, monkeypatch):
    from nonoka_x.transcription.engines import scribe

    cloud_source, _calls = cloud_source
    seen = []
    real = L.widened
    monkeypatch.setattr(L, "widened", lambda lines, **kw: seen.append(len(lines)) or real(lines, **kw))
    records = {}
    for backend, language in (("mai2", "en"), ("gemini-transcribe", "en"), ("scribe", "en"), ("scribe", "zh"),
                              ("mai2", "zh"), ("gemini-transcribe", "zh")):
        records[backend, language] = run_joint(
            cloud_source, backend, tmp_path / f"{backend}-{language}", language=language)["metadata"]
    assert len(seen) == 4
    assert records["mai2", "en"]["edge_pad"] == [L.MAI2_EDGE_PAD, L.MAI2_EDGE_PAD]
    assert records["scribe", "en"]["edge_pad"] == [scribe.START_PAD, 0.0]
    assert "edge_pad" not in records["gemini-transcribe", "en"]
    assert all(record["sentence_boundary_model"] for record in records.values())
    for backend in ("mai2", "gemini-transcribe", "scribe"):
        assert records[backend, "zh"]["clause_bonus"] == L.CLAUSE_BONUS and "clause_bonus" not in records[backend, "en"]


def test_sbd_loads_sentencepiece_bytes_from_unicode_path(tmp_path, monkeypatch):
    import sys
    from unittest.mock import Mock

    directory = tmp_path / "nonoka 离线"
    directory.mkdir()
    (directory / sbd.EXPOSED).touch()
    (directory / "sp.model").write_bytes(b"\x00\xffmodel")
    monkeypatch.setattr(sbd, "_directory", lambda: directory)
    spm = Mock()
    monkeypatch.setitem(sys.modules, "sentencepiece", spm)
    monkeypatch.setitem(sys.modules, "onnx", Mock())
    ort = Mock()
    ort.InferenceSession.return_value.get_outputs.return_value = []
    monkeypatch.setitem(sys.modules, "onnxruntime", ort)

    sbd.SbdModel()
    spm.SentencePieceProcessor.return_value.LoadFromSerializedProto.assert_called_once_with(b"\x00\xffmodel")


def test_the_sentence_boundary_model_is_tried_once_and_a_failure_builds_the_lines_without_it(
        cloud_source, tmp_path, monkeypatch):

    cloud_source, _calls = cloud_source
    # Only the fixture's stand-in model goes back to the real `loaded` (with a load that fails below); a blanket
    # `monkeypatch.undo()` would also drop the suite's autouse isolation and read the developer's config and `.env`.
    monkeypatch.setattr(sbd, "loaded", _REAL_SBD_LOADED)
    monkeypatch.delenv(sbd.OFF_ENV, raising=False)
    monkeypatch.setattr(joint_stage, "transcribe", lambda backend, source, **kw: (Transcript(
        backend, "fake-model", 8.0, "word", turns_from_units([Unit(0.5, 0.9, "word.", "A")])), {}))
    monkeypatch.setattr(sbd, "_MODEL", None)
    monkeypatch.setattr(sbd, "_FAILED", None)
    tries = []

    class Unfetchable:
        def __init__(self):
            tries.append(1)
            raise sbd.SbdUnavailable("could not fetch the sentence-boundary model")

    monkeypatch.setattr(sbd, "SbdModel", Unfetchable)
    monkeypatch.setattr(sbd, "sentence_ends", lambda *a: pytest.fail("evidence from a model that did not load"))
    warned = []
    monkeypatch.setattr(sbd, "current_reporter", lambda: type("R", (), {"warning": lambda self, *a, **k: warned.append(a)})())
    records = []
    for name in ("a", "b"):
        records.append(run_joint(cloud_source, "mai2", tmp_path / name, language="en")["metadata"])
    assert len(tries) == 1 and [code for code, _message in warned] == ["joint-sbd"]
    assert [r["sentence_boundary_model"] for r in records] == [False, False]

    monkeypatch.setattr(sbd, "_FAILED", None)  # the developer's switch: no load at all, no warning
    monkeypatch.setenv(sbd.OFF_ENV, "off")
    assert sbd.loaded() is None and len(tries) == 1 and len(warned) == 1


def test_moss_lines_never_span_two_merged_segments():
    pytest.importorskip("nagisa")  # Japanese lines split by word group
    segs = [
        {"start": 0.0, "end": 3.0, "text": "今日はいい天気ですね散歩に", "speaker": "S01"},
        {"start": 3.1, "end": 6.0, "text": "行きましょうか公園まで歩いて", "speaker": "S01"},
        {"start": 1.0, "end": 1.8, "text": "そうですね", "speaker": "S02"},
    ]
    timed = [dict(s, units=L.interpolated(s)) for s in segs]
    lines, _vad = L.segment_lines(timed, duration=10, params=PARAMS, language="ja")
    assert all(any(line["text"] in s["text"] for s in segs) for line in lines)
    s02 = next(line for line in lines if line[L.LINE_SPEAKER] == "S02")
    assert (s02["start"], s02["end"]) == (1.0, 1.8)  # inside S01's line, kept whole


def test_line_speaker_is_who_holds_most_of_the_time():
    assert L.line_speaker([unit(0, 0.2, "a", "A"), unit(0.2, 1.0, "b", "B"), unit(1.0, 1.1, "c", "A")]) == "B"
    assert L.line_speaker([unit(0, 1, "a", None)]) == "unknown"


# --- MOSS Pro timing -----------------------------------------------------------------------------------------


SEGMENT = {"start": 10.0, "end": 16.0, "text": "今日はいい天気ですね。散歩に行きましょう。", "speaker": "S01"}


@pytest.mark.parametrize("spans", [
    [],  # nothing heard: interpolated
    [(10.4, 15.5)],  # one run, trimmed edges
    [(10.2, 12.6), (13.9, 15.8)],  # a pause near the full stop
    [(10.2, 15.0), (15.9, 15.95)],  # a trailing blip
], ids=["silent", "one-run", "pause", "blip"])
def test_warp_keeps_every_unit_once_in_order_and_within_bounds(spans):
    out = T.warp(SEGMENT, spans)
    assert [u["text"] for u in out] == L.units_of(SEGMENT["text"])
    starts = [u["start"] for u in out]
    assert starts == sorted(starts)
    assert all(u["end"] > u["start"] for u in out)
    assert out[0]["start"] <= SEGMENT["start"] + T.TRIM_MAX_START + 1e-9
    assert out[-1]["end"] >= SEGMENT["end"] - T.TRIM_MAX_END - 1e-9
    assert out[0]["start"] >= SEGMENT["start"] - 1e-9 and out[-1]["end"] <= SEGMENT["end"] + 1e-9


def test_warp_puts_the_sentence_end_at_the_pause():
    out = T.warp(SEGMENT, [(10.2, 12.6), (13.9, 15.8)])
    full_stop = next(k for k, u in enumerate(out) if u["text"].endswith("。"))
    assert out[full_stop]["end"] <= 12.6 and out[full_stop + 1]["start"] >= 13.9


@pytest.mark.parametrize("last_run, end", [
    ((13.9, 16.4), 16.0),  # Silero hears speech up to the segment end (and past it): the end stays
    ((13.9, 16.0), 16.0),  # ... up to exactly the end
    ((13.9, 15.8), 15.8 - T.OFF_LAG),  # speech stops before the end: the off edge moves back
    ((13.9, 15.95), 15.95 - T.OFF_LAG),  # ... even when it stops within OFF_LAG of the end
], ids=["past-end", "to-end", "before-end", "just-before-end"])
def test_warp_moves_the_segment_end_back_only_when_silero_stops_before_it(last_run, end):
    out = T.warp(SEGMENT, [(10.2, 12.6), last_run])
    full_stop = next(k for k, u in enumerate(out) if u["text"].endswith("。"))
    assert out[-1]["end"] == pytest.approx(end)
    assert out[full_stop]["end"] == pytest.approx(12.6 - T.OFF_LAG)  # a run end inside the segment always does


def test_warp_moves_the_end_back_when_the_run_reaching_it_is_a_dropped_blip():
    out = T.warp(SEGMENT, [(10.2, 15.5), (16.0 - T.EDGE_BLIP / 2, 16.0)])
    assert out[-1]["end"] == pytest.approx(15.5 - T.OFF_LAG)


def test_warp_interpolates_when_too_little_of_the_segment_is_heard():
    heard = [(10.0, 10.0 + 0.5 * T.MIN_VOICED * (SEGMENT["end"] - SEGMENT["start"]))]
    assert T.warp(SEGMENT, heard) == L.interpolated(SEGMENT)


def test_timed_takes_the_aligner_only_for_long_segments():
    short = {"start": 0.0, "end": 1.0, "text": "はい。", "speaker": "S01"}
    long = {"start": 2.0, "end": 30.0, "text": "あ" * 60 + "。", "speaker": "S02"}
    seen = []

    def align(long_ones, every):
        seen.append([s["text"] for s in long_ones])
        return {0: [unit(2.0, 30.0, long["text"], "S02")]}

    out, counts = T.timed([long, short], np.zeros(1000, np.float32), duration=40, params=PARAMS, align=align)
    assert seen == [[long["text"]]]
    assert [s["text"] for s in out] == ["はい。", long["text"]]  # by start
    assert counts == {"segments": 2, "aligned": 1}
    assert out[1]["units"] == [unit(2.0, 30.0, long["text"], "S02")]


def test_a_segment_the_aligner_gave_up_on_is_timed_by_silero():
    long = {"start": 2.0, "end": 30.0, "text": "あ" * 60 + "。", "speaker": "S02"}
    out, counts = T.timed([long], np.zeros(1000, np.float32), duration=40, params=PARAMS, align=lambda *_: {})
    assert counts["aligned"] == 0
    assert [u["text"] for u in out[0]["units"]] == L.units_of(long["text"])


def test_segment_lines_merge_short_same_speaker_segments_and_keep_every_unit():
    pytest.importorskip("nagisa")  # Japanese lines split by word group
    segs = [
        {"start": 0.0, "end": 0.6, "text": "ええ。", "speaker": "S01"},
        {"start": 0.8, "end": 2.4, "text": "そうですね。", "speaker": "S01"},
        {"start": 2.6, "end": 4.0, "text": "わかりました。", "speaker": "S02"},
    ]
    timed = [dict(s, units=L.interpolated(s)) for s in segs]
    lines, _vad = L.segment_lines(timed, duration=10, params=PARAMS, language="ja")
    assert "".join(line["text"] for line in lines) == "".join(s["text"] for s in segs)
    assert [line[L.LINE_SPEAKER] for line in lines] == ["S01", "S02"]


def test_moss_japanese_lines_cut_only_between_groups_and_take_sentence_evidence():
    pytest.importorskip("nagisa")
    seg_ = {"start": 0.0, "end": 12.0, "speaker": "S01",
            "text": "なんか最初は出てギミクが作用するみたいなやつもあれもなかったかもしれないもんなそれでさあ次のやつも見ようか"}
    timed = [dict(seg_, units=L.interpolated(seg_))]
    groups = [g["text"] for g in L.groups(timed[0]["units"], seg_["text"], language="ja")]
    seen = []

    def ends(words):
        seen.append([w["word"] for w in words])

    lines, _vad = L.segment_lines(timed, duration=20, params=PARAMS, language="ja", sentence_ends=ends)
    assert len(lines) > 1 and "".join(line["text"] for line in lines) == seg_["text"]
    assert seen == [groups]
    assert all(w["word"] in groups for line in lines for w in line["words"])


def test_moss_sentence_evidence_is_asked_for_every_turn_in_any_language():
    pytest.importorskip("nagisa")  # Japanese lines split by word group
    segs = [
        {"start": 0.0, "end": 3.0, "text": "今日はいい天気ですね散歩に行きましょう", "speaker": "S01"},
        {"start": 4.0, "end": 6.0, "text": "okay let us go for a walk", "speaker": "S02"},
        {"start": 7.0, "end": 9.0, "text": "我们去公园走走吧", "speaker": "S03"},
    ]
    timed = [dict(s, units=L.interpolated(s)) for s in segs]
    for language in (None, "zh", "en"):
        seen = []
        L.segment_lines(timed, duration=10, params=PARAMS, language=language, sentence_ends=seen.append)
        assert len(seen) == 1  # one call over all the turns' words, in order
        assert "".join(w["word"] for w in seen[0]).replace(" ", "") == "".join(s["text"] for s in segs).replace(" ", "")


def test_moss_chinese_lines_take_the_clause_evidence():
    seg = {"start": 0.0, "end": 9.0, "text": "孟老师好，两位老师好，呃，女嘉宾们大家好，我叫卢嘉林，今年27岁，来自哈尔滨。",
           "speaker": "S01"}
    timed = [dict(seg, units=L.interpolated(seg))]
    plain, _ = L.segment_lines(timed, duration=10, params=PARAMS, language="zh")
    clauses, _ = L.segment_lines(timed, duration=10, params=PARAMS, language="zh", clauses=L.CLAUSE_BONUS)
    assert len(clauses) > len(plain)
    assert all(line["text"].strip() != "呃，" for line in clauses)
    assert "".join(line["text"] for line in clauses) == "".join(line["text"] for line in plain) == seg["text"]


def same_key_overlaps(lines):
    """Pairs of one speaker's lines that overlap in time (the timeline contract allows none)."""
    return [(a["text"], b["text"]) for i, a in enumerate(lines) for b in lines[i + 1:]
            if a[L.LINE_SPEAKER] == b[L.LINE_SPEAKER] and a["start"] < b["end"] and b["start"] < a["end"]]


def test_one_speakers_overlapping_lines_are_pulled_back_and_two_speakers_kept():
    pytest.importorskip("nagisa")  # Japanese lines split by word group
    segs = [
        {"start": 0.0, "end": 4.0, "text": "今日はとても良い天気ですね本当に", "speaker": "S01"},
        {"start": 3.6, "end": 7.0, "text": "それでは始めましょうかみなさん", "speaker": "S01"},
        {"start": 1.0, "end": 2.0, "text": "うん", "speaker": "S02"},
    ]
    timed = [dict(s, units=L.interpolated(s)) for s in segs]
    lines, _vad = L.segment_lines(timed, duration=10, params=PARAMS, language="ja")
    assert not same_key_overlaps(lines)
    assert "".join(line["text"] for line in lines if line[L.LINE_SPEAKER] == "S01") == segs[0]["text"] + segs[1]["text"]
    nod = next(line for line in lines if line[L.LINE_SPEAKER] == "S02")
    assert any(line["start"] < nod["end"] and nod["start"] < line["end"] for line in lines if line is not nod)


def test_aligner_pad_stops_at_a_neighbour_and_unaligned_units_take_a_neighbours_time():
    from nonoka_x.transcription.enhance import aligner as A

    a = {"start": 1.0, "end": 2.0}
    b = {"start": 2.2, "end": 4.0}
    c = {"start": 4.1, "end": 5.0}
    assert A._span([a, b, c], b, 10.0) == (2.0, 4.1)  # never into a neighbour it does not overlap
    assert A._span([b], b, 4.3) == pytest.approx((2.2 - A.PAD, 4.3))  # PAD, clipped to the audio
    gaps = [{"text": "a"}, {"text": "b", "start": 1.0, "end": 1.5}, {"text": "c"}]
    A._fill(gaps)
    assert [(u["start"], u["end"]) for u in gaps] == [(1.0, 1.0), (1.0, 1.5), (1.5, 1.5)]


def test_the_ordered_decode_keeps_boundaries_in_order_and_words_one_class_long():
    from nonoka_x.transcription.enhance import aligner as A

    def peaks(*classes, width=8):
        rows = np.full((len(classes), width), -10.0)
        for slot, k in enumerate(classes):
            rows[slot, k] = 10.0
        return rows

    # Where the argmax per boundary is already ordered and positive, the decode is the argmax.
    assert A.ordered_classes(peaks(1, 3, 3, 5), 8).tolist() == [1, 3, 3, 5]
    # Both boundaries of a word peak on one class (zero length): the cheaper one moves, here the end.
    rows = peaks(2, 2, 4, 6)
    rows[1, 3] = 8.0
    assert A.ordered_classes(rows, 8).tolist() == [2, 3, 4, 6]
    # A boundary before the previous one is not allowed.
    path = A.ordered_classes(peaks(4, 6, 1, 7), 8).tolist()
    assert path == sorted(path) and all(e > s for s, e in zip(path[::2], path[1::2]))
    # Classes past the audio's end are never chosen; with too few classes there is no path.
    assert max(A.ordered_classes(peaks(1, 2, 6, 7), 5)) < 5
    assert A.ordered_classes(peaks(0, 1, 2, 3), 1) is None
    # With no floor, words may share a class: the decode is then the argmax wherever it is ordered.
    assert A.ordered_classes(peaks(1, 1, 1, 2), 8, floor=0).tolist() == [1, 1, 1, 2]
    assert A.ordered_classes(peaks(0, 0, 0, 0), 1, floor=0).tolist() == [0, 0, 0, 0]


def test_boundary_times_refine_sure_boundaries_in_their_class_and_move_unsure_ones_to_their_mean():
    from nonoka_x.transcription.enhance import aligner as A

    def row(*pairs, width=8):
        r = np.full(width, -30.0)
        for k, v in pairs:
            r[k] = v
        return r

    # a sure boundary with even neighbours keeps its class; one with a stronger right neighbour moves right, < 0.5
    rows = np.array([row((2, 10.0), (1, 6.0), (3, 6.0)), row((4, 10.0), (3, 6.0), (5, 8.0))])
    path = A.ordered_classes(rows, 8)
    got = A.boundary_times(rows, 8, path)
    assert path.tolist() == [2, 4] and got[0] == 2.0 and 4.0 < got[1] < 4.5
    # an unsure end, split evenly between classes 5 and 7, takes its mean over the allowed paths: 6
    rows = np.array([row((2, 10.0)), row((5, 1.0), (7, 1.0))])
    got = A.boundary_times(rows, 8, A.ordered_classes(rows, 8))
    assert got[0] == 2.0 and abs(got[1] - 6.0) < 1e-6
    # back in order, each unit at least MIN_UNIT long
    assert A._ordered_seconds(np.array([0.5, 0.5, 0.4, 0.6])).tolist() == [0.5, 0.5 + A.MIN_UNIT, 0.5 + A.MIN_UNIT, 0.6]


def test_zero_length_units_share_the_span_of_the_unit_before_them():
    from nonoka_x.transcription.enhance import aligner as A

    units = [{"text": "a", "start": 1.0, "end": 1.08}, {"text": "b", "start": 1.08, "end": 1.08},
             {"text": "、"}, {"text": "c", "start": 1.08, "end": 1.08}, {"text": "d", "start": 1.2, "end": 1.3}]
    A._shared(units)
    assert [(round(u["start"], 3), round(u["end"], 3)) for u in units if "start" in u] == [
        (1.0, 1.027), (1.027, 1.053), (1.053, 1.08), (1.2, 1.3)]
    lead = [{"text": "a", "start": 0.5, "end": 0.5}, {"text": "b", "start": 0.5, "end": 0.5},
            {"text": "c", "start": 0.5, "end": 0.68}]
    A._shared(lead)
    assert [(round(u["start"], 3), round(u["end"], 3)) for u in lead] == [(0.5, 0.56), (0.56, 0.62), (0.62, 0.68)]
    gap = [{"text": "a", "start": 0.0, "end": 0.1}, {"text": "b", "start": 0.2, "end": 0.2},
           {"text": "c", "start": 0.2, "end": 0.2}, {"text": "d", "start": 0.2, "end": 0.38}]
    A._shared(gap)
    assert [(round(u["start"], 3), round(u["end"], 3)) for u in gap] == [
        (0.0, 0.1), (0.2, 0.26), (0.26, 0.32), (0.32, 0.38)]


# --- the run -------------------------------------------------------------------------------------------------


@pytest.fixture
def cloud_source(tmp_path, monkeypatch) -> Path:
    import soundfile as sf

    sr = 16000
    t = np.arange(int(sr * 8.0)) / sr
    path = tmp_path / "talk.wav"
    sf.write(path, (0.1 * np.sin(2 * math.pi * 220 * t)).astype(np.float32), sr)
    words = [Unit(0.5 + 0.4 * k, 0.8 + 0.4 * k, f"word{k}" + ("." if k % 5 == 4 else ""), "A" if k < 8 else "B")
             for k in range(15)]
    calls = []

    def transcribe(backend, source, *, duration, **_):
        calls.append(backend)
        return Transcript(backend, "fake-model", duration, "word", turns_from_units(words)), {}

    from nonoka_x.transcription import audio as ffmpeg

    monkeypatch.setattr(ffmpeg, "probe_media_duration", lambda src: 8.0)  # CI's Linux job has no ffprobe
    monkeypatch.setattr(joint_stage, "transcribe", transcribe)

    def no_sentence_ends(model, words):
        # The sentence-boundary model is a large Hugging Face download, and on Linux into a HOME the suite
        # isolates, so every run; these tests are about the stage, not the model's probabilities.
        for word in words:
            word[seg.SENTENCE_END_BONUS_KEY] = 0.0

    everything_installed(monkeypatch)
    monkeypatch.setattr(sbd, "loaded", lambda: "model")
    monkeypatch.setattr(joint_stage, "gpu_allowed", lambda tier, device: False)  # the same answer on CI and a GPU box
    monkeypatch.setattr(sbd, "sentence_ends", no_sentence_ends)
    return path, calls


def test_the_repair_level_reaches_the_backend_and_only_a_repairing_run_records_it(cloud_source, tmp_path, monkeypatch):

    cloud_source, _calls = cloud_source
    fake, seen = joint_stage.transcribe, []

    def transcribe(backend, source, **kwargs):
        seen.append(kwargs["repair"])
        return fake(backend, source, **kwargs)

    monkeypatch.setattr(joint_stage, "transcribe", transcribe)
    records = []
    for name, repair in (("a", None), ("b", "off")):
        records.append(run_joint(cloud_source, "gemini-transcribe", tmp_path / name, language="en",
                                 repair=repair)["metadata"])
    assert seen == ["on", "off"]
    assert records[0]["repair"] == "on" and "repair" not in records[1]


def test_song_rescue_reaches_the_backend_and_off_or_unavailable_is_recorded(cloud_source, tmp_path, monkeypatch):
    from nonoka_x.transcription.enhance import singing

    cloud_source, _calls = cloud_source
    fake, seen = joint_stage.transcribe, []

    def transcribe(backend, source, **kwargs):
        seen.append(kwargs["speech"]._song)
        return fake(backend, source, **kwargs)

    monkeypatch.setattr(joint_stage, "transcribe", transcribe)
    records = []
    for name, song, failed in (("a", None, None), ("b", "off", None), ("c", "on", "no route")):
        monkeypatch.setattr(singing, "_FAILED", failed)
        records.append(run_joint(cloud_source, "mai2", tmp_path / name, language="en", song_rescue=song)["metadata"])
    assert seen == [True, False, True]
    assert [r.get("song_rescue") for r in records] == [None, "off", "unavailable"]
    with pytest.raises(CloudEngineError, match="song rescue must be one of"):
        run_joint(cloud_source, "mai2", tmp_path / "d", language="en", song_rescue="yes")


def test_the_repair_level_is_recorded_for_the_backends_it_does_something_on():
    assert [b for b in ("moss-local", "moss-pro", "qwen-asr", "gemini-transcribe", "mai2", "scribe")
            if joint_stage.repairs(b)] == ["qwen-asr", "gemini-transcribe", "mai2", "scribe"]


def test_upload_notice_is_one_reporter_warning_before_the_first_call(monkeypatch):
    warned = []

    monkeypatch.setattr(joint_stage, "current_reporter", lambda: WarningCodeRecorder(warned))
    calls = []
    uploads = joint_stage.Uploads("moss-pro")

    def call():
        uploads()
        calls.append(warned[:])
        return "ok"

    assert not uploads.sent
    assert call() == "ok" and call() == "ok"
    assert calls == [["cloud-asr-upload"], ["cloud-asr-upload"]]  # said before the first upload, and only once
    assert uploads.sent


def test_no_key_means_no_upload_notice_and_no_request_recorded(monkeypatch):
    """MAI2, Gemini and Live read their key inside the call: a missing key fails before anything is announced, so a
    task the cache served but whose repair found no key does not say its audio left, nor record `api`."""
    from nonoka_x.transcription import keys as api_keys
    from nonoka_x.transcription.engines import gemini as gemini_transcribe, mai2
    from nonoka_x.transcription.enhance.live import Live, LiveError

    warned = []
    monkeypatch.setattr(joint_stage, "current_reporter", lambda: WarningCodeRecorder(warned))
    monkeypatch.setattr(api_keys, "single", lambda name, store=None: None)
    for backend in ("mai2", "gemini-transcribe"):
        uploads = joint_stage.Uploads(backend)
        callers = {"mai2": [mai2.Billed(60.0, "on", uploads)],
                   "gemini-transcribe": [gemini_transcribe.Caller(entries=[], announce=uploads),
                                         Live(entries=[], announce=uploads)]}[backend]
        for caller in callers:
            with pytest.raises((joint_stage.JointAsrError, LiveError, RuntimeError)):
                if isinstance(caller, Live):
                    caller(b"", language="ja")
                elif backend == "mai2":
                    caller(Path("x.wav"), locale="ja-JP")
                else:
                    caller(Path("x.wav"), language="ja", seconds=1.0)
        assert not uploads.sent and warned == []


def test_the_aligner_modes_choose_the_device_and_whether_whisper_re_times(monkeypatch):
    """Owner 2026-11-20: `auto` aligns on the GPU or else the CPU, and on a GPU adds Whisper except in English;
    `on` adds Whisper in English too; Whisper only for the segment backends (MOSS, Qwen), never Gemini's repairs, never on the CPU."""
    from nonoka_x.transcription import enhance
    from nonoka_x.transcription.joint import AlignerUse

    backends = ("moss-local", "moss-pro", "qwen-asr", "gemini-transcribe", "mai2", "scribe")
    gpu = []
    monkeypatch.setattr(joint_stage, "gpu_allowed", lambda tier, device: gpu.append((tier, device)) or bool(gpu_on))
    missing: set[str] = set()
    monkeypatch.setattr(enhance, "unavailable", lambda feature: "not here" if feature in missing else None)
    use = joint_stage.uses_aligner
    cuda_ja, cuda_on = AlignerUse("cuda", whisper=True), AlignerUse("cuda", whisper=True, english=True)
    gpu_on = False  # no usable card: the aligner asks for CUDA and `resolve_device` says it runs on the CPU
    assert [use("auto", b, "ja") for b in backends] == [cuda_ja, AlignerUse("cuda"), AlignerUse("cuda"), AlignerUse("cuda"),
                                                              None, None]
    assert use("auto", "moss-pro", "ja", device="cpu") == AlignerUse("cpu")  # asked for the CPU: quietly there
    assert use("auto", "moss-pro", "ja", gpu_tier="cpu") == AlignerUse("cpu")
    # an Intel card: the aligner asks for it, and its xpu branch says it runs on the CPU (`cpu-fallback`)
    assert use("auto", "moss-pro", "ja", device="xpu") == AlignerUse("xpu")
    assert use("on", "moss-pro", "ja", device="xpu") == AlignerUse("xpu")
    assert use("on", "moss-pro", "en") == AlignerUse("cuda")  # no Whisper without a card, even under `on`
    gpu_on = True
    assert [use("auto", b, "ja", gpu_tier="standard", device="cuda") for b in backends] == [
        cuda_ja, cuda_ja, cuda_ja, AlignerUse("cuda"), None, None]
    assert ("standard", "cuda") in gpu
    assert use("auto", "moss-pro", "en") == AlignerUse("cuda")  # English: the aligner alone is closer
    assert use("auto", "moss-pro", None) == cuda_ja  # Whisper detects each segment's language, skips English
    assert use("on", "moss-pro", "en") == cuda_on
    assert [use("on", b, "ja") for b in backends] == [cuda_on, cuda_on, cuda_on, AlignerUse("cuda"), None, None]
    assert use("auto", "moss-pro", "th") is None  # not one of the aligner's languages
    assert use("on", "moss-local", "th") == cuda_on
    assert use("off", "moss-local", "ja") is None
    assert use("auto", "moss-local", None) == cuda_ja  # no --language: most likely one it knows
    missing.add("whisper")
    assert use("auto", "moss-pro", "ja") == AlignerUse("cuda")
    missing.add("aligner")  # not installed: Silero times every backend, and the run says so once
    assert use("auto", "moss-pro", "ja") is None and use("on", "moss-local", "ja") is None
    options = joint_stage.read_options({}, "moss-pro")
    assert joint_stage.missing_repairs(options, "moss-pro", "ja") == ["aligner"]
    assert joint_stage.missing_repairs(options, "moss-pro", "th") == []  # it would not have aligned Thai
    assert AlignerUse("cuda", whisper=True).retime("ja") == whisper_align.Retime("ja", False)
    assert AlignerUse("cuda").retime("ja") is None
    with pytest.raises(CloudEngineError, match="aligner must be one of"):
        joint_stage.read_options({"aligner": "true"}, "moss-local")


def test_the_aligners_gpu_check_says_yes_only_with_a_gpu_tier_and_a_usable_card(monkeypatch):
    """Each refusal is checked against a yes on the same machine, so none of them passes just because the test
    runs where there is no card or no transformers (CI installs none)."""
    from nonoka_x.transcription.enhance import device

    usable = {"cuda": True}
    monkeypatch.setattr(device, "cuda_usable", lambda: usable["cuda"])

    assert joint_stage.gpu_allowed("standard", "cuda")
    assert joint_stage.gpu_allowed("standard", None)
    assert not joint_stage.gpu_allowed(None, "cpu")
    assert not joint_stage.gpu_allowed("cpu", None)
    usable["cuda"] = False
    assert not joint_stage.gpu_allowed("standard", "cuda")


def test_a_failing_aligner_leaves_local_moss_on_silero_and_is_released(tmp_path, monkeypatch):
    """Local MOSS aligns by default, and an aligner that cannot load (no download, no memory) costs the long
    segments their aligned times, not the task: its transcript is not cached, so failing would mean decoding again."""
    pytest.importorskip("nagisa")  # Japanese lines split by word group
    from nonoka_x.transcription import audio as ffmpeg
    from nonoka_x.transcription.enhance import aligner as A

    source = tmp_path / "talk.wav"
    source.write_bytes(b"RIFF")
    monkeypatch.setattr(ffmpeg, "decode_pcm16k", lambda src, **_: bytes(40 * 16000 * 2))
    monkeypatch.setattr(ffmpeg, "probe_media_duration", lambda src: 40.0)
    monkeypatch.setattr(T, "frame_probabilities", lambda pcm, tail=False: np.full(len(pcm) // T.HOP, 0.9, np.float32))
    units = [Unit(2.0, 30.0, "あ" * 60 + "。", "S01")]
    monkeypatch.setattr(joint_stage, "transcribe", lambda backend, *a, **k: (
        Transcript(backend, "m", 40.0, "segment", turns_from_units(units)), {}))

    def broken(*a, **k):
        raise OSError("no weights")

    released, warned = [], []
    monkeypatch.setattr(A, "aligned_units", broken)
    monkeypatch.setattr(A, "release", lambda: released.append(True))

    monkeypatch.setattr(joint_stage, "current_reporter", lambda: WarningCodeRecorder(warned))

    asked = []
    monkeypatch.setattr(sbd, "loaded", lambda: "model")
    monkeypatch.setattr(sbd, "sentence_ends", lambda model, words: asked.append(len(words)))
    everything_installed(monkeypatch)
    document = run_joint(source, "moss-local", tmp_path, language="ja")
    record = document["metadata"]
    assert (record["timing"], record["aligned"], record["aligner_error"]) == ("S5b", 0, "no weights")
    assert asked and record["sentence_boundary_model"] is True  # MOSS lines take the sentence evidence
    assert "clause_bonus" not in record  # Chinese only
    assert warned == ["joint-aligner"] and released == [True]
    assert "".join(s["text"] for s in document["lines"]) == units[0].text


@pytest.mark.parametrize("language", ["ja", "zh"])
def test_moss_pro_and_its_line_timing_decode_the_source_once(tmp_path, monkeypatch, language):
    """MOSS Pro reads the samples for its gap check and the stage again for the timing: one decode for both. Its
    Chinese lines take the clause evidence, as every backend's do."""
    if language == "ja":
        pytest.importorskip("nagisa")  # Japanese lines split by word group
    from nonoka_x.transcription import audio as ffmpeg
    from nonoka_x.transcription.engines import moss_pro as mosspro

    source = tmp_path / "talk.wav"
    source.write_bytes(b"RIFF")
    decodes = []
    monkeypatch.setattr(ffmpeg, "decode_pcm16k", lambda src, **_: decodes.append(src) or bytes(8 * 16000 * 2))
    monkeypatch.setattr(ffmpeg, "probe_media_duration", lambda src: 8.0)
    monkeypatch.setattr(T, "frame_probabilities", lambda pcm, tail=False: np.full(len(pcm) // T.HOP, 0.9, np.float32))
    monkeypatch.setattr(mosspro, "Caller", lambda **_: object())

    def transcribe(source, *, speech, duration, **_):
        assert len(speech.pcm()) == 8 * 16000
        units = [Unit(0.5, 3.0, "こんにちは。", "S01")]
        return Transcript("moss-pro", "m", duration, "segment", turns_from_units(units))

    monkeypatch.setattr(mosspro, "transcribe", transcribe)
    monkeypatch.setattr(joint_stage, "gpu_allowed", lambda tier, device: False)
    from nonoka_x.transcription.enhance import sbd

    monkeypatch.setattr(sbd, "loaded", lambda: None)  # the model is a large download; not what this test is about
    everything_installed(monkeypatch, "aligner")
    record = run_joint(source, "moss-pro", tmp_path, language=language)["metadata"]
    assert decodes == [source]
    assert record.get("clause_bonus") == (L.CLAUSE_BONUS if language == "zh" else None)


@pytest.mark.parametrize("backend, module", [("moss-pro", "moss_pro"), ("qwen-asr", "qwen")])
@pytest.mark.parametrize("given", [None, True])
def test_accept_flawed_reaches_the_engines_that_check_the_script(backend, module, given, cloud_source, tmp_path,
                                                                 monkeypatch):
    """From the task's options down to the engine: the flag the engine reads is the one the user gave."""
    import importlib

    from nonoka_x.transcription import audio as ffmpeg

    engine = importlib.import_module(f"nonoka_x.transcription.engines.{module}")
    monkeypatch.setattr(joint_stage, "transcribe", _REAL_TRANSCRIBE)
    monkeypatch.setattr(engine, "Caller", lambda **_: object())
    seen = []

    def transcribe(source, *, flaws, duration, **_):
        seen.append(flaws.accept)
        return Transcript(backend, "m", duration, "segment", turns_from_units([Unit(0.5, 3.0, "hello there.", "S01")]))

    monkeypatch.setattr(engine, "transcribe", transcribe)
    monkeypatch.setattr(ffmpeg, "decode_pcm16k", lambda src, **_: bytes(8 * 16000 * 2))
    monkeypatch.setattr(T, "frame_probabilities", lambda pcm, tail=False: np.full(len(pcm) // T.HOP, 0.9, np.float32))
    run_joint(cloud_source[0], backend, tmp_path, language="en", aligner="off", accept_flawed=given)
    assert seen == [bool(given)]


def test_mai2_route_is_the_first_configured_vercel_openrouter_azure(monkeypatch):
    from nonoka_x.transcription import keys as api_keys
    from nonoka_x.transcription.engines import mai2

    saved = {"VERCEL_STT_KEY": "vck", "OPENROUTER_STT_KEY": "or", "AZURE_SPEECH_KEY": "az",
             "AZURE_SPEECH_ENDPOINT": "https://r.cognitiveservices.azure.com"}
    monkeypatch.setattr(api_keys, "single", lambda name, store=None: saved.get(name))
    route = mai2.route()
    assert (route.via, route.key) == ("vercel", "vck")
    del saved["VERCEL_STT_KEY"]
    assert mai2.route().via == "openrouter"
    del saved["OPENROUTER_STT_KEY"]
    assert (mai2.route().via, mai2.route().endpoint) == ("azure", saved["AZURE_SPEECH_ENDPOINT"])
    del saved["AZURE_SPEECH_ENDPOINT"]  # a key alone opens nothing
    assert mai2.route() is None


def test_mai2_without_a_route_keeps_the_route_its_cache_was_made_with(tmp_path, monkeypatch):
    """No MAI2 key: the via is the cache's (a cache-served task warns of no changed route), else Vercel's."""
    from nonoka_x.transcription import keys as api_keys
    from nonoka_x.transcription.engines import mai2
    from nonoka_x.transcription.cache import audio_fingerprint

    source = tmp_path / "talk.wav"
    source.write_bytes(b"x" * 100)
    seen = []
    monkeypatch.setattr(api_keys, "single", lambda name, store=None: None)
    monkeypatch.setattr(mai2, "transcribe", lambda src, *, via, **_: seen.append(via) or "t")
    args = dict(language="ja", duration=8.0, repair="on", aligner=None, speech=SpeechSpans(source, []), voiceprints=None,
                uploads=joint_stage.Uploads("mai2"))
    joint_stage.transcribe("mai2", source, cache_root=tmp_path / "a", **args)
    (tmp_path / "b" / "mai2").mkdir(parents=True)
    (tmp_path / "b" / "mai2" / "identity.json").write_text(
        json.dumps({"audio": audio_fingerprint(source), "via": "azure"}), encoding="utf-8")
    joint_stage.transcribe("mai2", source, cache_root=tmp_path / "b", **args)
    assert seen == ["vercel", "azure"]


def test_mai2_records_the_route_and_model_its_cached_answers_were_made_with(tmp_path, monkeypatch):
    """A cache made on Azure with MAI-Transcribe-2 is served as it is even with a Vercel key configured: the metadata
    names Azure and MAI-Transcribe-2, not the route a request would take now."""
    from nonoka_x.transcription import keys as api_keys
    from nonoka_x.transcription.engines import mai2
    from nonoka_x.transcription.cache import audio_fingerprint

    source = tmp_path / "talk.wav"
    source.write_bytes(b"x" * 100)
    monkeypatch.setattr(api_keys, "single", lambda name, store=None: "vck" if name == "VERCEL_STT_KEY" else None)
    monkeypatch.setattr(mai2, "transcribe", lambda src, **_: "t")
    args = dict(language="ja", duration=8.0, repair="on", aligner=None, speech=SpeechSpans(source, []), voiceprints=None,
                uploads=joint_stage.Uploads("mai2"))
    assert joint_stage.transcribe("mai2", source, cache_root=tmp_path / "a", **args)[1] == {"via": "vercel"}
    (tmp_path / "b" / "mai2").mkdir(parents=True)
    (tmp_path / "b" / "mai2" / "identity.json").write_text(json.dumps(
        {"audio": audio_fingerprint(source), "via": "azure", "model": "mai-transcribe-2"}), encoding="utf-8")
    assert joint_stage.transcribe("mai2", source, cache_root=tmp_path / "b", **args)[1] == {
        "via": "azure", "model": "mai-transcribe-2"}


def test_qwen_gets_a_qwen_audio_3_0_fallback_with_its_own_refusals_and_no_second_estimate(tmp_path, monkeypatch):
    from nonoka_x.transcription.engines import qwen

    got = {}
    monkeypatch.setattr(qwen, "transcribe", lambda source, **kw: got.update(kw) or "t")
    assert joint_stage.transcribe("qwen-asr", tmp_path / "a.wav", cache_root=tmp_path, language="ja", duration=60.0,
                                  repair="on", aligner=None, speech=SpeechSpans(tmp_path / "a.wav", []),
                                  voiceprints=None, uploads=joint_stage.Uploads("qwen-asr"))[0] == "t"
    caller, fallback = got["caller"], got["fallback"]
    assert (caller.model, fallback.model) == (qwen.MODEL, qwen.FALLBACK_MODEL)
    assert caller.refused is qwen.REFUSED and fallback.refused is qwen.FALLBACK_REFUSED
    estimates = []
    monkeypatch.setattr(qwen, "say_estimate", lambda *a: estimates.append(a))
    fallback.on_first()
    caller.on_first()
    assert estimates == [(60.0, "on")]  # only the 3.1 caller says the bill


@pytest.mark.parametrize("overlap_cue", [True, False])
def test_a_joint_task_joins_one_person_around_an_interjection(cloud_source, tmp_path, monkeypatch,
                                                               overlap_cue):
    """On a word backend's own lines, as on the aligner's: the cue records its pieces, beside the transcript."""
    source, _ = cloud_source
    words = [Unit(0.5, 0.9, "そう", "A"), Unit(0.95, 1.4, "なんだ", "A"), Unit(1.45, 2.0, "けど", "A"),
             Unit(2.05, 2.35, "うん", "B"), Unit(2.4, 2.9, "それで", "A"), Unit(2.95, 3.4, "ね", "A")]
    monkeypatch.setattr(joint_stage, "transcribe", lambda backend, *a, **k: (
        Transcript(backend, "fake-model", 8.0, "word", turns_from_units(words)), {}))
    document = run_joint(source, "scribe", tmp_path, language="ja", overlap_cue=overlap_cue)
    lines = document["lines"]
    assert document["metadata"]["overlap_cues"] == int(overlap_cue)
    if not overlap_cue:
        assert [x["speaker"] for x in lines] == ["A", "B", "A"] and "voices" not in document["metadata"]
        return
    assert [x["speaker"] for x in lines] == ["A", "B"] and lines[0]["text"] == "そうなんだけどそれでね"
    marks = json.loads((tmp_path / "task" / document["metadata"]["voices"]).read_text(encoding="utf-8"))["marks"]
    pieces = marks["0"][L.CUE_PIECES]
    assert [(p["word"], p["speaker"]) for p in pieces] == [(0, "A"), (3, "A")] and pieces[1]["end"] == lines[0]["end"]


def test_a_gemini_tasks_record_carries_the_word_timing_and_the_aligners_error(tmp_path, monkeypatch):
    """Telemetry reads how Gemini's words were timed from the record: the transcript's last timing entry."""
    from nonoka_x.transcription import audio as ffmpeg

    source = tmp_path / "talk.wav"
    source.write_bytes(b"RIFF")
    monkeypatch.setattr(ffmpeg, "decode_pcm16k", lambda src, **_: bytes(40 * 16000 * 2))
    monkeypatch.setattr(ffmpeg, "probe_media_duration", lambda src: 40.0)
    monkeypatch.setattr(T, "frame_probabilities", lambda pcm, tail=False: np.full(len(pcm) // T.HOP, 0.9, np.float32))
    monkeypatch.setattr(sbd, "loaded", lambda: None)
    units = [Unit(2.0, 3.0, "hello", "spk:0"), Unit(3.0, 4.0, "there.", "spk:0")]
    log = [{"repair": "retimed", "turns": 1, "aligned": 0}, {"timing": "S5b", "aligner_error": "no model"}]
    monkeypatch.setattr(joint_stage, "transcribe", lambda backend, *a, **k: (
        Transcript(backend, "gemini-transcribe-1", 40.0, "word", turns_from_units(units), log), {}))
    everything_installed(monkeypatch)
    record = run_joint(source, "gemini-transcribe", tmp_path, language="en")["metadata"]
    assert (record["timing"], record["aligner_error"]) == ("S5b", "no model")
