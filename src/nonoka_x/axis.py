"""Import an existing subtitle axis: the user's timeline outranks the engine's.

Four shapes arrive here; the frontend's `assAxis.ts` decides which one a file is
and lets the user overrule that call. They take three different routes:

  empty   -- timings only. FineSub has no way to be handed a timeline up front
             (there is no such parameter anywhere in `run_pipeline`), so
             recognition runs normally and `conform_to_axis` re-seats the
             finished projection onto these lines afterwards.
  ja      -- source text present, translation missing. The worker hands the
             rows straight to the correction engine's axis run, which skips
             separation, VAD and ASR entirely.
  zh, bi  -- nothing left to compute. `axis_projection` turns the rows straight
             into an EditDocument; no task runs at all.

Speakers ride along on every route: an axis that names who is talking (one ASS
style per person) is better evidence than any diarization model, so those rows
are split into editor tracks rather than re-derived. Only when nothing names
the speakers do the engine's diarization labels decide (`split_diarized_tracks`).
"""

from __future__ import annotations

import json
import re
from bisect import bisect_left
from typing import Any, Callable, Iterable, Mapping, Sequence


AXIS_KINDS = ("empty", "ja", "zh", "bi")

#: An axis is one human's work on one video. The cap exists so a malformed or
#: hostile payload cannot make the sidecar allocate without bound; a 4-hour
#: stream lands around 12k lines, so this leaves an order of magnitude of room.
MAX_AXIS_ROWS = 200_000

#: Two speakers get a track each. Beyond this the styles are almost certainly
#: typesetting rather than people, which is the same call `assAxis.ts` makes.
MAX_SPEAKERS = 10

#: Track id prefixes of the tracks a projection generates, as opposed to the
#: ones a person made in the editor (`t…`). A re-projection replaces these and
#: keeps the rest (`DocumentStore.create`).
AXIS_TRACK_PREFIX = "axis"
DIARIZATION_TRACK_PREFIX = "diar"
#: The lanes unnamed small tracks share, `其他1`, `其他2`, … (FineSub 0.9.0's `subtitles/speaker_styles.py`): a track
#: is small under `SMALL_SECONDS` of talk and under `SMALL_SHARE` of the whole's, and goes to the first lane where
#: every line of it is `LANE_GAP` seconds from the other tracks' there. The editor draws them grey.
LANE = "其他"
SMALL_SECONDS = 20.0
SMALL_SHARE = 0.05
LANE_GAP = 30.0
GENERATED_TRACK_PREFIXES = (AXIS_TRACK_PREFIX, DIARIZATION_TRACK_PREFIX)


class AxisError(ValueError):
    """The axis payload cannot be used without guessing."""


#: An ASS axis row's binding is a handful of fields and line tags; complex vector
#: clips or dense karaoke lines expand in JSON, so allow up to 128 KB per row.
MAX_BIND_CHARS = 131_072
ASS_ENCODINGS = ("utf-8", "utf-16le", "utf-16be", "gbk")
_ASS_SHA_RE = re.compile(r"^[0-9a-f]{16}$")


def _bind(raw: Any, index: int) -> dict[str, Any] | None:
    """Validate where an ASS axis row's result is written back (`opened.ts axisAssBinding`).

    The lane itself is the editor's business and passes through as it came; only its size
    and shape are checked here.
    """

    if raw is None:
        return None
    if not isinstance(raw, Mapping) or raw.get("lang") not in ("ja", "zh") or not isinstance(raw.get("lane"), Mapping):
        raise AxisError(f"axis row {index} has an invalid binding")
    bind = {
        "lang": raw["lang"],
        "lane": dict(raw["lane"]),
        "style": str(raw.get("style") or ""),
        "plain": str(raw.get("plain") or ""),
    }
    if len(json.dumps(bind, ensure_ascii=False)) > MAX_BIND_CHARS:
        raise AxisError(f"axis row {index} has an oversized binding")
    return bind


def _ass_ref(raw: Any) -> dict[str, Any] | None:
    """The ASS file an axis came from, as recorded beside it: never its text (see set_document_axis)."""

    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise AxisError("axis.ass must be an object")
    encoding = str(raw.get("encoding") or "utf-8")
    if encoding not in ASS_ENCODINGS:
        raise AxisError(f"axis.ass.encoding must be one of {', '.join(ASS_ENCODINGS)}")
    passthrough = raw.get("passthrough") or []
    if not isinstance(passthrough, list) or not all(
        isinstance(r, list) and len(r) == 2 and all(isinstance(n, int) and n >= 0 for n in r) for r in passthrough
    ):
        raise AxisError("axis.ass.passthrough must be [first, last] pairs")
    ref = {
        "file": str(raw.get("file") or ""),
        "encoding": encoding,
        "bom": bool(raw.get("bom")),
        "passthrough": passthrough,
        "styles": str(raw.get("styles") or ""),
    }
    sha = str(raw.get("sha") or "")
    if sha:
        if not _ASS_SHA_RE.match(sha):
            raise AxisError("axis.ass.sha is invalid")
        ref["sha"] = sha
    return ref


def normalize_axis(value: Any) -> dict[str, Any] | None:
    """Validate an axis payload from the UI into rows sorted by start time."""

    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise AxisError("axis must be an object")
    kind = str(value.get("kind") or "")
    if kind not in AXIS_KINDS:
        raise AxisError(f"axis.kind must be one of {', '.join(AXIS_KINDS)}")
    raw_rows = value.get("rows")
    if not isinstance(raw_rows, Sequence) or isinstance(raw_rows, (str, bytes)):
        raise AxisError("axis.rows must be a list")
    if not raw_rows:
        raise AxisError("axis.rows is empty")
    if len(raw_rows) > MAX_AXIS_ROWS:
        raise AxisError(f"axis has more than {MAX_AXIS_ROWS} rows")
    rows: list[dict[str, Any]] = []
    for index, raw in enumerate(raw_rows, start=1):
        if not isinstance(raw, Mapping):
            raise AxisError(f"axis row {index} is not an object")
        try:
            t0, t1 = float(raw["t0"]), float(raw["t1"])
        except (KeyError, TypeError, ValueError) as exc:
            raise AxisError(f"axis row {index} has invalid timing") from exc
        if not (t1 > t0 >= 0):
            raise AxisError(f"axis row {index} has a non-positive duration")
        row = {
            "t0": t0,
            "t1": t1,
            "ja": str(raw.get("ja") or ""),
            "zh": str(raw.get("zh") or ""),
            "spk": str(raw.get("spk") or ""),
        }
        if raw.get("src"):
            row["src"] = str(raw["src"])[:32]
        bind = _bind(raw.get("bind"), index)
        if bind is not None:
            row["bind"] = bind
        rows.append(row)
    rows.sort(key=lambda row: (row["t0"], row["t1"]))
    axis = {
        "kind": kind,
        "filename": str(value.get("filename") or ""),
        "rows": rows,
    }
    ass = _ass_ref(value.get("ass"))
    if ass is not None:
        axis["ass"] = ass
    return axis


def axis_speakers(rows: Sequence[Mapping[str, Any]]) -> list[str]:
    """Speakers the axis names, by descending time on screen.

    The first one owns the document's default lane, so ordering by airtime puts
    the host there instead of whoever happened to speak first.
    """

    airtime: dict[str, float] = {}
    for row in rows:
        speaker = str(row.get("spk") or "")
        if speaker:
            airtime[speaker] = airtime.get(speaker, 0.0) + (float(row["t1"]) - float(row["t0"]))
    ordered = sorted(airtime.items(), key=lambda item: (-item[1], item[0]))
    return [] if len(ordered) < 2 or len(ordered) > MAX_SPEAKERS else [name for name, _ in ordered]


def _track_meta(name: str) -> dict[str, Any]:
    return {"name": name, "ja": {"hidden": False, "style": "origin"}, "zh": {"hidden": False, "style": "cn"}}


def _new_track(
    index: int,
    name: str,
    segments: list[dict[str, Any]],
    prefix: str = AXIS_TRACK_PREFIX,
    *,
    source_hidden: bool = True,
) -> dict[str, Any]:
    return {
        "id": f"{prefix}{index}",
        "name": name,
        # Same shape as a track the editor creates itself: translation shown in
        # cn, source lane in origin and hidden by default (origin/cn are the only
        # two styles guaranteed to resolve in any document's sheet). Whether a lane
        # is output is decided by `hidden` alone.
        "ja": {"hidden": source_hidden, "style": "origin"},
        "zh": {"hidden": False, "style": "cn"},
        "hja": 44,
        "hzh": 44,
        "segs": segments,
    }


def split_speaker_tracks(
    segments: Sequence[Mapping[str, Any]],
    rows: Sequence[Mapping[str, Any]],
    *,
    speakers: Sequence[str] | None = None,
    prefix: str = AXIS_TRACK_PREFIX,
    label: Callable[[str], str] = str,
    source_hidden: bool = True,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """Deal row-aligned segments out to one track per named speaker.

    `segments` is positionally aligned with `rows` -- every caller here builds
    it that way. The busiest speaker keeps the document's own lane because that
    is the one the editor opens on; unlabelled rows join them rather than
    forming a nameless track, and so do the rows of any speaker beyond the
    given list. `label` turns a speaker id into the track's display name;
    `source_hidden` decides whether the extra tracks' source lanes start hidden.
    """

    speakers = list(axis_speakers(rows) if speakers is None else speakers)
    if not speakers:
        return [_without_speaker(segment) for segment in segments], [], _track_meta("默认轨")
    main, *others = speakers
    buckets: dict[str, list[dict[str, Any]]] = {name: [] for name in others}
    primary: list[dict[str, Any]] = []
    for segment, row in zip(segments, rows):
        speaker = str(row.get("spk") or "")
        buckets.get(speaker, primary).append(_without_speaker(segment))
    tracks = [
        _new_track(index, label(name), buckets[name], prefix, source_hidden=source_hidden)
        for index, name in enumerate(others, start=1)
        if buckets[name]
    ]
    return primary, tracks, _track_meta(label(main))


def _without_speaker(segment: Mapping[str, Any]) -> dict[str, Any]:
    """The segment as the editor stores it: who said it is told by its track."""

    return {key: value for key, value in segment.items() if key != "spk"}


def diarized_speakers(segments: Sequence[Mapping[str, Any]]) -> list[str]:
    """The diarization speakers that get a track, by descending airtime.

    Unlike an axis (where more than `MAX_SPEAKERS` styles means typesetting),
    many tracks here are real -- guests, background voices -- so the busiest
    `MAX_SPEAKERS` get one and the rest share the main lane.
    """

    airtime: dict[str, float] = {}
    for segment in segments:
        speaker = str(segment.get("spk") or "")
        if speaker:
            airtime[speaker] = airtime.get(speaker, 0.0) + (float(segment["t1"]) - float(segment["t0"]))
    ordered = sorted(airtime.items(), key=lambda item: (-item[1], item[0]))
    return [] if len(ordered) < 2 else [name for name, _ in ordered[:MAX_SPEAKERS]]


def _unnamed(speaker: str) -> bool:
    return speaker[:1] == "s" and speaker[1:].isdigit()


def small_track_lanes(segments: Sequence[Mapping[str, Any]]) -> dict[str, str]:
    """The small tracks nobody named, each to the lane it shares with others (`LANE`)."""

    spans: dict[str, list[tuple[float, float]]] = {}
    for segment in segments:
        if speaker := str(segment.get("spk") or ""):
            spans.setdefault(speaker, []).append((float(segment["t0"]), float(segment["t1"])))
    talk = {speaker: sum(max(0.0, end - start) for start, end in lines) for speaker, lines in spans.items()}
    total = sum(talk.values())
    small = [speaker for speaker, seconds in talk.items()
             if _unnamed(speaker) and seconds < SMALL_SECONDS and seconds < SMALL_SHARE * total]
    lanes: list[list[tuple[float, float]]] = []
    found: dict[str, str] = {}
    for speaker in sorted(small, key=lambda item: min(spans[item])):
        own = spans[speaker]
        for index, lane in enumerate(lanes):
            if all(max(b[0] - a[1], a[0] - b[1]) >= LANE_GAP for a in own for b in lane):
                lane.extend(own)
                break
        else:
            index = len(lanes)
            lanes.append(list(own))
        found[speaker] = f"{LANE}{index + 1}"
    return found


def diarized_track_name(speaker: str) -> str:
    """`s3` is a track number, only meaningful within this run; a name is a person."""

    return f"说话人 {speaker}" if _unnamed(speaker) else speaker


def split_diarized_tracks(projection: Mapping[str, Any]) -> dict[str, Any]:
    """Split a projection by the engine's speaker labels (`spk` on each line).

    One track per speaker, the busiest on the document's own lane, so that two
    people talking over each other stay two lines instead of one lane's
    overlap trim eating one of them. Lines without a label stay on the main
    lane, and unnamed small tracks share a few (`small_track_lanes`). Without at least two labelled speakers nothing is split, and the
    labels are dropped either way: the track is the speaker. Every speaker's
    source lane stays visible like the main lane's: a source-only run has no
    translation, so a hidden source lane would drop that speaker from the export.
    """

    segments = list(projection.get("subtitles") or [])
    lanes = small_track_lanes(segments)
    if lanes:
        segments = [{**segment, "spk": lanes.get(str(segment.get("spk") or ""), segment.get("spk"))}
                    if segment.get("spk") else segment for segment in segments]
    rows = [{"t0": segment.get("t0", 0.0), "t1": segment.get("t1", 0.0), "spk": segment.get("spk", "")}
            for segment in segments]
    speakers = diarized_speakers(segments)
    subtitles, tracks, meta = split_speaker_tracks(
        segments, rows, speakers=speakers, prefix=DIARIZATION_TRACK_PREFIX, label=diarized_track_name,
        source_hidden=False,
    )
    split = dict(projection)
    split["subtitles"] = subtitles
    if speakers:
        split["tracks"] = tracks
        split["track_meta"] = meta
    return split


def axis_projection(
    rows: Sequence[Mapping[str, Any]],
    *,
    kind: str,
    video_id: str,
    title: str,
    source: str = "",
    fingerprint: str | None = None,
) -> dict[str, Any]:
    """An EditDocument built from the axis alone -- no engine, no task."""

    if kind not in {"zh", "bi"}:
        raise AxisError(f"axis kind {kind!r} cannot be imported without running a task")
    segments = [
        {"t0": float(row["t0"]), "t1": float(row["t1"]), "ja": str(row.get("ja") or ""), "zh": str(row.get("zh") or "")}
        for row in rows
    ]
    subtitles, tracks, meta = split_speaker_tracks(segments, rows)
    return {
        "schema": 1,
        "video_id": video_id,
        "title": title,
        "source": source,
        "fp": fingerprint,
        "rev": 0,
        "subtitles": subtitles,
        "tracks": tracks,
        "track_meta": meta,
        "effects": [],
        # Imported rows are as final as the run that produced them: nothing
        # downstream may re-derive timings from a stable layer that never
        # existed here.
        "projection": {"schema": 1, "mode": "final"},
    }


def _word_timing(word: Any) -> tuple[float, float, str] | None:
    if not isinstance(word, Mapping):
        return None
    try:
        start = float(word["start"] if "start" in word else word["t0"])
        end = float(word["end"] if "end" in word else word["t1"])
    except (KeyError, TypeError, ValueError):
        return None
    text = str(word.get("word") if "word" in word else word.get("text") or "")
    return start, end, text


def _seat(starts: Sequence[float], lanes: Sequence[Mapping[str, Any]], reach: float, t0: float, t1: float) -> int:
    """The axis line a span belongs to: most overlap, else nearest.

    Nearest rather than dropped -- a recognized phrase that falls in a gap the
    axis does not cover is still something the user said, and losing it
    silently is worse than seating it one line early or late.
    """

    index = max(0, bisect_left(starts, t0 - reach) - 1)
    best, best_overlap = -1, 0.0
    nearest, nearest_gap = index, float("inf")
    while index < len(lanes) and lanes[index]["t0"] < t1:
        lane = lanes[index]
        overlap = min(t1, lane["t1"]) - max(t0, lane["t0"])
        if overlap > best_overlap:
            best, best_overlap = index, overlap
        gap = max(lane["t0"] - t1, t0 - lane["t1"], 0.0)
        if gap < nearest_gap:
            nearest, nearest_gap = index, gap
        index += 1
    if best >= 0:
        return best
    # The scan stops at the first lane starting after the span, so a span that
    # ends before the axis begins never enters the loop at all -- it belongs on
    # the line the scan would have started from, not on the last one.
    return nearest if nearest_gap < float("inf") else min(index, len(lanes) - 1)


def _join(parts: Iterable[str]) -> str:
    return "\n".join(part for part in parts if part)


def _norm_plain(text: str) -> str:
    """Normalize line breaks and whitespace the same way assAxis.ts cleanAssText does."""

    return " ".join(text.replace("\u2028", " ").replace("\u00a0", " ").split())


def _bind_to_event(item: dict[str, Any], row: Mapping[str, Any]) -> None:
    """Write an ASS axis row's result back to its event: the bound lane takes the event.

    The lane keeps the event's style, Name, Layer, margins and line tags. Its inline tags sit
    at offsets in the event's words, so they stay only while the lane still says the same.
    The other lane becomes a new event right after it when the editor writes the file.
    """

    bind = row.get("bind")
    if not isinstance(bind, Mapping):
        return
    lang = bind["lang"]
    lane = dict(bind["lane"])
    plain = bind.get("plain", "")
    current = item.get(lang, "")
    if current != plain:
        if _norm_plain(current) == _norm_plain(plain):
            # Words did not change (only \N/\n/\h/spaces were flattened for LLM input): restore
            # original plain text so inline tag offsets and line breaks stay exact.
            item[lang] = plain
        else:
            lane.pop("inline", None)
    item["ass"] = {lang: lane}
    if bind.get("style"):
        item["style"] = {lang: bind["style"]}


def conform_to_axis(projection: Mapping[str, Any], rows: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """Re-seat a finished projection onto the user's lines.

    The output has exactly one segment per axis row, carrying that row's exact
    timing -- that is the whole promise of importing an axis, and it holds even
    for rows nothing was recognized in (they come back empty for the user to
    fill).

    How the text is distributed depends on what ran. Word timings are the raw
    ASR's own, so they may be used to split a segment only while the text is
    still the raw one: after LLM correction the words no longer spell what the
    segment says, and a corrected line that spans several axis rows is seated
    whole on the one it overlaps most instead of being cut at a guessed point.

    The one place this cannot be right is simultaneous speech. A word carries
    when it was said and nothing about who said it; where two axis rows
    overlap, both cover the same words and whichever starts first takes them.
    Left as it is deliberately -- every other tie-break is a different guess,
    not a better answer. The parser counts those rows (`assAxis.parseAxisFile`)
    so the UI can say they need a human. Diarization labels, when the run made
    them, only decide the speaker of a line (and only for an axis that names
    nobody); they do not move words between rows.
    """

    segments = list(projection.get("subtitles") or [])
    lanes = [
        {"t0": float(row["t0"]), "t1": float(row["t1"]), "ja": [], "zh": [], "words": [], "low": False,
         "spk": {}}
        for row in rows
    ]
    if not lanes:
        raise AxisError("axis has no rows")
    starts = [lane["t0"] for lane in lanes]
    reach = max(lane["t1"] - lane["t0"] for lane in lanes)
    corrected = str((projection.get("projection") or {}).get("mode") or "stable") == "final"

    for segment in segments:
        try:
            t0, t1 = float(segment["t0"]), float(segment["t1"])
        except (KeyError, TypeError, ValueError):
            continue
        words = [timing for timing in (_word_timing(word) for word in segment.get("words") or []) if timing]
        home = _seat(starts, lanes, reach, t0, t1)
        if words and not corrected:
            for start, end, text in words:
                lane = lanes[_seat(starts, lanes, reach, start, end)]
                lane["words"].append({"word": text, "start": start, "end": end})
                lane["ja"].append(text)
        else:
            for start, end, text in words:
                lanes[_seat(starts, lanes, reach, start, end)]["words"].append(
                    {"word": text, "start": start, "end": end}
                )
            source_text = str(segment.get("ja") or "")
            if source_text:
                lanes[home]["ja"].append(source_text)
        translation = str(segment.get("zh") or "")
        if translation:
            lanes[home]["zh"].append(translation)
        if segment.get("low_conf"):
            lanes[home]["low"] = True
        speaker = str(segment.get("spk") or "")
        if speaker:
            votes = lanes[home]["spk"]
            votes[speaker] = votes.get(speaker, 0.0) + max(0.0, t1 - t0)

    row_of = {id(lane): row for lane, row in zip(lanes, rows)}
    projected: list[dict[str, Any]] = []
    for lane in lanes:
        # Word-level seating rebuilds a Japanese line, which takes no spaces
        # between its pieces; whole segments joined into one row were separate
        # lines and keep a break so the merge stays visible and editable.
        item: dict[str, Any] = {
            "t0": lane["t0"],
            "t1": lane["t1"],
            "ja": ("".join(lane["ja"]) if not corrected and lane["words"] else _join(lane["ja"])),
            "zh": _join(lane["zh"]),
        }
        if lane["words"]:
            item["words"] = sorted(lane["words"], key=lambda word: word["start"])
        if lane["low"]:
            item["low_conf"] = True
        if lane["spk"]:
            # An axis that names nobody still gets the diarization speakers:
            # the line goes to whoever spoke most of what landed on it.
            item["spk"] = max(lane["spk"].items(), key=lambda vote: (vote[1], vote[0]))[0]
        _bind_to_event(item, row_of[id(lane)])
        projected.append(item)

    if not axis_speakers(rows):
        return split_diarized_tracks({**projection, "subtitles": projected})
    # When an ASS axis binds source events (`ja`) directly (Japanese axis or raw-srt empty axis),
    # keep `ja` visible on secondary speaker tracks so their original Dialogue lines do not turn into Comments.
    ja_bound = any(isinstance(r.get("bind"), Mapping) and r["bind"].get("lang") == "ja" for r in rows)
    subtitles, tracks, meta = split_speaker_tracks(projected, rows, source_hidden=not ja_bound)
    conformed = dict(projection)
    conformed["subtitles"] = subtitles
    if tracks:
        conformed["tracks"] = tracks
        conformed["track_meta"] = meta
    return conformed
