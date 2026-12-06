"""`cuts` (FineSub 0.7.2's cut rule): with no pauses every cut is its nominal point, the fixed cuts of before."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from nonoka_x.transcription import cuts  # noqa: E402


def fixed(lo: float, hi: float, size: float, overlap: float) -> list[tuple[float, float]]:
    """The fixed windows the engines cut before 0.7.2."""
    out, start = [], lo
    while True:
        end = min(hi, start + size)
        out.append((start, end))
        if end >= hi:
            return out
        start = end - overlap


def test_without_pauses_the_windows_are_the_fixed_ones() -> None:
    for total, size in ((2100.0, 1800.0), (1500.0, 540.0), (4000.0, 3600.0), (500.0, 540.0), (9000.0, 7140.0)):
        assert cuts.windows(0.0, total, size, ()) == fixed(0.0, total, size, 60.0)


def test_a_cut_goes_to_the_best_pause_and_a_cached_window_wins() -> None:
    pauses = [(500.0, 0.3), (520.0, 2.5), (539.0, 0.4)]
    assert cuts.end_before(540.0, pauses) == 520.0  # long enough at its depth; the short near one is not
    assert cuts.end_before(540.0, pauses, breaks=[(538.8, 539.2)]) == 539.0  # the model breaks there too
    assert cuts.end_before(540.0, []) == 540.0
    (span, last) = cuts.window(0.0, 2000.0, 540.0, pauses, known=[(0.0, 530.0)])
    assert span == (0.0, 530.0) and not last


def test_a_pad_goes_out_to_a_pause_but_never_in() -> None:
    assert cuts.padded(100.0, 110.0, 10.0, [], 1000.0) == (90.0, 120.0)
    assert cuts.padded(100.0, 110.0, 10.0, [(86.0, 1.0), (123.0, 1.0)], 1000.0) == (86.0, 123.0)
    assert cuts.padded(5.0, 990.0, 10.0, [], 1000.0) == (0.0, 1000.0)


def test_pauses_and_breaks_are_read_from_spans_and_words() -> None:
    assert cuts.pauses_of([(0.0, 1.0), (2.0, 3.0), (2.5, 4.0)]) == [(1.5, 1.0)]
    words = [{"text": "はい。", "start": 0.0, "end": 0.5, "speaker": "a"},
             {"text": "そう", "start": 1.0, "end": 1.4, "speaker": "a"},
             {"text": "だ", "start": 1.4, "end": 1.6, "speaker": "b"}]
    assert cuts.word_breaks(words) == [(0.5, 1.0), (1.4, 1.4)]  # a mark, then a change of speaker
    assert cuts.segment_breaks([{"start": 0.0, "end": 2.0}, {"start": 1.0, "end": 3.0}, {"start": 4.0, "end": 5.0}]) \
        == [(3.0, 4.0)]
