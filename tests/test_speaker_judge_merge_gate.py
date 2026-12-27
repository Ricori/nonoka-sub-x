"""The speaker judge's merge gate runs in the correction package.

`judgments._Merging.gate` imports `finesub.speech.joint.relink` lazily, on the first file-wide merge vote. The
correction package's `speech/joint/` is Nonoka's shim (LOCAL_CHANGES 0014) and once lacked `relink.py`, so every
task that reached a merge failed with `ModuleNotFoundError: No module named 'finesub.speech.joint.relink'`. No test
reached the gate, so it shipped.
"""

from __future__ import annotations

import unittest
from collections import Counter

from finesub.speech.diarization.judgments import Judgments, _Merging
from finesub.speech.diarization.product import merged_text, product
from finesub.speech.joint import voices


def _merging(*, spans, support=None, against=None, cos=None) -> _Merging:
    return _Merging(
        labels={0: "A", 1: "B"},
        known={0, 1},
        talk={track: sum(end - start for start, end in spans[track]) for track in (0, 1)},
        spans=spans,
        support=Counter(support or {}),
        against=Counter(against or {}),
        how={},
        refused=[],
        cos=cos or (lambda a, b: None),
    )


class LineMergeTest(unittest.TestCase):
    def test_merge_text_matches_transcription_spacing(self) -> None:
        from nonoka_x.transcription.lines import spaced

        for left, right in [("What?", "I"), ("你好", "世界"), ("はい", "です"), ("café", "2"),
                            ("the", "****"), ("＊＊", "word"), ("*", "word"), ("...", "OK"), ("", "OK")]:
            with self.subTest(left=left, right=right):
                expected = left + (" " if spaced(left, right) else "") + right
                self.assertEqual(merged_text([left, right]), expected)

    def test_merge_updates_word_spacing_and_text_together(self) -> None:
        rows = [
            {"id": key, "text": text, "start": i, "end": i + 1,
             "words": [{"word": text, "start": i, "end": i + 1, "space_before": False}]}
            for i, (key, text) in enumerate([("a", "What?"), ("b", "I")])
        ]
        result = product(rows, Judgments(moved={}, line_merges=(("a", "b"),)))
        line, = result.lines
        self.assertEqual(line.row["text"], "What? I")
        self.assertTrue(line.row["words"][1]["space_before"])
        self.assertFalse(rows[1]["words"][0]["space_before"])


class MergeGateTest(unittest.TestCase):
    def test_passes_a_pair_that_never_talks_at_once(self) -> None:
        merging = _merging(spans={0: [(0.0, 10.0)], 1: [(20.0, 30.0)]}, support={(0, 1): 2})
        self.assertIsNone(merging.gate(0, 1))

    def test_refuses_a_pair_that_talks_at_once(self) -> None:
        merging = _merging(spans={0: [(0.0, 10.0)], 1: [(5.0, 15.0)]}, support={(0, 1): 2})
        self.assertEqual(merging.gate(1, 0), "overlap")

    def test_refuses_a_disputed_pair(self) -> None:
        merging = _merging(spans={0: [(0.0, 10.0)], 1: [(20.0, 30.0)]}, support={(0, 1): 1}, against={(0, 1): 2})
        self.assertEqual(merging.gate(0, 1), "disputed")

    def test_refuses_unlike_voices(self) -> None:
        merging = _merging(spans={0: [(0.0, 10.0)], 1: [(20.0, 30.0)]}, support={(0, 1): 2},
                           cos=lambda a, b: voices.FLOOR - 0.1)
        self.assertEqual(merging.gate(0, 1), "voice")

    def test_voices_reads_relinks_constants(self) -> None:
        from finesub.speech.joint import relink

        self.assertEqual((voices.WEIGHT_CAP, voices.MIN_LABEL, voices.MERGE_OVERLAP),
                         (relink.WEIGHT_CAP, relink.MIN_LABEL, relink.MERGE_OVERLAP))


if __name__ == "__main__":
    unittest.main()
