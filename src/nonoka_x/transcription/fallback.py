"""The fallback engine (`options["fallback"]`): another engine for the stretches MOSS Pro or Qwen kept writing in the wrong script (`wrongscript`).

The stretch is cut out as a recording of its own and transcribed as one: the fallback's own windows, repairs and
quota rules apply. Its words, each with a time and a speaker, are put together into sentences, one a segment, which is what the
engine asked first gives; times inside them come later, from the forced aligner or Silero, as for every segment.
Only the word backends: MOSS and Qwen take no language either and would fail alike.
"""

from __future__ import annotations

import tempfile
import wave
from pathlib import Path
from typing import TYPE_CHECKING, Callable, Sequence

from .engines import FALLBACK_BACKENDS, resolve_backend
from . import lines
from .enhance import retime
from .cache import fold_tally
from .units import Transcript

if TYPE_CHECKING:
    from .engines.moss_pro import SpeechSpans
    from .wrongscript import Segments

RATE = 16000
#: Its answers' place in the task's cache, one directory a stretch: apart from the first engine's, whose calls are
#: named by the same times.
DIRECTORY = "fallback"


def chosen(value: str | None) -> str | None:
    """The option's value as a backend name; None: none given."""
    if not value:
        return None
    try:
        name = resolve_backend(value)
    except ValueError:
        name = value
    if name not in FALLBACK_BACKENDS:
        raise ValueError(f"the fallback engine must be one of {', '.join(FALLBACK_BACKENDS)} (got {value!r})")
    return name


def filler(transcribe: Callable[..., tuple[Transcript, dict]], *, speech: SpeechSpans, cache_root: Path,
           song: bool) -> Callable[[float, float], Segments]:
    """What the engine hears on [lo, hi] of the source, as segments with the source's times. `transcribe` is
    `joint.transcribe` with the engine and the run's options bound; it is given the stretch as its source. What it
    raises goes on to the caller."""
    from .engines.moss_pro import NoSpeech, SpeechSpans

    def segments(lo: float, hi: float) -> Segments:
        lo, hi = round(lo, 1), round(hi, 1)  # as the first engine's calls are named: a rerun cuts the same samples
        samples = speech.samples(lo, hi)
        root = cache_root / DIRECTORY / f"{lo:.1f}-{hi:.1f}"
        with tempfile.TemporaryDirectory(prefix="nonoka-fallback-") as scratch:
            clip = Path(scratch) / "clip.wav"
            with wave.open(str(clip), "wb") as out:
                out.setnchannels(1)
                out.setsampwidth(2)
                out.setframerate(RATE)
                out.writeframes(samples)
            if speech.available:
                import numpy as np

                heard = SpeechSpans(clip, pcm=np.frombuffer(samples, np.int16), song=song)
            else:
                heard = NoSpeech(clip)
            try:
                transcript, _ = transcribe(clip, cache_root=root, duration=len(samples) / 2 / RATE, speech=heard)
            finally:  # a stretch that failed midway has spent what it sent
                fold_tally(root, cache_root)
        found = [retime.segment(run) for run in sentences([u.as_dict() for u in transcript.units()])]
        return [{**s, "start": min(lo + s["start"], hi), "end": min(lo + s["end"], hi)} for s in found]

    return segments


def sentences(units: Sequence[dict]) -> list[list[dict]]:
    """The words in runs of one speaker, each a sentence: cut after a closing mark, at a pause a line never goes over
    (`lines.SEAM_PAUSE`), where the times jump back, and before `retime.SEG_MAX`. Not at every short pause, as
    `retime.turns` cuts for the aligner: a segment's edge is a line's edge, and people pause inside a word."""
    runs: list[list[dict]] = []
    for unit in units:
        last = runs[-1][-1] if runs else None
        if (last is None or unit.get("speaker") != last.get("speaker") or lines.sentence_closed(last["text"])
                or unit["start"] - last["end"] >= lines.SEAM_PAUSE or unit["start"] < last["start"]
                or unit["end"] - runs[-1][0]["start"] > retime.SEG_MAX):
            runs.append([])
        runs[-1].append(unit)
    return runs
