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

For ASS input the selected axis kind still determines the route: Chinese and
+bilingual rows import directly with the complete shared ASS document, while
+empty and Japanese rows run the existing task path. Their source Event IDs
+and Style definitions stay in the local projection sidecar so generated task
+results can preserve timing and styling without writing the source ASS back.

Speakers ride along on every route: an axis that names who is talking (one ASS
style per person) is better evidence than any diarization model, so those rows
are split into editor tracks rather than re-derived.
"""

from __future__ import annotations

import copy
import json
import re
import hashlib
import math
from bisect import bisect_left
from typing import Any, Callable, Iterable, Mapping, Sequence

from .transcription.lines import spaced


AXIS_KINDS = ("empty", "ja", "zh", "bi")

#: An axis is one human's work on one video. The cap exists so a malformed or
#: hostile payload cannot make the sidecar allocate without bound; a 4-hour
#: stream lands around 12k lines, so this leaves an order of magnitude of room.
MAX_AXIS_ROWS = 200_000
MAX_SOURCE_STYLES_BYTES = 1 << 20

_ASS_STYLE_FORMAT = (
    "name", "fontname", "fontsize", "primarycolour", "secondarycolour", "outlinecolour", "backcolour",
    "bold", "italic", "underline", "strikeout", "scalex", "scaley", "spacing", "angle",
    "borderstyle", "outline", "shadow", "alignment", "marginl", "marginr", "marginv", "encoding",
)
_ASS_STYLE_FALLBACK = {
    "name": "",
    "fontname": "方正准圆_GBK",
    "fontsize": "70",
    "primarycolour": "&H00FFFFFF",
    "secondarycolour": "&H000000FF",
    "outlinecolour": "&H00000000",
    "backcolour": "&H00000000",
    "bold": "0",
    "italic": "0",
    "underline": "0",
    "strikeout": "0",
    "scalex": "100",
    "scaley": "100",
    "spacing": "0",
    "angle": "0",
    "borderstyle": "1",
    "outline": "2",
    "shadow": "2",
    "alignment": "2",
    "marginl": "10",
    "marginr": "10",
    "marginv": "30",
    "encoding": "1",
}

#: Two speakers get a track each. Beyond this the styles are almost certainly
#: typesetting rather than people, which is the same call `assAxis.ts` makes.
MAX_SPEAKERS = 10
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


def merge_ass_style_text(current: str, incoming: str) -> str:
    """Merge source ASS Styles into one result sheet; source definitions win name conflicts."""

    def parse(text: str) -> tuple[list[str], dict[str, dict[str, str]], dict[str, str]]:
        format_names = list(_ASS_STYLE_FORMAT)
        order: list[str] = []
        styles: dict[str, dict[str, str]] = {}
        play_res: dict[str, str] = {}
        for raw_line in (text or "").splitlines():
            line = raw_line.strip()
            lowered = line.lower()
            if lowered.startswith("[events]"):
                break
            if lowered.startswith("playresx:"):
                play_res["playresx"] = line.split(":", 1)[1].strip()
                continue
            if lowered.startswith("playresy:"):
                play_res["playresy"] = line.split(":", 1)[1].strip()
                continue
            if lowered.startswith("format:"):
                format_names = [name.strip().lower() for name in line.split(":", 1)[1].split(",")]
                continue
            if not lowered.startswith("style:"):
                continue
            values = line.split(":", 1)[1].split(",")
            fields = {
                name: values[index].strip()
                for index, name in enumerate(format_names)
                if index < len(values)
            }
            name = fields.get("name", "")
            if not name:
                continue
            if name in styles:
                continue
            order.append(name)
            styles[name] = fields
        return order, styles, play_res

    current_order, current_styles, play_res = parse(current)
    incoming_order, incoming_styles, _ = parse(incoming)
    if not incoming_styles:
        return current
    format_names = list(_ASS_STYLE_FORMAT)
    for _, fields in (*[(name, current_styles[name]) for name in current_order],
                      *[(name, incoming_styles[name]) for name in incoming_order]):
        for name in fields:
            if name not in format_names:
                format_names.append(name)
    order = list(current_order)
    for name in incoming_order:
        if name not in order:
            order.append(name)

    lines = []
    if play_res:
        lines.extend(["[Script Info]"])
        if play_res.get("playresx"):
            lines.append(f"PlayResX: {play_res['playresx']}")
        if play_res.get("playresy"):
            lines.append(f"PlayResY: {play_res['playresy']}")
        lines.append("")
    lines.extend(["[V4+ Styles]", "Format: " + ", ".join(format_names)])
    for name in order:
        fields = incoming_styles.get(name, current_styles.get(name, {}))
        values = [name if field == "name" else fields.get(field, _ASS_STYLE_FALLBACK.get(field, "")) for field in format_names]
        lines.append("Style: " + ",".join(values))
    lines.append("[Events]")
    return "\n".join(lines)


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


def normalize_axis(
    value: Any,
    *,
    allow_empty: bool = False,
    preserve_source_metadata: bool = False,
    preserve_row_order: bool = False,
    preserve_empty_style: bool = False,
) -> dict[str, Any] | None:
    """Validate a UI axis payload into rows sorted by start time.

    Empty rows are valid only when the caller imports a complete ASS document
    whose authoritative events may have no ordinary NNK source projection.
    """

    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise AxisError("axis must be an object")
    kind = str(value.get("kind") or "")
    if kind not in AXIS_KINDS:
        raise AxisError(f"axis.kind must be one of {', '.join(AXIS_KINDS)}")
    import_role = value.get("import_role")
    if import_role is not None and import_role not in ("original", "translation"):
        raise AxisError("axis.import_role must be original or translation")
    aeg_import = value.get("aeg_import")
    if aeg_import is not None and not isinstance(aeg_import, bool):
        raise AxisError("axis.aeg_import must be a boolean")
    if aeg_import and kind != "ja":
        raise AxisError("axis.aeg_import is only valid for a Japanese axis")
    aeg_source = value.get("aeg_source")
    if aeg_source is not None and not isinstance(aeg_source, bool):
        raise AxisError("axis.aeg_source must be a boolean")
    if aeg_source and kind not in {"empty", "ja"}:
        raise AxisError("axis.aeg_source is only valid for an Aeg source-text or empty axis")
    raw_rows = value.get("rows")
    if not isinstance(raw_rows, Sequence) or isinstance(raw_rows, (str, bytes)):
        raise AxisError("axis.rows must be a list")
    if not raw_rows and not allow_empty:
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
        rows.append(
            {
                "t0": t0,
                "t1": t1,
                "ja": str(raw.get("ja") or ""),
                "zh": str(raw.get("zh") or ""),
                "spk": str(raw.get("spk") or ""),
            }
        )
        normalized_row = rows[-1]
        if raw.get("src"):
            normalized_row["src"] = str(raw["src"])[:32]
        bind = _bind(raw.get("bind"), index)
        if bind is not None:
            normalized_row["bind"] = bind
        if preserve_source_metadata:
            if "id" in raw:
                row_id = raw["id"]
                if not isinstance(row_id, str) or not row_id or len(row_id) > 512:
                    raise AxisError(f"axis row {index} has invalid id")
                normalized_row["id"] = row_id
            for key in ("source_ass_event_id", "source_ass_style"):
                if key not in raw:
                    continue
                item = raw[key]
                if not isinstance(item, str) or len(item) > 512:
                    raise AxisError(f"axis row {index} has invalid {key}")
                normalized_row[key] = item
            for key in ("ass_event_ids", "style"):
                if key not in raw:
                    continue
                item = raw[key]
                if not isinstance(item, Mapping):
                    raise AxisError(f"axis row {index} has invalid {key}")
                normalized: dict[str, str] = {}
                for lang in ("ja", "zh"):
                    value_for_lang = item.get(lang)
                    if value_for_lang is None:
                        continue
                    if not isinstance(value_for_lang, str) or len(value_for_lang) > 512:
                        raise AxisError(f"axis row {index} has invalid {key}.{lang}")
                    if value_for_lang or preserve_empty_style:
                        normalized[lang] = value_for_lang
                if normalized:
                    normalized_row[key] = normalized
    source_ordered_ass = preserve_source_metadata and kind in {"ja", "zh", "bi"} and any(
        row.get("source_ass_event_id") or row.get("ass_event_ids") for row in rows
    )
    if preserve_row_order or (source_ordered_ass and not aeg_import):
        # Ordinary ASS rows keep source Event order. Direct Aeg imports may
        # request it too; Aeg Japanese task axes use NNK native timing order.
        rows.sort(key=lambda row: row["t0"])
    else:
        rows.sort(key=lambda row: (row["t0"], row["t1"]))
    normalized = {
        "kind": kind,
        "filename": str(value.get("filename") or ""),
        "rows": rows,
    }
    ass = _ass_ref(value.get("ass"))
    if ass is not None:
        normalized["ass"] = ass
    if import_role is not None:
        normalized["import_role"] = import_role
    if preserve_source_metadata and aeg_import:
        if not any(row.get("id") and row.get("source_ass_event_id") for row in rows):
            raise AxisError("axis.aeg_import requires stable ASS source row IDs")
        normalized["aeg_import"] = True
    if preserve_source_metadata and aeg_source:
        normalized["aeg_source"] = True
    if preserve_source_metadata and "aeg_document" in value:
        aeg_document = value["aeg_document"]
        if not aeg_import or not isinstance(aeg_document, Mapping):
            raise AxisError("axis.aeg_document requires an Aeg Japanese ASS import")
        normalized["aeg_document"] = copy.deepcopy(dict(aeg_document))
    if preserve_source_metadata and "source_styles" in value:
        source_styles = value["source_styles"]
        if not isinstance(source_styles, str) or len(source_styles.encode("utf-8")) > MAX_SOURCE_STYLES_BYTES:
            raise AxisError("axis.source_styles is invalid or too large")
        normalized["source_styles"] = source_styles
    return normalized


def validate_ass_axis_event_references(
    rows: Sequence[Mapping[str, Any]], ass_document: Mapping[str, Any]
) -> None:
    """Reject local axis identities that do not belong to the imported ASS."""

    raw_events = ass_document.get("events")
    if not isinstance(raw_events, Sequence) or isinstance(raw_events, (str, bytes)):
        raise AxisError("ASS document events must be a list")
    events_by_id: dict[str, Mapping[str, Any]] = {}
    for index, event in enumerate(raw_events, start=1):
        if not isinstance(event, Mapping):
            raise AxisError(f"ASS Event {index} is not an object")
        event_id = event.get("id")
        if not isinstance(event_id, str) or not event_id:
            raise AxisError(f"ASS Event {index} has no stable identity")
        if event_id in events_by_id:
            raise AxisError(f"ASS document has duplicate Event identity {event_id!r}")
        events_by_id[event_id] = event

    used_ids: set[str] = set()
    for row_index, row in enumerate(rows, start=1):
        references: list[tuple[str, str | None]] = []
        source_event_id = row.get("source_ass_event_id")
        if source_event_id:
            references.append((source_event_id, row.get("source_ass_style")))
        event_ids = row.get("ass_event_ids")
        styles = row.get("style")
        if isinstance(event_ids, Mapping):
            for language in ("ja", "zh"):
                event_id = event_ids.get(language)
                if event_id:
                    expected_style = styles.get(language) if isinstance(styles, Mapping) else None
                    references.append((event_id, expected_style))
        for event_id, expected_style in references:
            event = events_by_id.get(event_id)
            if event is None:
                raise AxisError(f"axis row {row_index} references unknown ASS Event {event_id!r}")
            if event_id in used_ids:
                raise AxisError(f"axis row {row_index} reuses ASS Event identity {event_id!r}")
            if event.get("kind") != "Dialogue":
                raise AxisError(f"axis row {row_index} references non-Dialogue Event {event_id!r}")
            fields = event.get("fields")
            actual_style = str(fields.get("style") or "").strip() if isinstance(fields, Mapping) else ""
            if expected_style is not None and expected_style != actual_style:
                raise AxisError(f"axis row {row_index} has a Style that does not match Event {event_id!r}")
            used_ids.add(event_id)


def axis_speakers(
    rows: Sequence[Mapping[str, Any]], *, max_speakers: int = MAX_SPEAKERS
) -> list[str]:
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
    return [] if len(ordered) < 2 or len(ordered) > max_speakers else [name for name, _ in ordered]


def _track_meta(name: str) -> dict[str, Any]:
    return {"name": name, "ja": {"hidden": False, "style": "origin"}, "zh": {"hidden": False, "style": "cn"}}


def _new_track(
    index: int, name: str, segments: list[dict[str, Any]], prefix: str = AXIS_TRACK_PREFIX,
    *, source_hidden: bool = True,
) -> dict[str, Any]:
    return {
        "id": f"{prefix}{index}",
        "name": name,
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
    max_speakers: int = MAX_SPEAKERS,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """Deal row-aligned segments out to one track per named speaker.

    `segments` is positionally aligned with `rows` -- every caller here builds
    it that way. The busiest speaker keeps the document's own lane because that
    is the one the editor opens on; unlabelled rows join them rather than
    forming a nameless track.
    """

    speakers = list(axis_speakers(rows, max_speakers=max_speakers) if speakers is None else speakers)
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
    return {key: value for key, value in segment.items() if key != "spk"}


def diarized_speakers(segments: Sequence[Mapping[str, Any]]) -> list[str]:
    airtime: dict[str, float] = {}
    for segment in segments:
        speaker = str(segment.get("spk") or "")
        if speaker:
            airtime[speaker] = airtime.get(speaker, 0.0) + (
                float(segment["t1"]) - float(segment["t0"])
            )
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
        segments, rows, speakers=speakers, prefix=DIARIZATION_TRACK_PREFIX,
        label=diarized_track_name, source_hidden=False,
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
    return _projection_from_rows(
        rows,
        video_id=video_id,
        title=title,
        source=source,
        fingerprint=fingerprint,
    )


def ass_document_projection(
    rows: Sequence[Mapping[str, Any]],
    *,
    video_id: str,
    title: str,
    source: str = "",
    fingerprint: str | None = None,
    max_speakers: int = MAX_SPEAKERS,
) -> dict[str, Any]:
    """Build the shared subtitle projection for an ASS-backed direct import.

    The rows provide common timing, text, style, and stable identity values.
    Aeg-only Event structure is persisted in ``aeg_document`` by the provider.
    """

    return _projection_from_rows(
        rows,
        video_id=video_id,
        title=title,
        source=source,
        fingerprint=fingerprint,
        max_speakers=max_speakers,
    )


def _projection_from_rows(
    rows: Sequence[Mapping[str, Any]],
    *,
    video_id: str,
    title: str,
    source: str = "",
    fingerprint: str | None = None,
    max_speakers: int = MAX_SPEAKERS,
) -> dict[str, Any]:
    segments = []
    for row in rows:
        segment = {
            "t0": float(row["t0"]),
            "t1": float(row["t1"]),
            "ja": str(row.get("ja") or ""),
            "zh": str(row.get("zh") or ""),
        }
        if isinstance(row.get("id"), str):
            segment["id"] = row["id"]
        for key in ("ass_event_ids", "style"):
            value = row.get(key)
            if isinstance(value, Mapping):
                segment[key] = dict(value)
        segments.append(segment)
    subtitles, tracks, meta = split_speaker_tracks(segments, rows, max_speakers=max_speakers)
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


def _word_pieces(source: str, words: Sequence[tuple[float, float, str]]) -> list[str]:
    """Restore separators stripped from word tokens without changing the timing records."""
    pieces: list[str] = []
    cursor = 0
    for _, _, word in words:
        token = word.strip()
        if not token:
            pieces.append("")
            continue
        start = cursor
        while start < len(source) and source[start].isspace():
            start += 1
        if source[start:start + len(token)].casefold() != token.casefold():
            # Some engines normalize punctuation or case in the transcript only.
            return [
                (" " if i and spaced(words[i - 1][2], text) else "") + text
                for i, (_, _, text) in enumerate(words)
            ]
        pieces.append(source[cursor:start] + token)
        cursor = start + len(token)
    return pieces


def _norm_plain(text: str) -> str:
    """Normalize line breaks and whitespace the same way assAxis.ts cleanAssText does."""

    return " ".join(text.replace("\u2028", " ").replace("\u00a0", " ").split())


def _bind_to_event(item: dict[str, Any], row: Mapping[str, Any], *, preserve_empty_style: bool) -> None:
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
    if bind.get("style") or preserve_empty_style:
        item["style"] = {lang: bind["style"]}


def conform_to_axis(
    projection: Mapping[str, Any], rows: Sequence[Mapping[str, Any]], *,
    preserve_shared_row_ids: bool = False, preserve_empty_style: bool = False,
) -> dict[str, Any]:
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

    The one place this cannot be right is simultaneous speech. The engine does
    no diarization (`features.diarization=false` on both providers), so a word
    carries when it was said and nothing about who said it; where two axis rows
    overlap, both cover the same words and whichever starts first takes them.
    Left as it is deliberately -- without speaker labels on the audio, every
    other tie-break is a different guess, not a better answer. The parser counts
    those rows (`assAxis.parseAxisFile`) so the UI can say they need a human.
    """

    segments = list(projection.get("subtitles") or [])
    lanes = []
    for index, row in enumerate(rows, start=1):
        style = str(row.get("source_ass_style") or "").strip()
        lane = {
            "t0": float(row["t0"]),
            "t1": float(row["t1"]),
            "ja": [],
            "zh": [],
            "words": [],
            "low": False,
            "spk": {},
        }
        if row.get("source_ass_event_id") is not None:
            lane["source_axis_row_id"] = str(index)
        if preserve_shared_row_ids and row.get("id") is not None:
            lane["id"] = row["id"]
        if style:
            lane["style"] = {"ja": style, "zh": style}
        lanes.append(lane)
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
            pieces = _word_pieces(str(segment.get("ja") or ""), words)
            for i, ((start, end, text), piece) in enumerate(zip(words, pieces, strict=True)):
                lane = lanes[_seat(starts, lanes, reach, start, end)]
                lane["words"].append({"word": text, "start": start, "end": end})
                if i == 0 and lane["ja"] and spaced(lane["ja"][-1], piece):
                    piece = " " + piece
                lane["ja"].append(piece)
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

    projected: list[dict[str, Any]] = []
    for lane, row in zip(lanes, rows):
        # Strip a separator that moved across an axis boundary, not spaces within a line.
        item: dict[str, Any] = {
            "t0": lane["t0"],
            "t1": lane["t1"],
            "ja": ("".join(lane["ja"]).strip() if not corrected and lane["words"] else _join(lane["ja"])),
            "zh": _join(lane["zh"]),
        }
        if lane["words"]:
            item["words"] = sorted(lane["words"], key=lambda word: word["start"])
        if lane["low"]:
            item["low_conf"] = True
        if lane["spk"]:
            item["spk"] = max(lane["spk"].items(), key=lambda vote: (vote[1], vote[0]))[0]
        if lane.get("source_axis_row_id") is not None:
            item["source_axis_row_id"] = lane["source_axis_row_id"]
        if lane.get("id") is not None:
            item["id"] = lane["id"]
        if lane.get("style"):
            item["style"] = lane["style"]
        _bind_to_event(item, row, preserve_empty_style=preserve_empty_style)
        projected.append(item)

    if not axis_speakers(rows):
        return split_diarized_tracks({**projection, "subtitles": projected})
    ja_bound = any(isinstance(row.get("bind"), Mapping) and row["bind"].get("lang") == "ja" for row in rows)
    subtitles, tracks, meta = split_speaker_tracks(projected, rows, source_hidden=not ja_bound)
    conformed = dict(projection)
    conformed["subtitles"] = subtitles
    if tracks:
        conformed["tracks"] = tracks
        conformed["track_meta"] = meta
    return conformed


def restore_aeg_ass_source_rows(
    projection: Mapping[str, Any],
    rows: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    """Reattach Aeg-only Style metadata after the native axis seating is complete."""
    if not rows:
        raise AxisError("Aeg ASS axis has no source rows")
    source_by_id: dict[str, Mapping[str, Any]] = {}
    for index, row in enumerate(rows, start=1):
        segment_id = row.get("id")
        if not isinstance(segment_id, str) or not segment_id:
            raise AxisError(f"Aeg ASS axis row {index} has no stable shared ID")
        if segment_id in source_by_id:
            raise AxisError(f"Aeg ASS axis reuses shared row ID {segment_id!r}")
        if not row.get("source_ass_event_id"):
            raise AxisError(f"Aeg ASS axis row {index} has no source Event association")
        source_by_id[segment_id] = row

    result = dict(projection)
    seen: set[str] = set()

    def restore(segments: Any) -> None:
        if not isinstance(segments, list):
            return
        for segment in segments:
            if not isinstance(segment, dict):
                continue
            segment_id = segment.get("id")
            source = source_by_id.get(segment_id) if isinstance(segment_id, str) else None
            if source is None:
                continue
            if segment_id in seen:
                raise AxisError(f"Aeg ASS result duplicated shared source row {segment_id!r}")
            seen.add(segment_id)
            style = str(source.get("source_ass_style") or "").strip()
            if not style and isinstance(source.get("style"), Mapping):
                styles = source["style"]
                style = str(styles.get("ja") or styles.get("zh") or "").strip()
            if style:
                segment["style"] = {"ja": style, "zh": style}
    restore(result.get("subtitles"))
    tracks = result.get("tracks")
    if isinstance(tracks, list):
        for track in tracks:
            if isinstance(track, Mapping):
                restore(track.get("segs"))
    missing = set(source_by_id) - seen
    if missing:
        raise AxisError("Aeg ASS result lost shared source rows: " + ", ".join(sorted(missing)))

    # `conform_to_axis` keeps NNK's normal ten-speaker seating rule. Aeg has
    # already assigned each imported row to its source track in `spk`, though,
    # so restore those named groups by the same stable row IDs after seating.
    # Unlabelled Aeg rows have no source track override and keep native results.
    speaker_airtime: dict[str, float] = {}
    for row in rows:
        speaker = str(row.get("spk") or "")
        if speaker:
            speaker_airtime[speaker] = speaker_airtime.get(speaker, 0.0) + (
                float(row["t1"]) - float(row["t0"])
            )
    if speaker_airtime:
        result_by_id: dict[str, dict[str, Any]] = {}
        for collection in (result.get("subtitles"), *[
            track.get("segs") for track in result.get("tracks", [])
            if isinstance(track, Mapping)
        ]):
            if not isinstance(collection, list):
                continue
            for segment in collection:
                if isinstance(segment, dict) and isinstance(segment.get("id"), str):
                    result_by_id[segment["id"]] = segment
        ordered_segments = [result_by_id[str(row["id"])] for row in rows]
        speakers = sorted(speaker_airtime, key=lambda name: (-speaker_airtime[name], name))
        subtitles, restored_tracks, track_meta = split_speaker_tracks(
            ordered_segments, rows, speakers=speakers, max_speakers=max(1, len(speakers))
        )
        result["subtitles"] = subtitles
        result["tracks"] = restored_tracks
        result["track_meta"] = track_meta
    return result


def add_aeg_translation_events(
    extension: Mapping[str, Any], projection: Mapping[str, Any]
) -> dict[str, Any]:
    """Bind generated Chinese text to stable Aeg Events in the shared document."""
    result = copy.deepcopy(dict(extension))
    events = result.get("events")
    nodes = result.get("nodes")
    if not isinstance(events, list) or not isinstance(nodes, list):
        raise AxisError("Aeg ASS result has invalid Event metadata")
    by_segment: dict[str, dict[str, Mapping[str, Any]]] = {}
    by_id: dict[str, Mapping[str, Any]] = {}
    for event in events:
        if not isinstance(event, Mapping):
            continue
        event_id = event.get("id")
        segment_id = event.get("segment_id")
        side = event.get("side")
        if isinstance(event_id, str):
            by_id[event_id] = event
        if isinstance(segment_id, str) and side in {"ja", "zh"}:
            by_segment.setdefault(segment_id, {})[side] = event

    rows = list(projection.get("subtitles") or [])
    for track in projection.get("tracks") or []:
        if isinstance(track, Mapping):
            rows.extend(track.get("segs") or [])
    insert_after: dict[str, list[dict[str, Any]]] = {}
    existing_node_ids = {
        node.get("eventId") for node in nodes
        if isinstance(node, Mapping) and node.get("kind") == "event"
    }
    additions: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, Mapping) or not str(row.get("zh") or "").strip():
            continue
        segment_id = row.get("id")
        if not isinstance(segment_id, str) or not segment_id:
            raise AxisError("Aeg translated row has no stable shared ID")
        sides = by_segment.get(segment_id, {})
        if "zh" in sides:
            continue
        source = sides.get("ja")
        if source is None:
            raise AxisError(f"Aeg translated row {segment_id!r} has no Japanese Event association")
        source_id = source.get("id")
        if not isinstance(source_id, str) or source_id not in existing_node_ids:
            raise AxisError(f"Aeg Japanese Event for row {segment_id!r} is absent from document order")
        source_node = next((node for node in nodes if isinstance(node, Mapping)
                            and node.get("kind") == "event" and node.get("eventId") == source_id), None)
        source_ending = source_node.get("ending") if isinstance(source_node, Mapping) else source.get("ending")
        if not isinstance(source_ending, str) or not source_ending:
            if isinstance(source_node, dict):
                source_node["ending"] = "\n"
            source_ending = "\n"
        seed = hashlib.sha256((segment_id + "\0zh").encode("utf-8")).hexdigest()[:24]
        event_id = f"nnk-zh-{seed}"
        suffix = 2
        while event_id in by_id:
            event_id = f"nnk-zh-{seed}-{suffix}"
            suffix += 1
        event = copy.deepcopy(dict(source))
        event["id"] = event_id
        event["segment_id"] = segment_id
        event["side"] = "zh"
        fields = event.get("fields")
        if isinstance(fields, Mapping):
            event["fields"] = {
                key: copy.deepcopy(value) for key, value in fields.items()
                if key not in {"start", "end", "style", "text"}
            }
        additions.append(event)
        insert_after.setdefault(source_id, []).append({
            "kind": "event", "eventId": event_id,
            "ending": source_ending,
        })
        by_id[event_id] = event
        by_segment.setdefault(segment_id, {})["zh"] = event

    if not additions:
        return result
    result["events"] = [*events, *additions]
    ordered_nodes: list[Any] = []
    for node in nodes:
        ordered_nodes.append(node)
        if isinstance(node, Mapping) and node.get("kind") == "event":
            event_id = node.get("eventId")
            ordered_nodes.extend(insert_after.get(event_id, []))
    result["nodes"] = ordered_nodes
    return result
