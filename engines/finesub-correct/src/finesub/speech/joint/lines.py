"""The one name the speaker judge takes from FineSub's `speech/joint/lines.py` (local change 0014)."""

from __future__ import annotations

#: A joined cue's weighted characters at most, at `--split-length-scale` 1: the judge's merge step refuses to join
#: two rows past it. Copied from FineSub 0.9.0; the line building itself is Nonoka's (`transcription/lines.py`).
CUE_CHARS = 28.0
