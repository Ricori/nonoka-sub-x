"""The constants the speaker judge takes from FineSub's `speech/joint/relink.py` (local change 0014).

`speech/diarization/judgments.py` (locked) reads `MERGE_OVERLAP` from here for its merge gate; `voices.py` reads all
three. Copied from FineSub 0.7.2; the voiceprint code itself moved to Nonoka (`transcription/enhance/relink.py`).
"""

from __future__ import annotations

#: A label's clean seconds count for its voiceprint up to this
WEIGHT_CAP = 10.0
#: A label with fewer clean seconds than this has no voiceprint
MIN_LABEL = 3.0
#: Two labels that talk at once for more than this share of the shorter one's talk are never one person
MERGE_OVERLAP = 0.1
