"""Line length and word spacing for the speaker judge (local change 0014)."""

from __future__ import annotations

import re
import unicodedata

from ...text import MASK_CHARS

#: A joined cue's weighted characters at most, at `--split-length-scale` 1: the judge's merge step refuses to join
#: two rows past it. Copied from FineSub 0.9.0; the line building itself is Nonoka's (`transcription/lines.py`).
CUE_CHARS = 28.0

_LATIN = re.compile(r"[0-9A-Za-zÀ-ɏ]")
_MASK_LETTERS = str.maketrans({ch: "x" for ch in MASK_CHARS})


def _as_latin(text: str) -> str:
    """Treat a masked word as Latin, but leave a single masked character alone."""
    if sum(ch in MASK_CHARS for ch in text) > 1 and all(unicodedata.category(ch)[0] == "P" for ch in text):
        return text.translate(_MASK_LETTERS)
    return text


def spaced(prev: str, word: str) -> bool:
    """Match nonoka_x.transcription.lines.spaced in the standalone correction engine."""
    prev, word = _as_latin(prev), _as_latin(word)
    core = prev.rstrip("".join(ch for ch in prev if unicodedata.category(ch)[0] in "PS"))
    return bool(core and word and _LATIN.match(core[-1]) and _LATIN.match(word[0]))
