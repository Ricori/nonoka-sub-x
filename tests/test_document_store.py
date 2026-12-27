"""Records must survive a reader holding the file they are replacing.

Every task record here is written the same way: a temp file, then `os.replace`
onto the name. On Windows that replace is denied while anything holds either
name open, and Python's `open` does not share deletion -- so the desktop UI
reading `snapshot.json` denies the worker writing it. The record had been
written correctly; only the swap failed, and the task died with
`[WinError 5] 拒绝访问`.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from nonoka_x import document_store
from nonoka_x.document_store import _atomic_json


def test_a_reader_that_lets_go_does_not_fail_the_write(tmp_path: Path) -> None:
    """The real thing, no mocks: a held handle, then the same write again."""

    path = tmp_path / "snapshot.json"
    _atomic_json(path, {"state": "running"})

    handle = path.open(encoding="utf-8")
    handle.read()
    released = threading.Timer(0.12, handle.close)
    released.start()
    try:
        _atomic_json(path, {"state": "completed"})
    finally:
        released.cancel()
        handle.close()

    assert json.loads(path.read_text(encoding="utf-8")) == {"state": "completed"}


def test_the_wait_is_bounded_and_leaves_no_temp_file(tmp_path: Path, monkeypatch) -> None:
    """A name nobody ever lets go of still fails, and fails clean.

    Bounded because these records are rewritten on every status update: a
    permanently locked name must not make each later write pay the full wait.
    """

    slept: list[float] = []
    monkeypatch.setattr(document_store.time, "sleep", slept.append)

    def denied(source, destination):
        raise PermissionError(5, "Access is denied")

    monkeypatch.setattr(document_store.os, "replace", denied)

    with pytest.raises(PermissionError):
        _atomic_json(tmp_path / "snapshot.json", {"state": "running"})

    assert len(slept) == document_store._REPLACE_ATTEMPTS - 1
    assert sum(slept) < 1.0
    assert list(tmp_path.iterdir()) == []


def test_the_swap_is_still_atomic_for_readers(tmp_path: Path) -> None:
    """Retrying must not turn the write into a truncate-then-fill.

    A reader that arrives mid-write has to see the old record or the new one,
    which is the whole reason for the temp file. The reader here polls the way
    the desktop UI does, with a pause between reads: a reader that instead
    spins with no pause holds a handle essentially always, and no bounded wait
    can outlast it -- that is a starved writer, not a torn record, and it is
    not what this file claims to fix.
    """

    path = tmp_path / "snapshot.json"
    _atomic_json(path, {"state": "running", "last_cursor": 0})

    seen: list[dict] = []
    stop = threading.Event()

    def read_until_stopped() -> None:
        while not stop.is_set():
            try:
                seen.append(json.loads(path.read_text(encoding="utf-8")))
            except (OSError, ValueError):  # a torn read is the failure, not this
                pass
            time.sleep(0.005)

    reader = threading.Thread(target=read_until_stopped, daemon=True)
    reader.start()
    try:
        for cursor in range(1, 60):
            _atomic_json(path, {"state": "running", "last_cursor": cursor})
    finally:
        stop.set()
        reader.join(timeout=5)

    assert seen, "the reader never managed a read"
    assert all(record["state"] == "running" for record in seen)
    assert all(isinstance(record["last_cursor"], int) for record in seen)


@pytest.mark.skipif(os.name != "nt", reason="the denial this guards is Windows-only")
def test_windows_really_does_deny_a_replace_under_a_reader(tmp_path: Path) -> None:
    """Pins the mechanism, so the retry above cannot look like cargo cult."""

    target = tmp_path / "snapshot.json"
    target.write_text("{}", encoding="utf-8")
    temporary = tmp_path / "next.tmp"
    temporary.write_text('{"state": "completed"}', encoding="utf-8")

    with target.open(encoding="utf-8") as reader:
        reader.read()
        with pytest.raises(PermissionError):
            os.replace(temporary, target)


def test_a_reader_racing_a_swap_is_not_denied(tmp_path: Path) -> None:
    """The mirror of the write retry, and the flake it actually fixed.

    `os.replace` never shows a reader a torn record, but on Windows it does
    make the name unopenable for the instant the swap takes -- so a reader
    that merely arrives at the wrong moment was denied outright. Reading
    through `_read_json_when_free` waits that instant out instead. Before the
    retry this failed roughly one run in three; the writer here rewrites the
    record as fast as it can, so the instant comes up constantly.
    """

    path = tmp_path / "snapshot.json"
    _atomic_json(path, {"state": "running", "last_cursor": 0})

    stop = threading.Event()
    writer_failed: list[BaseException] = []

    def write_until_stopped() -> None:
        cursor = 0
        try:
            while not stop.is_set():
                cursor += 1
                _atomic_json(path, {"state": "running", "last_cursor": cursor})
        except BaseException as error:  # noqa: BLE001 - reported, not swallowed
            writer_failed.append(error)

    writer = threading.Thread(target=write_until_stopped, daemon=True)
    writer.start()
    try:
        seen = [document_store._read_json_when_free(path) for _ in range(300)]
    finally:
        stop.set()
        writer.join(timeout=5)

    assert not writer_failed, f"the writer lost the race instead: {writer_failed[0]!r}"
    assert all(record["state"] == "running" for record in seen)
    assert all(isinstance(record["last_cursor"], int) for record in seen)


def test_the_read_wait_is_bounded_and_outlasts_the_writer(tmp_path: Path, monkeypatch) -> None:
    """A name that is never free still fails, and fails quickly.

    The budget has to outlast the writer's: a writer that is itself retrying
    denies the name once per attempt, so a reader on the same budget could
    give up in step with it and turn a won race into a lost one.
    """

    slept: list[float] = []
    monkeypatch.setattr(document_store.time, "sleep", slept.append)

    path = tmp_path / "snapshot.json"
    _atomic_json(path, {"state": "running"})

    def denied(*args, **kwargs):
        raise PermissionError(13, "Permission denied")

    monkeypatch.setattr(Path, "read_text", denied)

    with pytest.raises(PermissionError):
        document_store._read_json_when_free(path)

    assert len(slept) == document_store._READ_ATTEMPTS - 1
    assert sum(slept) > sum(
        document_store._REPLACE_BACKOFF_SECONDS * attempt
        for attempt in range(1, document_store._REPLACE_ATTEMPTS)
    )
    assert sum(slept) < 1.0


def test_a_missing_record_is_answered_at_once(tmp_path: Path, monkeypatch) -> None:
    """A name that was never there is not a race, and must not be waited on.

    `LocalProvider.status` turns this into "no such task"; making that answer
    pay the retry budget would slow every lookup of a task that does not exist.
    """

    slept: list[float] = []
    monkeypatch.setattr(document_store.time, "sleep", slept.append)

    with pytest.raises(FileNotFoundError):
        document_store._read_json_when_free(tmp_path / "absent.json")

    assert slept == []


# ── Earlier versions ────────────────────────────────────────────────


def _projection(text: str, **more: object) -> dict:
    return {
        "title": "片子", "source": "D:/v.mp4", "fp": "fp1", "tracks": [], "track_meta": {},
        "subtitles": [{"t0": 0.0, "t1": 1.0, "ja": "", "zh": text}], **more,
    }


def _save(store, text: str) -> dict:
    rev = store.read("v")["rev"]
    return store.save("v", expected_rev=rev, subtitles=[{"t0": 0.0, "t1": 1.0, "ja": "", "zh": text}])


def test_versions_are_listed_newest_first_with_what_replaced_them(tmp_path: Path) -> None:
    store = document_store.DocumentStore(tmp_path)
    store.create("v", _projection("一", tracks=[{"id": "t1", "segs": [{}, {}]}]))
    assert store.versions("v") == []
    _save(store, "二")
    store.create("v", _projection("三"), replace_default=True, reason="task")
    store.import_ass("v", _projection("四"), text="[Events]\n", ref={"file": "a.ass"})

    listed = store.versions("v")
    assert [(item["rev"], item["before"], item["lines"]) for item in listed] == [(2, "import", 3), (1, "task", 3), (0, "", 3)]
    assert all(item["saved_at"] for item in listed)
    assert store.version("v", 1)["subtitles"][0]["zh"] == "二"
    assert "history_before" not in store.version("v", 1)
    with pytest.raises(document_store.VersionNotFound):
        store.version("v", 9)


def test_restoring_goes_forward_and_can_be_undone(tmp_path: Path) -> None:
    store = document_store.DocumentStore(tmp_path)
    store.create("v", _projection("旧"))
    store.import_ass("v", _projection("新", title="改名后", source="E:/v.mp4"), text="[Events]\n", ref={"file": "a.ass"})

    restored = store.restore("v", 0, expected_rev=1)
    assert (restored["rev"], restored["subtitles"][0]["zh"]) == (2, "旧")
    assert "ass_import" not in restored and "history_before" not in store.read("v")
    assert (restored["title"], restored["source"]) == ("改名后", "E:/v.mp4"), "these follow the media"
    assert [(item["rev"], item["before"]) for item in store.versions("v")] == [(1, "restore"), (0, "import")]

    again = store.restore("v", 1, expected_rev=2)
    assert again["subtitles"][0]["zh"] == "新"
    assert store.ass_source("v") is not None, "the file the version patches is still there"


def test_restoring_over_a_newer_save_is_refused(tmp_path: Path) -> None:
    store = document_store.DocumentStore(tmp_path)
    store.create("v", _projection("一"))
    _save(store, "二")
    with pytest.raises(document_store.RevisionConflict):
        store.restore("v", 0, expected_rev=0)
    assert store.read("v")["subtitles"][0]["zh"] == "二"


def test_a_version_an_import_replaced_outlives_the_limit(tmp_path: Path) -> None:
    store = document_store.DocumentStore(tmp_path, history_limit=3)
    store.create("v", _projection("原来的"))
    store.import_ass("v", _projection("导入的"), text="[Events]\n", ref={"file": "a.ass"})
    for n in range(8):
        _save(store, str(n))
    assert [item["rev"] for item in store.versions("v")] == [8, 7, 6, 0]
    assert store.version("v", 0)["subtitles"][0]["zh"] == "原来的"


def test_snapshots_from_older_builds_are_told_by_their_ass_file(tmp_path: Path) -> None:
    store = document_store.DocumentStore(tmp_path, history_limit=3)
    store.create("v", _projection("原来的"))
    store.import_ass("v", _projection("导入的"), text="[Events]\n", ref={"file": "a.ass"})
    # What an older build left: no label, no index
    old = tmp_path / "v" / "history" / "00000000.json"
    _atomic_json(old, store.version("v", 0))
    (tmp_path / "v" / "history-index.json").unlink(missing_ok=True)
    for n in range(8):
        _save(store, str(n))
    assert [(item["rev"], item["before"]) for item in store.versions("v")] == [(8, ""), (7, ""), (6, ""), (0, "import")]


def test_an_unreadable_snapshot_does_not_hide_the_rest(tmp_path: Path) -> None:
    store = document_store.DocumentStore(tmp_path)
    store.create("v", _projection("一"))
    _save(store, "二")
    _save(store, "三")
    (tmp_path / "v" / "history" / "00000000.json").write_text("{", encoding="utf-8")
    assert [item["rev"] for item in store.versions("v")] == [1]
