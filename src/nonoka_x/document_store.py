"""Atomic local EditDocument storage with optimistic revisions and history."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

_ASS_SHA_RE = re.compile(r"^[0-9a-f]{16}$")

#: Snapshot field saying what replaced that version; never part of a live document.
_BEFORE_KEY = "history_before"
#: Versions a whole new document replaced: kept apart from `history_limit`, the newest few.
_KEPT_BEFORE = frozenset({"import", "task"})
_KEPT_LIMIT = 20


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


def _ass_sha(document: Mapping[str, Any]) -> str:
    ref = document.get("ass_import")
    return str(ref.get("sha") or "") if isinstance(ref, Mapping) else ""


def _version_entry(document: Mapping[str, Any], path: Path) -> dict[str, Any]:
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


class DocumentStore:
    def __init__(self, root: str | Path, *, history_limit: int = 100) -> None:
        self.root = Path(root).expanduser().resolve()
        self.history_limit = max(1, history_limit)
        self._locks_guard = threading.Lock()
        self._locks: dict[str, threading.RLock] = {}

    def _lock(self, video_id: str) -> threading.RLock:
        with self._locks_guard:
            return self._locks.setdefault(video_id, threading.RLock())

    def directory(self, video_id: str) -> Path:
        if not video_id or any(part in {"", ".", ".."} for part in Path(video_id).parts) or len(Path(video_id).parts) != 1:
            raise DocumentError("video_id must be one safe path component")
        return self.root / video_id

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
        """Write a projection as the video's document.

        Replacing an existing one keeps what the person made of it -- their
        tracks, effects and styles -- around the new subtitles. Tracks whose id
        starts with one of `generated_track_prefixes` are the projection's own
        (speaker tracks from an axis or from diarization): those are replaced
        by the incoming ones, since keeping the old ones beside the new main
        lane would show every line twice, or a stale split of them.
        """

        with self._lock(video_id):
            directory = self.directory(video_id)
            path = directory / "document.json"
            incoming = copy.deepcopy(dict(projection))
            incoming["video_id"] = video_id
            incoming.setdefault("created_at", _timestamp())
            incoming["updated_at"] = _timestamp()
            if path.exists():
                if not replace_default:
                    raise DocumentError(f"document {video_id!r} already exists")
                current = self.read(video_id)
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
                        # Strip stale event-id bindings from kept user tracks so old `eN` ids cannot collide with the new ASS file
                        for track in kept:
                            for seg in track.get("segs") or ():
                                if isinstance(seg, dict) and isinstance(seg.get("ass"), dict):
                                    for lane in seg["ass"].values():
                                        if isinstance(lane, dict):
                                            lane.pop("src", None)
                                            lane.pop("after", None)
                    incoming["tracks"] = kept + list(incoming.get("tracks") or [])
                    # The main lane's styles are the person's; its name says
                    # whose lines it now holds.
                    if isinstance(current_meta, dict) and isinstance(incoming.get("track_meta"), Mapping):
                        current_meta["name"] = incoming["track_meta"].get("name", current_meta.get("name"))
                        # A run that changes what the source lane holds (a translation's
                        # original, a correct-only run's transcript) also changes whether
                        # it belongs in the export; only that lane's style stays the person's.
                        if _correct_only(current) != _correct_only(incoming) and "ja" in incoming["track_meta"]:
                            current_meta["ja"] = {
                                **(current_meta.get("ja") or {}),
                                "hidden": bool(incoming["track_meta"]["ja"].get("hidden")),
                            }
                else:
                    incoming["tracks"] = current_tracks
                incoming["track_meta"] = current_meta
                incoming["effects"] = copy.deepcopy(current.get("effects", incoming.get("effects", [])))
                # 样式表跟着视频走，重新投影只换字幕内容，不该把用户调好的样式冲掉
                styles = current.get("styles", incoming.get("styles"))
                # A run on an ASS axis brings the file's styles and PlayRes: its events are written
                # in them, so missing styles join the person's sheet and PlayRes matches the ASS file.
                if "ass_import" in incoming and styles is not None and incoming.get("styles"):
                    from .screen_text import merge_missing_styles

                    styles = merge_missing_styles(str(styles), str(incoming["styles"]), sync_playres=True)
                if styles is not None:
                    incoming["styles"] = styles
                # An opened ASS file stays the base the export patches: a new run replaces
                # lines, not the file around them.
                if "ass_import" in current and "ass_import" not in incoming:
                    incoming["ass_import"] = copy.deepcopy(current["ass_import"])
                incoming["rev"] = int(current.get("rev", 0)) + 1
                incoming["created_at"] = current.get("created_at", incoming["created_at"])
                self._snapshot(directory, current, before=reason)
            else:
                incoming["rev"] = 0
                _atomic_json(directory / "original.json", incoming)
            _atomic_json(path, incoming)
            if artifacts is not None:
                _atomic_json(directory / "artifacts.json", artifacts)
            return incoming

    def save(
        self,
        video_id: str,
        *,
        expected_rev: int,
        subtitles: list[dict[str, Any]],
        tracks: list[dict[str, Any]] | None = None,
        track_meta: Mapping[str, Any] | None = None,
        effects: list[dict[str, Any]] | None = None,
        title: str | None = None,
        styles: str | None = None,
        reason: str = "",
    ) -> dict[str, Any]:
        with self._lock(video_id):
            current = self.read(video_id)
            actual = int(current.get("rev", 0))
            if expected_rev != actual:
                raise RevisionConflict(expected_rev, actual)
            self._snapshot(self.directory(video_id), current, before=reason)
            updated = copy.deepcopy(current)
            updated["subtitles"] = copy.deepcopy(subtitles)
            if tracks is not None:
                updated["tracks"] = copy.deepcopy(tracks)
            if track_meta is not None:
                updated["track_meta"] = copy.deepcopy(dict(track_meta))
            if effects is not None:
                updated["effects"] = copy.deepcopy(effects)
            if title is not None:
                updated["title"] = title
            if styles is not None:
                updated["styles"] = styles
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
        """Make an opened ASS file the video's document, replacing whatever was there.

        The file itself is kept beside the document as `ass/<sha>.ass` (UTF-8), not inside it:
        it can carry megabytes of attached fonts, and every save would copy them into history.
        The document holds `ass_import` -- the sha plus `ref` (file name, encoding, BOM,
        passthrough ranges) -- so the editor can parse the file again and patch it on export.
        Unlike `create`, nothing of the old document is kept: the file defines the tracks,
        styles and lines. The old one goes to history.
        """

        with self._lock(video_id):
            directory = self.directory(video_id)
            path = directory / "document.json"
            sha = self.store_ass_text(video_id, text)
            incoming = copy.deepcopy(dict(projection))
            incoming["video_id"] = video_id
            incoming["ass_import"] = {**copy.deepcopy(dict(ref)), "sha": sha}
            incoming["updated_at"] = _timestamp()
            if path.exists():
                current = self.read(video_id)
                incoming["rev"] = int(current.get("rev", 0)) + 1
                incoming["created_at"] = current.get("created_at", _timestamp())
                self._snapshot(directory, current, before="import")
            else:
                incoming["rev"] = 0
                incoming["created_at"] = _timestamp()
                _atomic_json(directory / "original.json", incoming)
            _atomic_json(path, incoming)
            return incoming

    def store_ass_text(self, video_id: str, text: str) -> str:
        """Keep an ASS file's decoded text beside the video's document; returns its sha."""

        with self._lock(video_id):
            sha = hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
            source = self.directory(video_id) / "ass" / f"{sha}.ass"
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

    def ass_source(self, video_id: str) -> tuple[str, str] | None:
        """The opened ASS file the document patches, as (sha, text); None when it has none."""

        with self._lock(video_id):
            ref = self.read(video_id).get("ass_import")
            sha = str(ref.get("sha") or "") if isinstance(ref, Mapping) else ""
            if not _ASS_SHA_RE.match(sha):
                return None
            try:
                with (self.directory(video_id) / "ass" / f"{sha}.ass").open(encoding="utf-8", newline="") as stream:
                    return sha, stream.read()
            except FileNotFoundError:
                return None

    def write_peaks(self, video_id: str, peaks: Mapping[str, Any]) -> None:
        with self._lock(video_id):
            _atomic_json(self.directory(video_id) / "peaks.json", dict(peaks))

    def versions(self, video_id: str) -> list[dict[str, Any]]:
        """The document's earlier versions, newest first."""

        with self._lock(video_id):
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

        with self._lock(video_id):
            current = self.read(video_id)
            actual = int(current.get("rev", 0))
            if expected_rev != actual:
                raise RevisionConflict(expected_rev, actual)
            restored = self.version(video_id, rev)
            # These follow the media, which may have been renamed or moved since
            for key in ("video_id", "title", "source", "fp", "created_at"):
                if key in current:
                    restored[key] = current[key]
            restored["rev"] = actual + 1
            restored["updated_at"] = _timestamp()
            directory = self.directory(video_id)
            # Written before pruning: the restored version's own snapshot may be the one that goes
            self._write_snapshot(directory, current, "restore")
            _atomic_json(directory / "document.json", restored)
            self._prune_history(directory, restored)
            return restored

    def _snapshot(self, directory: Path, document: Mapping[str, Any], *, before: str = "") -> None:
        self._write_snapshot(directory, document, before)
        self._prune_history(directory, None)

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
                    entry = _version_entry(_read_json_when_free(snapshot), snapshot)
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

    def _prune_history(self, directory: Path, current: Mapping[str, Any] | None) -> None:
        if len(list((directory / "history").glob("*.json"))) <= self.history_limit:
            return
        index = self._history_index(directory, current)
        kept = sorted(rev for rev, entry in index.items() if entry["before"] in _KEPT_BEFORE)
        plain = sorted(set(index) - set(kept))
        stale = kept[:-_KEPT_LIMIT] + plain[: -self.history_limit]
        for rev in stale:
            (directory / "history" / f"{rev:08d}.json").unlink(missing_ok=True)
        if stale:
            self._prune_ass_blobs(directory)

    def _prune_ass_blobs(self, directory: Path) -> None:
        ass_dir = directory / "ass"
        if not ass_dir.is_dir():
            return
        referenced: set[str] = set()
        candidates = [directory / "document.json", directory / "original.json", directory / "axis.json"]
        history_dir = directory / "history"
        if history_dir.is_dir():
            candidates.extend(history_dir.glob("*.json"))
        for record_path in candidates:
            if not record_path.is_file():
                continue
            try:
                data = _read_json_when_free(record_path)
            except (OSError, ValueError):
                return  # abort pruning if any record cannot be read safely
            if not isinstance(data, Mapping):
                continue
            for ref in (data.get("ass_import"), (data.get("ass") if isinstance(data.get("ass"), Mapping) else None)):
                if isinstance(ref, Mapping):
                    sha = str(ref.get("sha") or "")
                    if _ASS_SHA_RE.match(sha):
                        referenced.add(sha)
        for blob in ass_dir.glob("*.ass"):
            if blob.stem not in referenced:
                blob.unlink(missing_ok=True)

