"""How alike a cloud task's speaker labels sound: each `line_speaker` label's voiceprint, compared pairwise.

The speaker judge shows the close pairs as a hint, in its backend's tiers (`TIERS`), and its file-wide merges pass
a gate on them (`docs/llm_harness_behavior/speaker-judge-cloud.md`「云端整份合并」). Made the first time the judge needs it, not by the joint stage: a run that
stops at the raw subtitles never reads it, and a task resumed from before it existed gets it too. Written beside the
stable as `<stem>-joint-voices.json`, keyed on the rows and their labels (`identity`); made again only when gone,
unreadable or made for other rows or another assignment of labels. It holds the tiers it was made with, so a
resumed task shows what it first showed.

The voiceprints are `relink`'s, per label over its lines (a line's 15 s middle at most, its frames that another line
overlaps masked, weighted by clean seconds; a label with under `relink.MIN_LABEL` clean seconds has none). The
overlap share is how long two labels talk at once over the shorter one's talk -- one person does not talk over
themselves, so `relink.MERGE_OVERLAP` of it rules a pair out whatever the voices say.

Version 3 (experiment v23, 2026-11-23) also keeps each label's voiceprint and each row's (its vector and clean
seconds, in the stable's row order; None for a row with no label or too short to embed), so that any set of rows --
a piece of a track the judge cut, a track it opened -- has a voiceprint of its own without decoding the audio again
(`piece`): the rows' prints weighted as `relink.centroids` weighs them. A label's print is its rows' (`compare`).

Local change 0014: this package computes no voiceprints (it has no numpy or torch), so `ensure` never decodes audio.
Nonoka's transcription compares the labels where the source is decoded (`nonoka_x.transcription.voices`), and the
adapter leaves its comparison beside the stable (`attached_path`): `ensure` adds the tiers and the key. Without one it
writes a comparison without cosines. The vector math is plain Python.
"""

from __future__ import annotations

import hashlib
import itertools
import json
import math
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Sequence

from . import GEMINI_35T, GEMINI_TRANSCRIBE, MAI2, MOSS_DIAR_ALIGNER, MOSS_LOCAL, MOSS_PRO, QWEN, SCRIBE
from .model import UNKNOWN_SPEAKER
from .relink import MERGE_OVERLAP, MIN_LABEL, WEIGHT_CAP

VOICES_SUFFIX = "-joint-voices.json"
#: What the transcription compared, as the adapter leaves it: `{"labels": [each row's label], "comparison": {...}}`.
ATTACHED_SUFFIX = "-attached-voices.json"
VERSION = 3
#: Decimals a stored voiceprint keeps
DIGITS = 4
#: The judge's tiers per backend, (高 from, 中 from or None: no 中): a pair at or above 高 is shown as 高, at or
#: above 中 as 中; lower pairs are not shown. Set per backend by how often its labels' merges joined two people on
#: real seams -- about 10% at most for 高, 35% for 中 (owner 2026-11-21, `docs/joint-asr.md`「设计取舍」). The MOSS
#: backends and Qwen merge 0.9 and above before the judge (`relink.MERGE_THETA`): what their 高 shows at 0.9 and
#: above are the pairs that merge leaves (they talk over each other). MOSS Pro's are set as local MOSS's, unmeasured.
#: The forced decode's (`moss-diarization-aligner`) and Qwen's were measured on their own seams
#: (2026-12-05): the forced decode's merges were all right from 0.80 up (117), 0.70-0.80 joined two people 7 times
#: in 16; Qwen's 0.75-0.9 joined two people 15 times in 50. Gemini Transcribe 1 merges its windows' labels from 0.92
#: (`gemini_transcribe.MERGE_THETA`): its tiers were measured offline (2026-12-15) on the pairs a judge would be shown
#: after that merge (`compare`, 540 s windows, two people judged by the reference's speakers): 0.85 and above 12% two
#: people (49 pairs), 0.75 and above 28% (99), 0.70 and above 37%.
TIERS = {MOSS_LOCAL: (0.75, None), MOSS_PRO: (0.75, None), MOSS_DIAR_ALIGNER: (0.80, None), MAI2: (0.90, 0.75),
         GEMINI_TRANSCRIBE: (0.85, 0.75), SCRIBE: (0.80, None), QWEN: (0.90, 0.75),
         # upstream dropped the backend; Nonoka's tasks made by it before 0.9.8 keep the tiers they had
         GEMINI_35T: (0.95, 0.75)}
#: Below this the merge gate refuses a pair whose labels both have a voiceprint (offline 2026-11-16: one person's
#: labels compared 0.66-0.99, so the floor sits under that, where a short label's print is still believed).
FLOOR = 0.5


def voices_path(stable_json: str | Path) -> Path:
    stable = Path(stable_json)
    return stable.with_name(f"{stable.name.removesuffix('.json').removesuffix('-stable')}{VOICES_SUFFIX}")


def attached_path(stable_json: str | Path) -> Path:
    path = voices_path(stable_json)
    return path.with_name(path.name.removesuffix(VOICES_SUFFIX) + ATTACHED_SUFFIX)


def attached(stable_json: str | Path, segments: Sequence[Mapping[str, Any]]) -> dict[str, Any] | None:
    """The transcription's comparison (`compare`'s shape), when it was made for these rows' labels, else None."""
    try:
        payload = json.loads(attached_path(stable_json).read_text(encoding="utf-8"))
        found = payload["comparison"]
        made_for = [str(label or "") for label in payload["labels"]]
        whole = {name: found[name] for name in ("labels", "pairs", "rows")}
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if made_for != [str(segment.get("line_speaker") or "") for segment in segments] or len(whole["rows"]) != len(segments):
        return None
    return whole


def compare(lines: Sequence[Mapping[str, Any]], pcm=None, embed: Any = None) -> dict[str, Any]:
    """`{"labels": {label: {"talk", "printed", "vector"?}}, "pairs": [{"a", "b", "cos", "overlap"}], "rows": [...]}`
    for the labelled lines (`start`, `end`, `line_speaker`; `unknown` is no one). `pcm` is the source's int16 PCM at
    `relink.SR`; `cos` is None when either label has no voiceprint, and for every pair without `pcm` and `embed`.
    `rows` holds each line's print (`row_prints`), all None without them."""
    segs = [{"start": float(line["start"]), "end": float(line["end"]), "speaker": str(line["line_speaker"])}
            if line.get("line_speaker") not in (None, UNKNOWN_SPEAKER) and float(line["end"]) > float(line["start"])
            else None for line in lines]
    labelled = [seg for seg in segs if seg is not None]
    talk: dict[str, float] = {}
    spans: dict[str, list[tuple[float, float]]] = {}
    for s in labelled:
        talk[s["speaker"]] = talk.get(s["speaker"], 0.0) + s["end"] - s["start"]
        spans.setdefault(s["speaker"], []).append((s["start"], s["end"]))
    if labelled and embed is not None:
        raise NotImplementedError("Nonoka computes no voiceprints (local change 0014)")
    prints, cents = None, {}
    pairs = []
    for a, b in itertools.combinations(sorted(talk), 2):
        both = overlap_seconds(spans[a], spans[b])
        cos = cosine(cents[a], cents[b]) if a in cents and b in cents else None
        pairs.append({"a": a, "b": b, "cos": cos, "overlap": round(both / max(1e-9, min(talk[a], talk[b])), 3)})
    return {"labels": {label: {"talk": round(talk[label], 1), "printed": label in cents,
                               **({"vector": _stored(cents[label])} if label in cents else {})}
                       for label in sorted(talk)},
            "pairs": pairs, "rows": _rows(segs, labelled, prints)}


def _rows(segs: Sequence[dict | None], labelled: Sequence[dict], prints: Any
          ) -> list[dict[str, Any] | None]:
    out: list[dict[str, Any] | None] = []
    for seg in segs:
        got = prints.of(seg, labelled) if prints is not None and seg is not None else None
        out.append(None if got is None else {"vector": _stored(got[0]), "seconds": round(got[1], 2)})
    return out


def _stored(vector) -> list[float]:
    return [round(float(x), DIGITS) for x in vector]


def label_print(voices: Mapping[str, Any] | None, label: str):
    """A label's stored voiceprint (unit length), None when it has none."""
    vector = (((voices or {}).get("labels") or {}).get(label) or {}).get("vector")
    return None if vector is None else _unit([float(x) for x in vector])


def piece(voices: Mapping[str, Any] | None, indices: Iterable[int]):
    """The voiceprint of a set of rows (indices into the stable's rows): their prints weighted by clean seconds
    (capped at `relink.WEIGHT_CAP`), as `relink.centroids` weighs a label's; None under `relink.MIN_LABEL` clean
    seconds, or without stored rows."""
    rows = (voices or {}).get("rows") or []
    total, weight = None, 0.0
    for index in indices:
        got = rows[index] if 0 <= index < len(rows) else None
        if got is None:
            continue
        w = min(float(got["seconds"]), WEIGHT_CAP)
        vector = [float(x) * w for x in got["vector"]]
        total = vector if total is None else [x + y for x, y in zip(total, vector)]
        weight += w
    return None if total is None or weight < MIN_LABEL else _unit(total)


def _unit(vector: Sequence[float]) -> list[float] | None:
    norm = math.sqrt(sum(x * x for x in vector))
    return [x / norm for x in vector] if norm > 0 else None


def cosine(a, b) -> float | None:
    """Two voiceprints' cosine (both unit length), None when either is missing."""
    return None if a is None or b is None else round(sum(x * y for x, y in zip(a, b)), 3)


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


def identity(segments: Sequence[Mapping[str, Any]]) -> str:
    """What a comparison was made for: the rows (`judgments.rows_hash`, which leaves the speakers out) and each row's
    label -- the same rows labelled again sound different per label."""
    from ..diarization.judgments import rows_hash

    labels = json.dumps([str(segment.get("line_speaker") or "") for segment in segments], ensure_ascii=False)
    return f"{rows_hash(segments)}:{hashlib.sha256(labels.encode('utf-8')).hexdigest()[:16]}"


def read(stable_json: str | Path, segments: Sequence[Mapping[str, Any]]) -> dict[str, Any] | None:
    """The stored comparison when it was made for these rows and labels (`identity`), else None."""
    key = identity(segments)
    path = voices_path(stable_json)
    try:
        payload = json.loads(path.read_text(encoding="utf-8")) if path.exists() else None
    except (OSError, ValueError):
        return None
    if isinstance(payload, dict) and payload.get("version") == VERSION and payload.get("key") == key:
        return payload
    return None


def ensure(stable_json: str | Path, audio: str | Path | None, *, warn: Callable[[str], None],
           voiceprints: Any = None) -> dict[str, Any]:
    """The comparison for this stable: the stored one, else the transcription's (`attached`), else written without
    cosines (`unavailable`): the judge gets no voice hints then and its merges no voice gate; the overlap shares still
    rule out two labels that talk at once. Written so that a resumed task reads what it first read. No warning: a
    transcription without the voiceprint model said so in its own log."""
    from ...subtitles.stable_rows import read_rows

    segments = read_rows(stable_json)
    stored = read(stable_json, segments)
    if stored is not None:
        return stored
    backend = recorded_backend(json.loads(Path(stable_json).read_text(encoding="utf-8")))
    high, mid = TIERS.get(backend or "", TIERS[MAI2])
    payload = {"version": VERSION, "key": identity(segments), "tiers": {"high": high, "mid": mid},
               **(attached(stable_json, segments) or {"unavailable": "这次转写没有比较声纹", **compare(segments)})}
    voices_path(stable_json).write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    return payload


def recorded_backend(payload: Mapping[str, Any]) -> str | None:
    """The joint backend a stable payload records (`speech/joint/stage.recorded_backend`), else None."""
    record = (payload.get("metadata") or {}).get("joint_asr")
    return record.get("backend") if isinstance(record, Mapping) else None


def pairs(voices: Mapping[str, Any] | None) -> Callable[[str, str], Mapping[str, Any] | None]:
    """A lookup of the stored pair of two labels, either order; None when not compared."""
    index = {frozenset((pair["a"], pair["b"])): pair for pair in (voices or {}).get("pairs") or ()}
    return lambda a, b: index.get(frozenset((a, b)))


def tier(pair: Mapping[str, Any] | None, tiers: Mapping[str, float | None]) -> str | None:
    """`high`, `mid` or None (not shown): by the cosine against `tiers` (a comparison's, `TIERS`), never for two
    labels that talk at once."""
    if pair is None or pair.get("cos") is None or pair["overlap"] > MERGE_OVERLAP:
        return None
    if pair["cos"] >= tiers["high"]:
        return "high"
    return "mid" if tiers["mid"] is not None and pair["cos"] >= tiers["mid"] else None

