"""Atomic local EditDocument storage with optimistic revisions and history."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator, Mapping

_ASS_SHA_RE = re.compile(r"^[0-9a-f]{16}$")

#: Snapshot field saying what replaced that version; never part of a live document.
_BEFORE_KEY = "history_before"
#: Versions a whole new document replaced: kept apart from `history_limit`, the newest few.
_KEPT_BEFORE = frozenset({"import", "task"})
_KEPT_LIMIT = 20


def _preserve_mapped_empty_styles(current: Mapping[str, Any], updated: dict[str, Any]) -> None:
    """Keep explicit ASS empties when a row serializer omits empty overrides."""
    def rows(document: Mapping[str, Any]) -> Iterator[dict[str, Any]]:
        yield from document.get("subtitles", [])
        for track in document.get("tracks", []):
            yield from track.get("segs", [])

    empty = {
        (row["id"], side)
        for row in rows(current) if row.get("id") and isinstance(row.get("style"), Mapping)
        for side in ("ja", "zh") if row["style"].get(side) == ""
    }
    if not empty:
        return
    empty.intersection_update(
        (event.get("segment_id"), event.get("side")) for event in current["aeg_document"]["events"]
    )
    for row in rows(updated):
        for side in ("ja", "zh"):
            if (row.get("id"), side) in empty and isinstance(row.get("style", {}), dict):
                row.setdefault("style", {}).setdefault(side, "")


class DocumentError(RuntimeError):
    pass


class DocumentNotFound(DocumentError):
    pass


class VersionNotFound(DocumentError):
    pass


class RevisionConflict(DocumentError):
    def __init__(self, expected: int, actual: int) -> None:
        super().__init__(f"document revision conflict: expected {expected}, current {actual}")
        self.expected = expected
        self.actual = actual


def _timestamp() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _backup_revision(document: Mapping[str, Any], fallback: int) -> int:
    try:
        return int(document.get("rev", fallback))
    except (TypeError, ValueError):
        return fallback


def _ass_sha(document: Mapping[str, Any]) -> str:
    ref = document.get("ass_import")
    return str(ref.get("sha") or "") if isinstance(ref, Mapping) else ""


def _history_entry(document: Mapping[str, Any], path: Path) -> dict[str, Any]:
    """What the version list shows of a snapshot, so listing does not parse every one again."""

    lanes = [document.get("subtitles"), *(track.get("segs") for track in document.get("tracks") or ())]
    stat = path.stat()
    return {
        "saved_at": str(document.get("updated_at") or document.get("created_at") or ""),
        "lines": sum(len(lane or ()) for lane in lanes),
        "before": str(document.get(_BEFORE_KEY) or ""),
        "ass": _ass_sha(document),
        "size": stat.st_size,
        "mtime": stat.st_mtime_ns,
    }


def _correct_only(document: Mapping[str, Any]) -> bool:
    projection = document.get("projection")
    return isinstance(projection, Mapping) and projection.get("correct_only") is True


#: Windows denies `os.replace` while anything holds either name open, and
#: Python's `open` does not share deletion -- so a reader of `snapshot.json`
#: denies the writer. The desktop UI polls task status while the worker
#: writes it, which turned a record that had been written correctly into
#: `[WinError 5] 拒绝访问` and failed the whole task. A reader is gone in
#: milliseconds, so the swap waits for it rather than giving up; the wait
#: stays short because these records are rewritten on every status update.
_REPLACE_ATTEMPTS = 4
_REPLACE_BACKOFF_SECONDS = 0.05


def _replace_when_free(temporary: Path, path: Path) -> None:
    for attempt in range(1, _REPLACE_ATTEMPTS + 1):
        try:
            os.replace(temporary, path)
            return
        except OSError:
            if attempt == _REPLACE_ATTEMPTS:
                raise
            time.sleep(_REPLACE_BACKOFF_SECONDS * attempt)


#: The same denial, seen from the other side. `os.replace` is atomic in that a
#: reader sees the old record or the new one, never a torn one -- but on
#: Windows the name itself is briefly unopenable while the swap runs, and a
#: reader that arrives in that instant is denied rather than made to wait.
#: `LocalProvider.status` reads `snapshot.json` from the worker-reader thread
#: and from the desktop UI's poll while the worker rewrites it on every event,
#: so that instant is hit often: it failed a task with `[Errno 13] Permission
#: denied` on a record that was perfectly readable a millisecond later.
#: The budget outlasts the writer's, so a reader racing a writer that is
#: itself retrying still wins rather than both giving up together.
_READ_ATTEMPTS = _REPLACE_ATTEMPTS + 1
_READ_BACKOFF_SECONDS = _REPLACE_BACKOFF_SECONDS


def _read_json_when_free(path: Path) -> Any:
    """Read a record written by `_atomic_json`, waiting out a racing swap.

    A missing name is not a race and is not retried -- callers turn it into
    "no such task" or "no such document", and that answer must stay immediate.
    """
    for attempt in range(1, _READ_ATTEMPTS + 1):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            raise
        except OSError:
            if attempt == _READ_ATTEMPTS:
                raise
            time.sleep(_READ_BACKOFF_SECONDS * attempt)


def _atomic_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        _replace_when_free(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _atomic_bytes(path: Path, value: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        _replace_when_free(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


class DocumentStore:
    def __init__(
        self, root: str | Path, *, history_limit: int = 100,
        task_ass_sources: Callable[[str], Iterable[str]] | None = None,
    ) -> None:
        self.root = Path(root).expanduser().resolve()
        self.history_limit = max(1, history_limit)
        self._task_ass_sources = task_ass_sources
        self._locks_guard = threading.Lock()
        self._locks: dict[str, threading.RLock] = {}

    def _lock(self, video_id: str) -> threading.RLock:
        with self._locks_guard:
            return self._locks.setdefault(video_id, threading.RLock())

    @staticmethod
    def split_document_id(document_id: str) -> tuple[str, str | None]:
        """Return a media id and optional independently editable version id."""
        if not document_id or any(part in {"", ".", ".."} for part in Path(document_id).parts) or len(Path(document_id).parts) != 1:
            raise DocumentError("document_id must be one safe path component")
        if "--v--" not in document_id:
            return document_id, None
        media_id, version_id = document_id.split("--v--", 1)
        if not media_id or len(version_id) != 32 or any(char not in "0123456789abcdef" for char in version_id):
            raise DocumentError("version document id is invalid")
        return media_id, version_id

    @staticmethod
    def version_document_id(media_id: str, version_id: str) -> str:
        return f"{media_id}--v--{version_id}"

    def media_directory(self, video_id: str) -> Path:
        media_id, version_id = self.split_document_id(video_id)
        path = self.root / media_id
        return path / "versions" / version_id if version_id is not None else path

    def directory(self, video_id: str) -> Path:
        return self.media_directory(video_id)

    def read(self, video_id: str) -> dict[str, Any]:
        path = self.directory(video_id) / "document.json"
        try:
            value = _read_json_when_free(path)
        except FileNotFoundError as exc:
            raise DocumentNotFound(video_id) from exc
        if not isinstance(value, dict):
            raise DocumentError(f"document {video_id!r} is not a JSON object")
        return value

    def create(
        self,
        video_id: str,
        projection: Mapping[str, Any],
        *,
        artifacts: Mapping[str, Any] | None = None,
        replace_default: bool = False,
        generated_track_prefixes: tuple[str, ...] = (),
        reason: str = "",
    ) -> dict[str, Any]:
        if replace_default:
            return self.apply_result(
                video_id,
                projection,
                result_mode="replace",
                reason=reason,
                artifacts=artifacts,
                generated_track_prefixes=generated_track_prefixes,
            )
        media_id, version_id = self.split_document_id(video_id)
        with self._lock(media_id):
            directory = self.directory(video_id)
            path = directory / "document.json"
            if path.exists():
                raise DocumentError(f"document {video_id!r} already exists")
            incoming = self._with_segment_ids(projection)
            baseline = copy.deepcopy(incoming)
            incoming["edit_baseline"] = baseline
            incoming["video_id"] = media_id
            incoming["document_id"] = video_id
            incoming["version_id"] = version_id or uuid.uuid4().hex
            incoming.setdefault("created_at", _timestamp())
            incoming["updated_at"] = _timestamp()
            incoming["rev"] = 0
            _atomic_json(directory / "original.json", incoming)
            _atomic_json(path, incoming)
            if artifacts is not None:
                _atomic_json(directory / "artifacts.json", artifacts)
            return incoming

    def apply_result(
        self,
        video_id: str,
        projection: Mapping[str, Any],
        *,
        result_mode: str,
        reason: str = "",
        target_document_id: str | None = None,
        expected_revision: int | None = None,
        artifacts: Mapping[str, Any] | None = None,
        label: str | None = None,
        source_task_id: str | None = None,
        preserve_conflict_result: bool = False,
        preserve_user_state: bool = True,
        generated_track_prefixes: tuple[str, ...] = (),
    ) -> dict[str, Any]:
        """Keep a result as a new version or replace one version as a whole.

        The expected revision is checked while holding the per-media lock. A
        stale replacement can instead be retained as a result version, which
        lets a completed task survive a concurrent editor save without
        overwriting it.
        """
        media_id, _ = self.split_document_id(video_id)
        target_id = target_document_id or video_id
        target_media_id, _ = self.split_document_id(target_id)
        if media_id != target_media_id:
            raise DocumentError("target document belongs to another media item")
        if result_mode not in {"replace", "keep"}:
            raise DocumentError("result_mode must be replace or keep")

        with self._lock(media_id):
            index_before = self._read_version_index(media_id)
            if source_task_id:
                previous_result = index_before.get("task_results", {}).get(source_task_id)
                if previous_result:
                    try:
                        return self._read_task_result(
                            media_id, str(previous_result), source_task_id, index_before,
                        )
                    except DocumentNotFound:
                        raise DocumentError(
                            f"task result {source_task_id!r} is no longer available in retained history"
                        ) from None
            current: dict[str, Any] | None
            try:
                current = self.read(target_id)
            except DocumentNotFound:
                current = None

            if (
                result_mode == "replace"
                and source_task_id
                and current is not None
                and current.get("source_task_id") == source_task_id
            ):
                # The document is the replacement commit point. If the process
                # stopped after replacing document.json but before publishing
                # task_results, finish the index update instead of returning
                # the old result on replay or archiving the new result again.
                recovered = copy.deepcopy(index_before)
                recovered["latest_result_document_id"] = target_id
                recovered.setdefault("task_results", {})[source_task_id] = target_id
                recovered["invalidated_task_results"] = [
                    value for value in recovered.get("invalidated_task_results", []) if value != source_task_id
                ]
                if target_id != media_id:
                    self._set_replacement_version_entry(recovered, target_id, current, label)
                _atomic_json(self._version_index_path(media_id), recovered)
                return current

            if result_mode == "keep":
                if current is None:
                    raise DocumentNotFound(target_id)
                return self._create_version(
                    media_id, projection, label=label or "新结果", kind="result",
                    artifacts=artifacts, source_task_id=source_task_id,
                    current=current, preserve_user_state=preserve_user_state,
                    generated_track_prefixes=generated_track_prefixes,
                )

            if current is None and target_id != media_id:
                raise DocumentNotFound(target_id)
            if current is None and expected_revision is not None and expected_revision != -1:
                if preserve_conflict_result:
                    return self._create_version(
                        media_id, projection,
                        label=label or "任务结果（文档已变化，未替换）",
                        kind="conflict", artifacts=artifacts,
                        source_task_id=source_task_id, result_conflict=True,
                        current=current, preserve_user_state=preserve_user_state,
                        generated_track_prefixes=generated_track_prefixes,
                    )
                raise RevisionConflict(expected_revision, -1)
            if current is not None and expected_revision is not None:
                actual = int(current.get("rev", 0))
                if expected_revision != actual:
                    if preserve_conflict_result:
                        return self._create_version(
                            media_id, projection,
                            label=label or "任务结果（编辑冲突，未替换）",
                            kind="conflict", artifacts=artifacts,
                            source_task_id=source_task_id, result_conflict=True,
                            current=current, preserve_user_state=preserve_user_state,
                            generated_track_prefixes=generated_track_prefixes,
                        )
                    raise RevisionConflict(expected_revision, actual)

            index = copy.deepcopy(index_before)
            target_directory = self.directory(target_id)
            durable_paths = [
                target_directory / "original.json",
                target_directory / "artifacts.json",
                target_directory / "document.json",
            ]
            prior_files = {
                path: path.read_bytes() if path.is_file() else None
                for path in durable_paths
            }
            index_path = self._version_index_path(media_id)
            prior_index = index_path.read_bytes() if index_path.is_file() else None
            try:
                incoming = self._prepare_result(
                    media_id, target_id, projection, current=current,
                    artifacts=artifacts, source_task_id=source_task_id,
                    preserve_user_state=preserve_user_state,
                    generated_track_prefixes=generated_track_prefixes,
                )
                if target_id != media_id:
                    incoming["version_kind"] = "result"
                    incoming["version_label"] = label or "替换后的结果"
                target_directory.mkdir(parents=True, exist_ok=True)

                # Successful replacement uses the same bounded local history
                # as an ordinary save. Legacy replacement-snapshot versions
                # remain indexed and readable, but are no longer created.
                if current is not None:
                    self._snapshot(target_directory, current, before=reason, keep_ass_sha=_ass_sha(incoming))
                _atomic_json(target_directory / "original.json", incoming)
                if artifacts is None:
                    (target_directory / "artifacts.json").unlink(missing_ok=True)
                else:
                    _atomic_json(target_directory / "artifacts.json", artifacts)
                # document.json is the active document and is written last.
                _atomic_json(target_directory / "document.json", incoming)

                committed = copy.deepcopy(index)
                committed["latest_result_document_id"] = target_id
                if target_id != media_id:
                    self._set_replacement_version_entry(committed, target_id, incoming, label)
                if source_task_id:
                    committed.setdefault("task_results", {})[source_task_id] = target_id
                    committed["invalidated_task_results"] = [
                        value for value in committed.get("invalidated_task_results", []) if value != source_task_id
                    ]
                _atomic_json(index_path, committed)
            except Exception as exc:
                rollback_error: Exception | None = None
                try:
                    for path, prior in prior_files.items():
                        if prior is None:
                            path.unlink(missing_ok=True)
                        else:
                            _atomic_bytes(path, prior)
                    if prior_index is None:
                        index_path.unlink(missing_ok=True)
                    else:
                        _atomic_bytes(index_path, prior_index)
                except Exception as restore_error:
                    rollback_error = restore_error
                if rollback_error is not None:
                    raise DocumentError(f"result commit failed and rollback failed: {rollback_error}") from exc
                raise
            return incoming

    @staticmethod
    def _set_replacement_version_entry(
        index: dict[str, Any], document_id: str, document: Mapping[str, Any], label: str | None,
    ) -> None:
        found_target = False
        for entry in index["versions"]:
            if isinstance(entry, dict) and entry.get("document_id") == document_id:
                entry.update({"label": label or "替换后的结果", "kind": "result"})
                DocumentStore._set_version_metadata(entry, document)
                found_target = True
        if not found_target:
            _media_id, version_id = DocumentStore.split_document_id(document_id)
            entry = {
                "document_id": document_id,
                "version_id": version_id or str(document.get("version_id") or ""),
                "label": label or "替换后的结果",
                "kind": "result",
            }
            DocumentStore._set_version_metadata(entry, document)
            index["versions"].append(entry)

    def preserve_conflicting_edit(
        self,
        document_id: str,
        projection: Mapping[str, Any],
        *,
        edit_baseline: Mapping[str, Any] | None,
    ) -> dict[str, Any]:
        """Keep an editor's stale draft when a new result replaced its target."""
        media_id, _version_id = self.split_document_id(document_id)
        with self._lock(media_id):
            try:
                current = self.read(document_id)
            except DocumentNotFound:
                current = None
            latest_result_id = self.latest_result_document_id(media_id)
            result_changed = current is None or current.get("result_created_at") != projection.get("result_created_at")
            result_changed = result_changed or latest_result_id != projection.get("latest_result_document_id")
            if not result_changed:
                raise RevisionConflict(int(projection.get("rev", -1)), int(current.get("rev", -1)) if current else -1)
            return self._create_version(
                media_id,
                projection,
                label="任务结果期间的编辑 · 冲突副本",
                kind="edit-conflict",
                artifacts=None,
                source_task_id=None,
                result_conflict=True,
                edit_baseline=edit_baseline,
                preserve_unknown_baseline=True,
                latest_result=False,
            )

    def _prepare_result(
        self,
        media_id: str,
        document_id: str,
        projection: Mapping[str, Any],
        *,
        current: Mapping[str, Any] | None,
        artifacts: Mapping[str, Any] | None,
        source_task_id: str | None,
        generated_track_prefixes: tuple[str, ...] = (),
        preserve_current: Mapping[str, Any] | None = None,
        preserve_user_state: bool = True,
    ) -> dict[str, Any]:
        _, key_version_id = self.split_document_id(document_id)
        incoming = self._with_segment_ids(projection)
        state_source = preserve_current if preserve_current is not None else current
        if preserve_user_state and state_source is not None:
            self._preserve_user_state(incoming, state_source, generated_track_prefixes)
        baseline = copy.deepcopy(incoming)
        incoming["video_id"] = media_id
        incoming["document_id"] = document_id
        incoming["version_id"] = key_version_id or uuid.uuid4().hex
        incoming["rev"] = int(current.get("rev", 0)) + 1 if current is not None else 0
        incoming["created_at"] = _timestamp()
        incoming["updated_at"] = _timestamp()
        incoming["result_created_at"] = incoming["updated_at"]
        incoming["edit_baseline"] = baseline
        incoming.pop("versions", None)
        incoming.pop("latest_result_document_id", None)
        if source_task_id:
            incoming["source_task_id"] = source_task_id
        return incoming

    @staticmethod
    def _aeg_document_with_surviving_references(
        extension: Any,
        document: Mapping[str, Any],
        *,
        add_unbound_rows: bool = False,
    ) -> dict[str, Any] | None:
        if not isinstance(extension, Mapping) or not isinstance(extension.get("events"), list):
            return None
        if not isinstance(extension.get("nodes"), list):
            return None
        counts: dict[str, int] = {}

        def collect(segments: Any) -> None:
            if not isinstance(segments, list):
                return
            for segment in segments:
                if not isinstance(segment, Mapping):
                    continue
                segment_id = segment.get("id")
                if isinstance(segment_id, str) and segment_id:
                    counts[segment_id] = counts.get(segment_id, 0) + 1

        collect(document.get("subtitles"))
        tracks = document.get("tracks")
        if isinstance(tracks, list):
            for track in tracks:
                if isinstance(track, Mapping):
                    collect(track.get("segs"))

        retained_events: list[Mapping[str, Any]] = []
        retained_event_ids: set[str] = set()
        for event in extension["events"]:
            if not isinstance(event, Mapping):
                return None
            segment_id = event.get("segment_id")
            if segment_id is None:
                if event.get("side") is not None:
                    return None
                event_id = event.get("id")
                if not isinstance(event_id, str) or not event_id:
                    return None
                retained_events.append(event)
                retained_event_ids.add(event_id)
                continue
            if not isinstance(segment_id, str):
                return None
            if counts.get(segment_id) != 1:
                continue
            event_id = event.get("id")
            if not isinstance(event_id, str) or not event_id:
                return None
            retained_events.append(event)
            retained_event_ids.add(event_id)

        retained_nodes: list[Mapping[str, Any]] = []
        for node in extension["nodes"]:
            if not isinstance(node, Mapping):
                return None
            if node.get("kind") == "event":
                if node.get("eventId") in retained_event_ids:
                    retained_nodes.append(node)
                continue
            retained_nodes.append(node)

        if not retained_events and not retained_nodes and not add_unbound_rows:
            return None

        result = copy.deepcopy(dict(extension))
        events = copy.deepcopy(retained_events)
        nodes = copy.deepcopy(retained_nodes)
        if add_unbound_rows:
            bindings = {
                (event.get("segment_id"), event.get("side"))
                for event in events
                if isinstance(event.get("segment_id"), str) and event.get("side") in {"ja", "zh"}
            }
            event_ids = {
                event.get("id") for event in events if isinstance(event.get("id"), str)
            }
            template = next((event for event in events if event.get("kind") == "Dialogue"), None)
            default_format = [
                "Layer", "Start", "End", "Style", "Name", "MarginL", "MarginR", "MarginV", "Effect", "Text",
            ]
            event_format = template.get("format") if isinstance(template, Mapping) else None
            required_fields = {"start", "end", "style", "text"}
            if (
                not isinstance(event_format, list)
                or not all(isinstance(item, str) for item in event_format)
                or not required_fields.issubset({item.strip().casefold() for item in event_format})
            ):
                event_format = default_format
            prefix = template.get("prefix") if isinstance(template, Mapping) else None
            if not isinstance(prefix, str) or not prefix.lstrip().casefold().startswith("dialogue:"):
                prefix = "Dialogue: "
            ending = template.get("ending") if isinstance(template, Mapping) else None
            if not isinstance(ending, str) or not ending.endswith(("\n", "\r")):
                ending = "\n"
            event_nodes: list[dict[str, Any]] = []
            row_collections = [document.get("subtitles")]
            row_collections.extend(
                track.get("segs") for track in document.get("tracks", []) if isinstance(track, Mapping)
            )
            for collection in row_collections:
                if not isinstance(collection, list):
                    continue
                for segment in collection:
                    if not isinstance(segment, Mapping):
                        continue
                    segment_id = segment.get("id")
                    if not isinstance(segment_id, str) or not segment_id:
                        continue
                    for side in ("ja", "zh"):
                        text = segment.get(side)
                        if not isinstance(text, str) or not text or (segment_id, side) in bindings:
                            continue
                        seed = uuid.uuid5(uuid.NAMESPACE_URL, f"nonoka-sub-x:aeg:{segment_id}:{side}").hex
                        event_id = f"nnk-{side}-{seed}"
                        suffix = 2
                        while event_id in event_ids:
                            event_id = f"nnk-{side}-{seed}-{suffix}"
                            suffix += 1
                        fields: dict[str, str] = {}
                        defaults = {"layer": "0", "marginl": "0", "marginr": "0", "marginv": "0"}
                        for field in event_format:
                            key = field.strip().casefold()
                            if key not in {"start", "end", "style", "text"}:
                                fields[key] = defaults.get(key, "")
                        events.append({
                            "id": event_id,
                            "kind": "Dialogue",
                            "format": copy.deepcopy(event_format),
                            "prefix": prefix,
                            "ending": ending,
                            "fields": fields,
                            "segment_id": segment_id,
                            "side": side,
                        })
                        event_ids.add(event_id)
                        bindings.add((segment_id, side))
                        event_nodes.append({"kind": "event", "eventId": event_id, "ending": ending})

            if event_nodes:
                def section_name(node: Any) -> str | None:
                    if not isinstance(node, Mapping) or not isinstance(node.get("text"), str):
                        return None
                    heading = node["text"].strip()
                    if len(heading) < 3 or not (heading.startswith("[") and heading.endswith("]")):
                        return None
                    return heading[1:-1].strip().casefold()

                event_sections = [index for index, node in enumerate(nodes) if section_name(node) == "events"]
                if not event_sections:
                    if nodes:
                        previous = nodes[-1]
                        if isinstance(previous, dict) and previous.get("kind") == "raw":
                            previous_ending = previous.get("ending")
                            if not isinstance(previous_ending, str) or not previous_ending.endswith(("\n", "\r")):
                                previous["ending"] = "\n"
                    nodes.append({"kind": "raw", "text": "[Events]", "ending": "\n"})
                    event_sections = [len(nodes) - 1]
                events_start = event_sections[-1]
                section_end = next(
                    (index for index in range(events_start + 1, len(nodes)) if section_name(nodes[index]) is not None),
                    len(nodes),
                )
                if section_end > events_start:
                    previous = nodes[section_end - 1]
                    if isinstance(previous, dict) and previous.get("kind") in {"event", "raw"}:
                        previous_ending = previous.get("ending")
                        if not isinstance(previous_ending, str) or not previous_ending.endswith(("\n", "\r")):
                            previous["ending"] = "\n"
                nodes[section_end:section_end] = event_nodes

        result["events"] = events
        result["nodes"] = nodes
        return result

    @staticmethod
    def _preserve_user_state(
        incoming: dict[str, Any],
        current: Mapping[str, Any],
        generated_track_prefixes: tuple[str, ...],
    ) -> None:
        current_tracks = copy.deepcopy(current.get("tracks", []))
        current_meta = copy.deepcopy(current.get("track_meta", incoming.get("track_meta")))
        prev_sha = (current.get("ass_import") or {}).get("sha") if isinstance(current.get("ass_import"), Mapping) else None
        next_sha = (incoming.get("ass_import") or {}).get("sha") if isinstance(incoming.get("ass_import"), Mapping) else None
        replacing_ass_file = bool(next_sha and prev_sha and next_sha != prev_sha)
        drop_prefixes = tuple(generated_track_prefixes) + (("ass",) if replacing_ass_file else ())
        if drop_prefixes:
            kept = [
                track for track in current_tracks
                if not str(track.get("id") or "").startswith(drop_prefixes)
            ]
            if replacing_ass_file:
                # Old ASS event IDs must not point into the new source.
                for track in kept:
                    for seg in track.get("segs") or ():
                        if isinstance(seg, dict) and isinstance(seg.get("ass"), dict):
                            for lane in seg["ass"].values():
                                if isinstance(lane, dict):
                                    lane.pop("src", None)
                                    lane.pop("after", None)
            incoming["tracks"] = kept + list(incoming.get("tracks") or [])
            if isinstance(current_meta, dict) and isinstance(incoming.get("track_meta"), Mapping):
                current_meta["name"] = incoming["track_meta"].get("name", current_meta.get("name"))
                if _correct_only(current) != _correct_only(incoming) and "ja" in incoming["track_meta"]:
                    current_meta["ja"] = {
                        **(current_meta.get("ja") or {}),
                        "hidden": bool(incoming["track_meta"]["ja"].get("hidden")),
                    }
        else:
            incoming["tracks"] = current_tracks
        incoming["track_meta"] = current_meta
        incoming["effects"] = copy.deepcopy(current.get("effects", incoming.get("effects", [])))
        styles = current.get("styles", incoming.get("styles"))
        if "ass_import" in incoming and styles is not None and incoming.get("styles"):
            from .screen_text import merge_missing_styles

            styles = merge_missing_styles(str(styles), str(incoming["styles"]), sync_playres=True)
        if styles is not None:
            incoming["styles"] = styles
        # An opened ASS file stays the base the export patches when a result replaces lines.
        if "ass_import" in current and "ass_import" not in incoming:
            incoming["ass_import"] = copy.deepcopy(current["ass_import"])
        if "aeg_document" not in incoming and "aeg_document" in current:
            extension = DocumentStore._aeg_document_with_surviving_references(
                current["aeg_document"], incoming, add_unbound_rows=True
            )
            if extension is not None:
                incoming["aeg_document"] = extension

    @staticmethod
    def _with_segment_ids(projection: Mapping[str, Any]) -> dict[str, Any]:
        incoming = copy.deepcopy(dict(projection))

        def assign(segments: Any) -> None:
            if not isinstance(segments, list):
                return
            for segment in segments:
                if isinstance(segment, dict) and not segment.get("id"):
                    segment["id"] = uuid.uuid4().hex

        assign(incoming.get("subtitles"))
        tracks = incoming.get("tracks")
        if isinstance(tracks, list):
            for track in tracks:
                if isinstance(track, dict):
                    assign(track.get("segs"))
        return incoming

    def _create_version(
        self,
        media_id: str,
        projection: Mapping[str, Any],
        *,
        label: str,
        kind: str,
        artifacts: Mapping[str, Any] | None,
        source_task_id: str | None,
        result_conflict: bool = False,
        edit_baseline: Mapping[str, Any] | None = None,
        preserve_unknown_baseline: bool = False,
        latest_result: bool = True,
        current: Mapping[str, Any] | None = None,
        preserve_user_state: bool = True,
        generated_track_prefixes: tuple[str, ...] = (),
    ) -> dict[str, Any]:
        version_id = uuid.uuid4().hex
        document_id = self.version_document_id(media_id, version_id)
        incoming = self._prepare_result(
            media_id, document_id, projection, current=None,
            artifacts=artifacts, source_task_id=source_task_id,
            generated_track_prefixes=generated_track_prefixes,
            preserve_current=current,
            preserve_user_state=preserve_user_state,
        )
        incoming["version_kind"] = kind
        incoming["version_label"] = label
        if result_conflict:
            incoming["result_conflict"] = True
        if edit_baseline is not None:
            incoming["edit_baseline"] = copy.deepcopy(dict(edit_baseline))
        elif preserve_unknown_baseline:
            incoming.pop("edit_baseline", None)
        directory = self.directory(document_id)
        directory.mkdir(parents=True, exist_ok=False)
        try:
            _atomic_json(directory / "original.json", incoming)
            _atomic_json(directory / "document.json", incoming)
            if artifacts is not None:
                _atomic_json(directory / "artifacts.json", artifacts)
            versions = self._read_version_index(media_id)
            entry = self._version_entry(incoming, label=label, kind=kind)
            versions["versions"].append(entry)
            if latest_result:
                versions["latest_result_document_id"] = document_id
            if source_task_id:
                versions.setdefault("task_results", {})[source_task_id] = document_id
                versions["invalidated_task_results"] = [
                    value for value in versions.get("invalidated_task_results", []) if value != source_task_id
                ]
            _atomic_json(self._version_index_path(media_id), versions)
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise
        return incoming

    @staticmethod
    def _version_entry(document: Mapping[str, Any], *, label: str, kind: str) -> dict[str, Any]:
        entry = {
            "document_id": str(document.get("document_id") or ""),
            "version_id": str(document.get("version_id") or ""),
            "label": label,
            "kind": kind,
        }
        DocumentStore._set_version_metadata(entry, document)
        return entry

    @staticmethod
    def _set_version_metadata(entry: dict[str, Any], document: Mapping[str, Any]) -> None:
        """Copy only persisted per-version provenance and timestamps into an index summary."""
        source = document.get("version_source")
        if isinstance(source, Mapping) and source.get("kind"):
            source_value = copy.deepcopy(dict(source))
        elif document.get("source_task_id"):
            # This marker predates version_source and reliably identifies a task result.
            source_value = {"kind": "ai-generated"}
        else:
            source_value = None
        if source_value is None:
            entry.pop("version_source", None)
        else:
            entry["version_source"] = source_value

        for key in ("created_at", "archived_at"):
            value = document.get(key)
            if isinstance(value, str) and value.strip():
                entry[key] = value
            else:
                entry.pop(key, None)

    def _version_index_path(self, media_id: str) -> Path:
        return self.root / media_id / "versions.json"

    def _read_version_index(self, media_id: str) -> dict[str, Any]:
        path = self._version_index_path(media_id)
        try:
            value = _read_json_when_free(path)
        except FileNotFoundError:
            return {"schema": 1, "versions": [], "latest_result_document_id": None, "task_results": {}}
        if not isinstance(value, dict) or not isinstance(value.get("versions"), list):
            raise DocumentError(f"version index for {media_id!r} is invalid")
        value.setdefault("task_results", {})
        value.setdefault("invalidated_task_results", [])
        return value

    def _read_task_result(
        self,
        media_id: str,
        result_document_id: str,
        source_task_id: str,
        index: Mapping[str, Any],
    ) -> dict[str, Any]:
        """Resolve a task to its own document after later replacements.

        A result that replaced the current draft shares its document id with
        future results. Its native revision snapshot retains the immutable
        task marker. Older replacement archives are also searched so indexes
        written by the former replacement-version flow remain readable.
        """
        try:
            document = self.read(result_document_id)
        except DocumentNotFound:
            document = None
        if document is not None and document.get("source_task_id") == source_task_id:
            return document

        if result_document_id == media_id:
            history = self.directory(media_id) / "history"
            for path in sorted(history.glob("*.json"), reverse=True):
                try:
                    snapshot = _read_json_when_free(path)
                except (OSError, json.JSONDecodeError):
                    continue
                if isinstance(snapshot, dict) and snapshot.get("source_task_id") == source_task_id:
                    return snapshot

            for entry in index.get("versions", []):
                if not isinstance(entry, Mapping):
                    continue
                document_id = str(entry.get("document_id") or "")
                if not document_id or document_id == result_document_id:
                    continue
                try:
                    snapshot = self.read(document_id)
                except (DocumentNotFound, DocumentError):
                    continue
                if snapshot.get("source_task_id") == source_task_id:
                    return snapshot

        raise DocumentNotFound(result_document_id)

    def retained_versions(self, media_id: str) -> list[dict[str, Any]]:
        self.split_document_id(media_id)
        if "--v--" in media_id:
            raise DocumentError("versions require a media id")
        index = self._read_version_index(media_id)
        return copy.deepcopy(index["versions"])

    def version_options(self, media_id: str) -> list[dict[str, Any]]:
        options: list[dict[str, Any]] = []
        try:
            current = self.read(media_id)
        except DocumentNotFound:
            current = None
        if current is not None:
            current_option = {
                "document_id": media_id,
                "version_id": str(current.get("version_id") or ""),
                "label": "当前版本",
                "kind": "current",
                "current": True,
            }
            self._set_version_metadata(current_option, current)
            options.append(current_option)
        for entry in self.retained_versions(media_id):
            if not isinstance(entry, Mapping):
                continue
            document_id = str(entry.get("document_id") or "")
            try:
                document = self.read(document_id)
            except (DocumentNotFound, DocumentError):
                continue
            option = copy.deepcopy(dict(entry))
            self._set_version_metadata(option, document)
            options.append(option)
        return options

    def backup_options(self, media_id: str) -> list[dict[str, Any]]:
        """Return readable recovery sources without turning them into active versions."""
        self.split_document_id(media_id)
        if "--v--" in media_id:
            raise DocumentError("backups require a media id")

        with self._lock(media_id):
            options: list[dict[str, Any]] = []
            directory = self.directory(media_id)
            original_path = directory / "original.json"
            try:
                original = _read_json_when_free(original_path)
            except (OSError, json.JSONDecodeError):
                original = None
            if isinstance(original, dict) and isinstance(original.get("subtitles"), list):
                options.append({
                    "id": "original",
                    "kind": "original",
                    "label": "原始稿",
                    "rev": _backup_revision(original, 0),
                    "created_at": str(original.get("created_at") or ""),
                })

            history = directory / "history"
            for path in sorted(history.glob("*.json"), reverse=True):
                revision_text = path.stem
                if len(revision_text) != 8 or not revision_text.isdigit():
                    continue
                try:
                    snapshot = _read_json_when_free(path)
                except (OSError, json.JSONDecodeError):
                    continue
                if not isinstance(snapshot, dict) or not isinstance(snapshot.get("subtitles"), list):
                    continue
                revision = _backup_revision(snapshot, int(revision_text))
                updated_at = str(snapshot.get("updated_at") or "")
                options.append({
                    "id": f"history:{revision_text}",
                    "kind": "history",
                    "label": f"自动备份 · 修订 {revision}",
                    "rev": revision,
                    "created_at": updated_at,
                })

            for entry in self.retained_versions(media_id):
                if not isinstance(entry, Mapping):
                    continue
                document_id = str(entry.get("document_id") or "")
                if not document_id or document_id == media_id:
                    continue
                try:
                    archive_media_id, version_id = self.split_document_id(document_id)
                except DocumentError:
                    continue
                if archive_media_id != media_id or version_id is None:
                    continue
                try:
                    archive = self.read(document_id)
                except (DocumentError, OSError, json.JSONDecodeError):
                    continue
                if not isinstance(archive.get("subtitles"), list):
                    continue
                options.append({
                    "id": f"version:{version_id}",
                    "kind": str(entry.get("kind") or "version"),
                    "label": str(entry.get("label") or entry.get("version_label") or "旧稿"),
                    "rev": _backup_revision(archive, int(entry.get("rev", 0))),
                    "created_at": str(entry.get("created_at") or entry.get("archived_at") or ""),
                })
            return options

    def read_backup(self, media_id: str, backup_id: str, *, expected_rev: int) -> dict[str, Any]:
        """Read an unsaved draft against the current revision without publishing it."""
        self.split_document_id(media_id)
        if "--v--" in media_id:
            raise DocumentError("backups require a media id")

        if backup_id == "original":
            source_path = self.directory(media_id) / "original.json"
        elif backup_id.startswith("history:"):
            revision_text = backup_id.removeprefix("history:")
            if len(revision_text) != 8 or not revision_text.isdigit():
                raise DocumentError("backup id is invalid")
            source_path = self.directory(media_id) / "history" / f"{revision_text}.json"
        elif backup_id.startswith("version:"):
            version_id = backup_id.removeprefix("version:")
            if len(version_id) != 32 or any(char not in "0123456789abcdef" for char in version_id):
                raise DocumentError("backup id is invalid")
            source_path = self.directory(self.version_document_id(media_id, version_id)) / "document.json"
        else:
            raise DocumentError("backup id is invalid")

        with self._lock(media_id):
            current = self.read(media_id)
            actual = int(current.get("rev", 0))
            if expected_rev != actual:
                raise RevisionConflict(expected_rev, actual)
            try:
                backup = _read_json_when_free(source_path)
            except (FileNotFoundError, OSError, json.JSONDecodeError) as exc:
                raise DocumentNotFound(backup_id) from exc
            if not isinstance(backup, dict):
                raise DocumentError(f"backup {backup_id!r} is not a JSON object")

            draft = copy.deepcopy(backup)
            draft.pop(_BEFORE_KEY, None)
            for key in ("version_id", "created_at", "updated_at", "source", "fp"):
                if key in current:
                    draft[key] = current[key]
                else:
                    draft.pop(key, None)
            draft.update(video_id=media_id, document_id=media_id, rev=actual)
            return draft

    def latest_result_document_id(self, media_id: str) -> str | None:
        value = self._read_version_index(media_id).get("latest_result_document_id")
        return str(value) if value else None

    def clear_task_result(self, media_id: str, task_id: str) -> None:
        """Allow an explicitly retried task to commit a fresh result."""
        self.split_document_id(media_id)
        if "--v--" in media_id:
            raise DocumentError("task results require a media id")
        with self._lock(media_id):
            index = self._read_version_index(media_id)
            task_results = index.get("task_results", {})
            result_document_id = task_results.get(task_id) if isinstance(task_results, dict) else None
            candidates = {media_id}
            if result_document_id:
                candidates.add(str(result_document_id))
            candidates.update(
                str(entry.get("document_id"))
                for entry in index.get("versions", [])
                if isinstance(entry, dict) and entry.get("document_id")
            )
            # Clear the old source marker before removing the task index. A
            # fresh result interrupted before its final index write can then
            # be recognized by its source_task_id and repair the index.
            for document_id in candidates:
                directory = self.directory(document_id)
                for name in ("original.json", "document.json"):
                    path = directory / name
                    try:
                        value = _read_json_when_free(path)
                    except (FileNotFoundError, OSError, json.JSONDecodeError):
                        continue
                    if not isinstance(value, dict) or value.get("source_task_id") != task_id:
                        continue
                    value.pop("source_task_id", None)
                    _atomic_json(path, value)
            if isinstance(task_results, dict):
                task_results.pop(task_id, None)
            invalidated = set(index.get("invalidated_task_results", []))
            invalidated.add(task_id)
            index["invalidated_task_results"] = sorted(invalidated)
            for entry in index.get("versions", []):
                if isinstance(entry, dict) and entry.get("replaced_by_task_id") == task_id:
                    entry.pop("replaced_by_task_id", None)
            self._restore_version_index(media_id, index)

    def _restore_version_index(self, media_id: str, index: Mapping[str, Any]) -> None:
        path = self._version_index_path(media_id)
        if (
            index.get("versions") or index.get("latest_result_document_id")
            or index.get("task_results") or index.get("invalidated_task_results")
        ):
            _atomic_json(path, dict(index))
        else:
            path.unlink(missing_ok=True)

    def save(
        self,
        video_id: str,
        *,
        expected_rev: int,
        subtitles: list[dict[str, Any]],
        tracks: list[dict[str, Any]] | None = None,
        track_meta: Mapping[str, Any] | None = None,
        effects: list[dict[str, Any]] | None = None,
        styles: str | None = None,
        ass_document: Mapping[str, Any] | None = None,
        aeg_document: Mapping[str, Any] | None = None,
        project_metadata: Mapping[str, Any] | None = None,
        import_role: str | None = None,
        original_output_enabled: bool | None = None,
        nnk_k_source_segment_ids: list[str] | None = None,
        effect_ownership: Any = ...,
        title: str | None = None,
        backup_draft: Mapping[str, Any] | None = None,
        aeg_styles_authoritative: bool = False,
        reason: str = "",
    ) -> dict[str, Any]:
        media_id, _version_id = self.split_document_id(video_id)
        with self._lock(media_id):
            current = self.read(video_id)
            actual = int(current.get("rev", 0))
            if expected_rev != actual:
                raise RevisionConflict(expected_rev, actual)
            backup_sha = _ass_sha(backup_draft) if backup_draft is not None else ""
            self._snapshot(self.directory(video_id), current, before=reason, keep_ass_sha=backup_sha)
            updated = copy.deepcopy(current)
            if backup_draft is not None:
                # The pre-save snapshot retains the task result. User-restored
                # content must not be returned as that task on a later retry.
                updated.pop("source_task_id", None)
                for key in ("version_source", "projection", "edit_baseline", "nnk_k_source_segment_ids", "effect_ownership", "ass_import"):
                    if key in backup_draft:
                        updated[key] = copy.deepcopy(backup_draft[key])
                    else:
                        updated.pop(key, None)
                for key in ("project_metadata", "import_role", "original_output_enabled",
                            "ass_document", "aeg_document"):
                    updated.pop(key, None)
            updated["subtitles"] = copy.deepcopy(subtitles)
            if tracks is not None:
                updated["tracks"] = copy.deepcopy(tracks)
            if track_meta is not None:
                updated["track_meta"] = copy.deepcopy(dict(track_meta))
            if effects is not None:
                updated["effects"] = copy.deepcopy(effects)
            if styles is not None:
                updated["styles"] = styles
            # 保留旧开发文档的完整 ASS 字段，直到 Aeg 首次按新合同保存。
            if ass_document is not None:
                updated["ass_document"] = copy.deepcopy(dict(ass_document))
            if aeg_document is not None:
                # 新合同把共有正文留在字幕行，Aeg 独有 Event 元数据放在同一根对象下。
                if (not aeg_styles_authoritative and backup_draft is None
                        and aeg_document == current.get("aeg_document")):
                    _preserve_mapped_empty_styles(current, updated)
                updated["aeg_document"] = copy.deepcopy(dict(aeg_document))
                updated.pop("ass_document", None)
            if project_metadata is not None:
                updated["project_metadata"] = copy.deepcopy(dict(project_metadata))
            if import_role is not None:
                updated["import_role"] = import_role
            if original_output_enabled is not None:
                updated["original_output_enabled"] = original_output_enabled
            if nnk_k_source_segment_ids is not None:
                updated["nnk_k_source_segment_ids"] = list(nnk_k_source_segment_ids)
            if effect_ownership is not ...:
                if effect_ownership is None:
                    updated.pop("effect_ownership", None)
                else:
                    updated["effect_ownership"] = str(effect_ownership)
            if title is not None:
                updated["title"] = title
            updated["rev"] = actual + 1
            updated["updated_at"] = _timestamp()
            _atomic_json(self.directory(video_id) / "document.json", updated)
            return updated

    def replace_generated_tracks(
        self,
        video_id: str,
        prefix: str,
        tracks: list[dict[str, Any]],
        *,
        keep: Any = None,
        skeleton: Mapping[str, Any] | None = None,
        extra_styles: str | None = None,
    ) -> dict[str, Any]:
        """Put `tracks` in place of the document's tracks whose id starts with `prefix`; nothing else changes.

        An add-on's own tracks (the on-screen text's `ocr*`): the default track, the user's tracks,
        the effects, existing styles and `artifacts.json` stay as they are. When `extra_styles` is
        provided, any style names not yet present in `styles` are appended without overwriting user
        styles. `keep(track)` says which of the old prefixed tracks to keep anyway (the user edited
        them): those get an id of the user's kind (`t` + the old id) and lose their `source`, so a
        later run leaves them alone too. Without a document yet, `skeleton` (an empty projection)
        is made the document first.
        """

        with self._lock(video_id):
            directory = self.directory(video_id)
            path = directory / "document.json"
            if not path.exists():
                if skeleton is None:
                    raise DocumentNotFound(video_id)
                self.create(video_id, skeleton)
            current = self.read(video_id)
            kept: list[dict[str, Any]] = []
            taken = {str(track.get("id") or "") for track in current.get("tracks") or ()}
            for track in copy.deepcopy(current.get("tracks") or []):
                track_id = str(track.get("id") or "")
                if not track_id.startswith(prefix):
                    kept.append(track)
                    continue
                if keep is not None and keep(track):
                    new_id = f"t{track_id}"
                    while new_id in taken:
                        new_id = f"t{new_id}"
                    taken.add(new_id)
                    track["id"] = new_id
                    track.pop("source", None)
                    kept.append(track)
            self._snapshot(directory, current)
            updated = copy.deepcopy(current)
            updated["tracks"] = kept + copy.deepcopy(tracks)
            if "aeg_document" in updated:
                extension = self._aeg_document_with_surviving_references(
                    updated["aeg_document"], updated
                )
                if extension is None:
                    updated.pop("aeg_document", None)
                else:
                    updated["aeg_document"] = extension
            if extra_styles:
                from .screen_text import merge_missing_styles

                updated["styles"] = merge_missing_styles(str(updated.get("styles") or ""), extra_styles)
            updated["rev"] = int(current.get("rev", 0)) + 1
            updated["updated_at"] = _timestamp()
            _atomic_json(path, updated)
            return updated

    def import_ass(
        self,
        video_id: str,
        projection: Mapping[str, Any],
        *,
        text: str,
        ref: Mapping[str, Any],
    ) -> dict[str, Any]:
        """Replace the current document with an opened ASS file and snapshot the previous draft."""

        media_id, version_id = self.split_document_id(video_id)
        if version_id is not None:
            raise DocumentError("ASS import requires the current document")
        with self._lock(media_id):
            directory = self.directory(media_id)
            path = directory / "document.json"
            sha = self.store_ass_text(media_id, text)
            incoming = copy.deepcopy(dict(projection))
            incoming["video_id"] = media_id
            incoming["document_id"] = media_id
            incoming["version_id"] = uuid.uuid4().hex
            incoming["ass_import"] = {**copy.deepcopy(dict(ref)), "sha": sha}
            incoming["updated_at"] = _timestamp()
            if path.exists():
                current = self.read(media_id)
                incoming["rev"] = int(current.get("rev", 0)) + 1
                incoming["created_at"] = current.get("created_at", _timestamp())
                # The new source is already on disk but not yet referenced by document.json.
                self._snapshot(directory, current, before="import", keep_ass_sha=sha)
            else:
                incoming["rev"] = 0
                incoming["created_at"] = _timestamp()
            # Clear pending projection state before publishing the new document. If a
            # file is locked or the commit fails, the old draft still owns that state.
            removed: dict[Path, bytes] = {}
            try:
                for pending in (directory / "axis.json", directory / "projection-intent.json"):
                    try:
                        prior = pending.read_bytes()
                        pending.unlink()
                    except FileNotFoundError:
                        continue
                    removed[pending] = prior
                if incoming["rev"] == 0:
                    _atomic_json(directory / "original.json", incoming)
                _atomic_json(path, incoming)
            except Exception:
                for pending, prior in removed.items():
                    _atomic_bytes(pending, prior)
                raise
            return incoming

    def store_ass_text(self, video_id: str, text: str) -> str:
        """Keep an ASS file's decoded text beside the video's document; returns its sha."""

        media_id, _ = self.split_document_id(video_id)
        with self._lock(media_id):
            sha = hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
            source = self.directory(media_id) / "ass" / f"{sha}.ass"
            if not source.is_file():
                source.parent.mkdir(parents=True, exist_ok=True)
                fd, temporary_name = tempfile.mkstemp(prefix=f".{sha}.", suffix=".tmp", dir=source.parent)
                temporary = Path(temporary_name)
                try:
                    with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
                        stream.write(text)
                        stream.flush()
                        os.fsync(stream.fileno())
                    _replace_when_free(temporary, source)
                finally:
                    temporary.unlink(missing_ok=True)
            return sha

    def ass_source(self, video_id: str, *, sha: str | None = None) -> tuple[str, str] | None:
        """Read the ASS source of the current document or of a selected recovery draft."""

        media_id, _ = self.split_document_id(video_id)
        with self._lock(media_id):
            if sha is None:
                ref = self.read(video_id).get("ass_import")
                sha = str(ref.get("sha") or "") if isinstance(ref, Mapping) else ""
            if not _ASS_SHA_RE.fullmatch(sha):
                return None
            try:
                with (self.directory(media_id) / "ass" / f"{sha}.ass").open(encoding="utf-8", newline="") as stream:
                    return sha, stream.read()
            except FileNotFoundError:
                return None

    def write_peaks(self, video_id: str, peaks: Mapping[str, Any]) -> None:
        with self._lock(video_id):
            _atomic_json(self.directory(video_id) / "peaks.json", dict(peaks))

    def versions(self, video_id: str) -> list[dict[str, Any]]:
        """The document's earlier versions, newest first."""

        media_id, _ = self.split_document_id(video_id)
        with self._lock(media_id):
            index = self._history_index(self.directory(video_id), self.read(video_id))
            return [
                {"rev": rev, **{key: entry[key] for key in ("saved_at", "lines", "before")}}
                for rev, entry in sorted(index.items(), reverse=True)
            ]

    def version(self, video_id: str, rev: int) -> dict[str, Any]:
        path = self.directory(video_id) / "history" / f"{int(rev):08d}.json"
        try:
            value = _read_json_when_free(path)
        except FileNotFoundError as exc:
            raise VersionNotFound(f"{video_id} has no version {rev}") from exc
        if not isinstance(value, dict):
            raise DocumentError(f"version {rev} of {video_id!r} is not a JSON object")
        value.pop(_BEFORE_KEY, None)
        return value

    def restore(self, video_id: str, rev: int, *, expected_rev: int) -> dict[str, Any]:
        """Make an earlier version the document again; the current one goes to history first."""

        media_id, _ = self.split_document_id(video_id)
        with self._lock(media_id):
            current = self.read(video_id)
            actual = int(current.get("rev", 0))
            if expected_rev != actual:
                raise RevisionConflict(expected_rev, actual)
            restored = self.version(video_id, rev)
            # These follow the media, which may have been renamed or moved since
            for key in ("video_id", "title", "source", "fp", "created_at"):
                if key in current:
                    restored[key] = current[key]
            # A user-restored draft must not masquerade as a replayed task result.
            restored.pop("source_task_id", None)
            restored["rev"] = actual + 1
            restored["updated_at"] = _timestamp()
            directory = self.directory(video_id)
            # Written before pruning: the restored version's own snapshot may be the one that goes
            self._write_snapshot(directory, current, "restore")
            _atomic_json(directory / "document.json", restored)
            self._prune_history(directory, restored)
            return restored

    def _snapshot(self, directory: Path, document: Mapping[str, Any], *, before: str = "", keep_ass_sha: str = "") -> None:
        self._write_snapshot(directory, document, before)
        self._prune_history(directory, None, keep_ass_sha=keep_ass_sha)

    def _write_snapshot(self, directory: Path, document: Mapping[str, Any], before: str) -> None:
        revision = int(document.get("rev", 0))
        value = {**document, _BEFORE_KEY: before} if before else document
        _atomic_json(directory / "history" / f"{revision:08d}.json", value)

    def _history_index(self, directory: Path, current: Mapping[str, Any] | None) -> dict[int, dict[str, Any]]:
        """Summaries of every snapshot by revision, cached in `history-index.json`."""

        path = directory / "history-index.json"
        try:
            cached = _read_json_when_free(path)
        except (OSError, ValueError):
            cached = None
        if not isinstance(cached, dict):
            cached = {}
        index: dict[int, dict[str, Any]] = {}
        for snapshot in (directory / "history").glob("*.json"):
            if not snapshot.stem.isdigit():
                continue
            entry = cached.get(snapshot.stem)
            stat = snapshot.stat()
            if not isinstance(entry, dict) or (entry.get("size"), entry.get("mtime")) != (stat.st_size, stat.st_mtime_ns):
                try:
                    entry = _history_entry(_read_json_when_free(snapshot), snapshot)
                except (OSError, ValueError, AttributeError, TypeError):
                    continue  # unreadable: not offered, and left on disk
            index[int(snapshot.stem)] = entry
        # Snapshots from before `history_before`: a changed ASS file means an import replaced them.
        # Kept in the cache, since the next version it is told by may be pruned first.
        shas = {rev: entry["ass"] for rev, entry in index.items()}
        if current is not None:
            shas[int(current.get("rev", 0))] = _ass_sha(current)
        for rev, entry in index.items():
            if not entry["before"] and shas.get(rev + 1) and shas[rev + 1] != entry["ass"]:
                index[rev] = {**entry, "before": "import"}
        fresh = {f"{rev:08d}": entry for rev, entry in index.items()}
        if fresh != cached:
            _atomic_json(path, fresh)
        return index

    def _prune_history(self, directory: Path, current: Mapping[str, Any] | None, *, keep_ass_sha: str = "") -> None:
        if len(list((directory / "history").glob("*.json"))) <= self.history_limit:
            return
        index = self._history_index(directory, current)
        kept = sorted(rev for rev, entry in index.items() if entry["before"] in _KEPT_BEFORE)
        plain = sorted(set(index) - set(kept))
        stale = kept[:-_KEPT_LIMIT] + plain[: -self.history_limit]
        for rev in stale:
            try:
                (directory / "history" / f"{rev:08d}.json").unlink(missing_ok=True)
            except OSError:
                # A Windows reader may temporarily hold the old snapshot open.
                continue
        if stale:
            self._prune_ass_blobs(directory, keep_ass_sha=keep_ass_sha)

    def _prune_ass_blobs(self, directory: Path, *, keep_ass_sha: str) -> None:
        ass_dir = directory / "ass"
        if not ass_dir.is_dir():
            return
        # Restoring the oldest snapshot can remove it before the new current document is published.
        referenced = {keep_ass_sha} if _ASS_SHA_RE.fullmatch(keep_ass_sha) else set()
        if self._task_ass_sources is not None:
            try:
                referenced.update(self._task_ass_sources(directory.name))
            except (OSError, ValueError):
                return
        candidates = [directory / "document.json", directory / "original.json", directory / "axis.json"]
        candidates.extend((directory / "history").glob("*.json"))
        # The existing recovery picker can also open retained versions of this media.
        for version in (directory / "versions").glob("*"):
            candidates.extend((version / "document.json", version / "original.json"))
            candidates.extend((version / "history").glob("*.json"))
        for record_path in candidates:
            if not record_path.is_file():
                continue
            try:
                data = _read_json_when_free(record_path)
            except (OSError, ValueError):
                return  # abort pruning if any record cannot be read safely
            if not isinstance(data, Mapping):
                continue
            for ref in (data.get("ass_import"), data.get("ass")):
                if isinstance(ref, Mapping):
                    sha = str(ref.get("sha") or "")
                    if _ASS_SHA_RE.fullmatch(sha):
                        referenced.add(sha)
        for blob in ass_dir.glob("*.ass"):
            if blob.stem not in referenced:
                blob.unlink(missing_ok=True)

