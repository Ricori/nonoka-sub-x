"""The speaker judge's merge gate runs in the correction package.

`judgments._Merging.gate` imports `finesub.speech.joint.relink` lazily, on the first file-wide merge vote. The
correction package's `speech/joint/` is Nonoka's shim (LOCAL_CHANGES 0014) and once lacked `relink.py`, so every
task that reached a merge failed with `ModuleNotFoundError: No module named 'finesub.speech.joint.relink'`. No test
reached the gate, so it shipped.
"""

from __future__ import annotations

import unittest
from collections import Counter

from finesub.speech.diarization.judgments import _Merging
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
