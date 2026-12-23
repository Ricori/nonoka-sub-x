"""How alike a transcript's speaker labels sound: each `line_speaker` label's voiceprint, compared pairwise.

FineSub's speaker judge shows the close pairs as a hint and passes its file-wide merges through a gate on them
(FineSub 0.9.0, `speech/joint/voices.py`). There the judge's stage computes them; here the correction package has no
torch, so `joint.attach_voices` computes them where the source is still decoded and writes them beside
`transcript.json`. The correction reads the file back (`finesub_correct.engine`), with its own tiers.

The voiceprints are `relink`'s, per label over its lines (a line's 15 s middle at most, its frames that another line
overlaps masked, weighted by clean seconds; a label with under `relink.MIN_LABEL` clean seconds has none). The
overlap share is how long two labels talk at once over the shorter one's talk -- one person does not talk over
themselves, so `relink.MERGE_OVERLAP` of it rules a pair out whatever the voices say. Each row's print is kept too (its
vector and clean seconds, in the lines' order; None for a row with no label or too short to embed), so any set of rows
has a voiceprint of its own without decoding the audio again.
"""

from __future__ import annotations

import hashlib
import itertools
import json
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

from .enhance import relink
from .units import UNKNOWN_SPEAKER

#: The file beside `transcript.json`; the transcript's metadata records its name (`voices`).
FILENAME = "transcript-voices.json"
VERSION = 1
#: Decimals a stored voiceprint keeps
DIGITS = 4


def identity(lines: Sequence[Mapping[str, Any]]) -> str:
    """What a comparison was made for: every line's times and label."""
    rows = [[float(line["start"]), float(line["end"]), str(line.get("line_speaker") or "")] for line in lines]
    return hashlib.sha256(json.dumps(rows, ensure_ascii=False).encode("utf-8")).hexdigest()


def read(path: str | Path) -> dict[str, Any] | None:
    try:
        payload = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return payload if isinstance(payload, dict) and payload.get("version") == VERSION else None


def compare(lines: Sequence[Mapping[str, Any]], pcm=None, embed: relink.Embed | None = None) -> dict[str, Any]:
    """`{"labels": {label: {"talk", "printed", "vector"?}}, "pairs": [{"a", "b", "cos", "overlap"}], "rows": [...]}`
    for the labelled lines (`start`, `end`, `line_speaker`; `unknown` is no one). `pcm` is the source's int16 PCM at
    `relink.SR`; `cos` is None when either label has no voiceprint, and for every pair without `pcm` and `embed`.
    `rows` holds each line's print, all None without them."""
    segs = [{"start": float(line["start"]), "end": float(line["end"]), "speaker": str(line["line_speaker"])}
            if line.get("line_speaker") not in (None, UNKNOWN_SPEAKER) and float(line["end"]) > float(line["start"])
            else None for line in lines]
    labelled = [seg for seg in segs if seg is not None]
    talk: dict[str, float] = {}
    spans: dict[str, list[tuple[float, float]]] = {}
    for s in labelled:
        talk[s["speaker"]] = talk.get(s["speaker"], 0.0) + s["end"] - s["start"]
        spans.setdefault(s["speaker"], []).append((s["start"], s["end"]))
    prints = relink.Prints(pcm, embed) if labelled and embed is not None else None
    cents = relink.centroids(labelled, labelled, prints) if prints is not None else {}
    pairs = []
    for a, b in itertools.combinations(sorted(talk), 2):
        both = overlap_seconds(spans[a], spans[b])
        cos = round(float(cents[a] @ cents[b]), 3) if a in cents and b in cents else None
        pairs.append({"a": a, "b": b, "cos": cos, "overlap": round(both / max(1e-9, min(talk[a], talk[b])), 3)})
    return {"labels": {label: {"talk": round(talk[label], 1), "printed": label in cents,
                               **({"vector": _stored(cents[label])} if label in cents else {})}
                       for label in sorted(talk)},
            "pairs": pairs, "rows": _rows(segs, labelled, prints)}


def _rows(segs: Sequence[dict | None], labelled: Sequence[dict], prints: relink.Prints | None
          ) -> list[dict[str, Any] | None]:
    out: list[dict[str, Any] | None] = []
    for seg in segs:
        got = prints.of(seg, labelled) if prints is not None and seg is not None else None
        out.append(None if got is None else {"vector": _stored(got[0]), "seconds": round(got[1], 2)})
    return out


def _stored(vector) -> list[float]:
    return [round(float(x), DIGITS) for x in vector]


def overlap_seconds(a: Iterable[tuple[float, float]], b: Iterable[tuple[float, float]]) -> float:
    """How long spans `a` and spans `b` run at once, each span pair's overlap summed (as a double loop would), in
    one sweep over both sorted."""
    a, b = sorted(a), sorted(b)
    total, start = 0.0, 0
    for s1, e1 in a:
        while start < len(b) and b[start][1] <= s1:  # ends before this span and every later one starts
            start += 1
        for s2, e2 in b[start:]:
            if s2 >= e1:
                break
            total += max(0.0, min(e1, e2) - max(s1, s2))
    return total
