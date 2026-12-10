"""`timeline.closed_ends`: FineSub's SRT timeline pass for subtitles no correction engine wrote."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from nonoka_x.projector import close_raw_gaps
from nonoka_x.transcription.model import TranscriptDocument, TranscriptLine
from nonoka_x.transcription.srt import render_srt
from nonoka_x.transcription.timeline import closed_ends


class ClosedEndsTest(unittest.TestCase):
    def assertEnds(self, got, want) -> None:
        self.assertEqual(len(got), len(want))
        for a, b in zip(got, want):
            self.assertAlmostEqual(a, b, places=6)

    def test_pad_then_close_a_short_gap(self) -> None:
        # 1.0 -> 1.3 padded, 0.2 s left to 1.5: closed; 3.0 -> 3.3, 1.7 s left: kept
        spans = [(0.0, 1.0, None), (1.5, 3.0, None), (5.0, 6.0, None)]
        self.assertEnds(closed_ends(spans, audio_end=10.0), [1.5, 3.3, 6.3])

    def test_pad_stops_at_the_next_start_and_the_audio_end(self) -> None:
        spans = [(0.0, 1.0, None), (1.1, 2.0, None)]
        self.assertEnds(closed_ends(spans, audio_end=2.1), [1.1, 2.1])

    def test_a_gap_of_the_threshold_or_more_stays(self) -> None:
        spans = [(0.0, 1.0, None), (1.7, 2.0, None)]  # 0.4 s left after the pad
        self.assertEnds(closed_ends(spans, audio_end=9.0), [1.3, 2.3])

    def test_never_shortens_an_overlap(self) -> None:
        spans = [(0.0, 2.0, None), (1.0, 3.0, None)]
        self.assertEnds(closed_ends(spans, audio_end=9.0), [2.0, 3.3])

    def test_another_speaker_bounds_without_new_overlap(self) -> None:
        # a's next own start is 4.0, but b starts at 1.2: a stops there
        spans = [(0.0, 1.0, "a"), (1.2, 2.0, "b"), (4.0, 5.0, "a")]
        self.assertEnds(closed_ends(spans, audio_end=9.0), [1.2, 2.3, 5.3])


class WiringTest(unittest.TestCase):
    def test_projection_closes_raw_gaps(self) -> None:
        subs = [{"t0": 0.0, "t1": 1.0, "ja": "a"}, {"t0": 1.5, "t1": 2.0, "ja": "b"}]
        out = close_raw_gaps(subs, duration=2.1)
        self.assertEqual([s["t1"] for s in out], [1.5, 2.1])

    def test_core_raw_srt_closes_gaps(self) -> None:
        document = TranscriptDocument(engine="x", language="ja", duration=5.0, lines=(
            TranscriptLine(id="1", start=0.0, end=1.0, text="a"),
            TranscriptLine(id="2", start=1.2, end=1.3, text="  "),
            TranscriptLine(id="3", start=1.5, end=2.0, text="b"),
        ))
        self.assertEqual(render_srt(document), "1\n00:00:00,000 --> 00:00:01,500\na\n\n"
                                               "2\n00:00:01,500 --> 00:00:02,300\nb\n")


if __name__ == "__main__":
    unittest.main()
