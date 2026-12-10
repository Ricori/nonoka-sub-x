"""The timeline pass FineSub gives its SRTs (`subtitles/postprocess._postprocess_duration`), for subtitles no
correction engine wrote: each end padded, then a gap shorter than `FLASH_GAP` to the next start closed."""

from __future__ import annotations

from bisect import bisect_left
from typing import Hashable, Sequence

#: FineSub's `[postprocess]` defaults (`end_extend_seconds`, `flash_gap_seconds`).
END_PAD = 0.3
FLASH_GAP = 0.3


def _caps(spans: Sequence[tuple[float, float, Hashable]]) -> list[float | None]:
    """How far each end may grow: the next start of its own key, and the earliest start at or after its end."""

    order = sorted(range(len(spans)), key=lambda i: (spans[i][0], i))
    caps: list[float | None] = [None] * len(spans)
    last: dict[Hashable, int] = {}
    for i in order:
        key = spans[i][2]
        if key in last:
            caps[last[key]] = spans[i][0]
        last[key] = i
    starts = [(spans[i][0], i) for i in order]
    for i, (_, end, _) in enumerate(spans):
        at = bisect_left(starts, (end, -1))
        while at < len(starts) and starts[at][1] == i:  # a zero-length span is not its own bound
            at += 1
        if at < len(starts):
            clear = starts[at][0]
            caps[i] = clear if caps[i] is None else min(caps[i], clear)
    return caps


def closed_ends(spans: Sequence[tuple[float, float, Hashable]], *, audio_end: float | None = None,
                pad: float = END_PAD, flash_gap: float = FLASH_GAP) -> list[float]:
    """New ends for `(start, end, key)` spans (key: the speaker, None for none). Ends only grow, never past
    the next start (`_caps`) or `audio_end`."""

    def ceiling(cap: float | None) -> float | None:
        bounds = [b for b in (cap, audio_end) if b is not None]
        return min(bounds) if bounds else None

    ends = []
    for (start, end, _), cap in zip(spans, _caps(spans)):
        top = ceiling(cap)
        ends.append(max(end, end + pad if top is None else min(end + pad, top)))
    padded = [(start, end, key) for (start, _, key), end in zip(spans, ends)]
    out = []
    for (start, end, _), cap in zip(padded, _caps(padded)):
        if cap is not None and 0.0 < cap - end < flash_gap:
            end = max(end, ceiling(cap))
        out.append(round(end, 6))  # float noise only (2.3000000000000003)
    return out


__all__ = ["END_PAD", "FLASH_GAP", "closed_ends"]
