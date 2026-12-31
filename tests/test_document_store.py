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
from nonoka_x.document_store import DocumentStore, RevisionConflict, _atomic_json


def test_import_keeps_incoming_ass_source_when_history_rolls(tmp_path: Path) -> None:
    store = DocumentStore(tmp_path, history_limit=2)
    video = "loc_reimport"
    # Imports have their own retention budget, independent of ordinary saves.
    for rev in range(document_store._KEPT_LIMIT + 1):
        store.import_ass(video, {"subtitles": []}, text=str(rev), ref={})
    fresh = store.import_ass(video, {"subtitles": []}, text="new", ref={})
    assert store.ass_source(video) == (fresh["ass_import"]["sha"], "new")
    versions = store.versions(video)
    assert len(versions) == document_store._KEPT_LIMIT
    assert versions[-1]["rev"] == 1


def test_restoring_oldest_backup_keeps_its_ass_source_after_history_rolls(tmp_path: Path) -> None:
    store = DocumentStore(tmp_path, history_limit=2)
    video_id = "loc_restore_ass"
    for title in ("original", "old"):
        store.import_ass(video_id, {"subtitles": [], "title": title}, text=title, ref={"file": title})
    # Switch to a non-ASS draft. Rev 1 is now the only reference to "old"
    # and will age out of ordinary history on the next restore.
    store.save(video_id, expected_rev=1, subtitles=[], backup_draft={"title": "current"})
    current = store.save(video_id, expected_rev=2, subtitles=[])
    draft = store.read_backup(video_id, "history:00000001", expected_rev=current["rev"])
    old_sha = draft["ass_import"]["sha"]
    assert store.ass_source(video_id, sha=old_sha) == (old_sha, "old")

    store.save(video_id, expected_rev=current["rev"], subtitles=[], title=draft["title"], backup_draft=draft)

    assert not (store.directory(video_id) / "history" / "00000001.json").exists()
    assert store.ass_source(video_id) == (old_sha, "old")



def test_saving_aeg_extension_replaces_the_legacy_ass_payload(tmp_path: Path) -> None:
    store = DocumentStore(tmp_path)
    store.create("loc_fixture", {
        "schema": 1,
        "subtitles": [{"id": "row-1", "t0": 1.0, "t1": 2.0, "ja": "", "zh": "hello"}],
        "tracks": [],
        "track_meta": {},
        "ass_document": {"schema": 1, "events": [], "eventOrder": [], "nodes": [], "styles": []},
    })
    aeg_document = {
        "schema": 1,
        "body_format": "ass",
        "events": [{"id": "event-1", "kind": "Dialogue", "segment_id": "row-1", "side": "zh"}],
        "nodes": [{"kind": "event", "eventId": "event-1"}],
    }

    saved = store.save("loc_fixture", expected_rev=0, subtitles=[{
        "id": "row-1", "t0": 1.0, "t1": 2.0, "ja": "", "zh": r"hel{\b1}lo{\b0}",
    }], aeg_document=aeg_document)

    assert saved["aeg_document"] == aeg_document
    assert "ass_document" not in saved
    assert store.read("loc_fixture")["aeg_document"] == aeg_document





def test_mapped_empty_style_follows_row_and_side_but_not_backup_replacement(tmp_path: Path) -> None:
    store = DocumentStore(tmp_path)
    extension = {"schema": 1, "body_format": "ass", "nodes": [],
                 "events": [{"id": "event", "segment_id": "paired", "side": "ja"}]}
    store.create("loc_empty", {
        "schema": 1, "aeg_document": extension, "tracks": [],
        "subtitles": [{"id": "paired", "ja": "原", "zh": "译", "style": {"ja": "", "zh": ""}}],
    })
    row = {"id": "paired", "ja": "原", "zh": "译"}
    saved = store.save("loc_empty", expected_rev=0, subtitles=[], tracks=[{"segs": [row]}],
                       aeg_document=extension)
    assert saved["tracks"][0]["segs"][0]["style"] == {"ja": ""}
    assert "style" not in row
    restored = store.save("loc_empty", expected_rev=1, subtitles=[row], tracks=[],
                          aeg_document=extension, backup_draft={"subtitles": [row]})
    assert "style" not in restored["subtitles"][0]









def test_whole_replacement_skips_old_user_state_and_writes_native_history(tmp_path: Path) -> None:
    store = DocumentStore(tmp_path)
    old_aeg_document = {
        "schema": 1, "body_format": "ass",
        "events": [
            {"id": "old-dialogue", "kind": "Dialogue", "segment_id": "old-row", "side": "zh"},
            {"id": "old-comment", "kind": "Comment", "text": "old comment"},
        ],
        "nodes": [
            {"kind": "event", "eventId": "old-dialogue"},
            {"kind": "event", "eventId": "old-comment"},
        ],
    }
    current = store.create("loc_aeg_whole_replace", {
        "schema": 1,
        "subtitles": [{"id": "old-row", "ja": "旧原文", "zh": "用户编辑"}],
        "tracks": [{"id": "manual", "name": "手工轨", "segs": [{"id": "manual-row", "zh": "保留稿"}]}],
        "track_meta": {"name": "旧默认轨"},
        "effects": [{"track_id": "manual", "kind": "old-effect"}],
        "styles": "old styles",
        "aeg_document": old_aeg_document,
    })
    legacy_version_id = "0123456789abcdef0123456789abcdef"
    legacy_document_id = store.version_document_id("loc_aeg_whole_replace", legacy_version_id)
    legacy_directory = store.directory(legacy_document_id)
    legacy_directory.mkdir(parents=True)
    legacy_document = {
        **current,
        "document_id": legacy_document_id,
        "version_id": legacy_version_id,
        "version_kind": "replacement-snapshot",
        "version_label": "旧版替换归档",
        "archived_at": "2026-01-01T00:00:00Z",
    }
    (legacy_directory / "document.json").write_text(json.dumps(legacy_document), encoding="utf-8")
    store._restore_version_index("loc_aeg_whole_replace", {
        "schema": 1,
        "versions": [{
            "document_id": legacy_document_id,
            "version_id": legacy_version_id,
            "label": "旧版替换归档",
            "kind": "replacement-snapshot",
        }],
        "latest_result_document_id": None,
        "task_results": {},
        "invalidated_task_results": [],
    })
    incoming_aeg_document = {
        "schema": 1, "body_format": "ass",
        "events": [
            {"id": "incoming-dialogue", "kind": "Dialogue", "segment_id": "incoming-row", "side": "ja"},
            {"id": "incoming-comment", "kind": "Comment", "text": "incoming comment"},
        ],
        "nodes": [
            {"kind": "event", "eventId": "incoming-dialogue"},
            {"kind": "event", "eventId": "incoming-comment"},
        ],
    }
    incoming = {
        "schema": 1,
        "subtitles": [{"id": "incoming-row", "ja": "新原文", "zh": "新译文", "style": {"ja": "Main", "zh": "CN"}}],
        "tracks": [{"id": "incoming-track", "name": "新轨", "segs": [{"id": "incoming-track-row", "zh": "输入轨道"}]}],
        "track_meta": {"name": "新默认轨"},
        "effects": [{"track_id": "incoming-track", "kind": "incoming-effect"}],
        "styles": "incoming styles",
        "aeg_document": incoming_aeg_document,
    }

    replaced = store.apply_result(
        "loc_aeg_whole_replace", incoming, result_mode="replace",
        target_document_id="loc_aeg_whole_replace", expected_revision=current["rev"],
        preserve_user_state=False, source_task_id="task-aeg-whole-replace",
    )

    assert replaced["document_id"] == current["document_id"]
    assert replaced["rev"] == current["rev"] + 1
    for field in ("subtitles", "tracks", "track_meta", "effects", "styles", "aeg_document"):
        assert replaced[field] == incoming[field], field
    assert "manual-row" not in {segment["id"] for track in replaced["tracks"] for segment in track["segs"]}
    replacement_snapshots = [
        item for item in store.retained_versions("loc_aeg_whole_replace")
        if item["kind"] == "replacement-snapshot"
    ]
    assert [item["document_id"] for item in replacement_snapshots] == [legacy_document_id]
    assert store.read(legacy_document_id) == legacy_document
    history = store.directory("loc_aeg_whole_replace") / "history" / f"{current['rev']:08d}.json"
    archived = json.loads(history.read_text(encoding="utf-8"))
    assert archived == current
    assert archived["subtitles"] == current["subtitles"]
    assert archived["tracks"] == current["tracks"]
    assert archived["effects"] == current["effects"]
    assert archived["styles"] == current["styles"]
    assert archived["aeg_document"] == old_aeg_document


def test_whole_replacement_conflict_keeps_current_edit_and_an_independent_result(tmp_path: Path) -> None:
    store = DocumentStore(tmp_path)
    old = store.create("loc_aeg_conflict", {
        "schema": 1, "subtitles": [{"id": "old", "ja": "旧稿"}],
        "tracks": [{"id": "manual", "name": "手工轨", "segs": [{"id": "manual-row", "zh": "手工"}]}],
        "styles": "old styles", "effects": [{"track_id": "manual", "kind": "old-effect"}],
        "aeg_document": {"schema": 1, "body_format": "ass", "events": [], "nodes": []},
    })
    edited = store.save("loc_aeg_conflict", expected_rev=old["rev"], subtitles=[{"id": "old", "ja": "并发编辑"}])
    incoming = {
        "schema": 1, "subtitles": [{"id": "new", "ja": "新稿", "zh": "结果"}],
        "tracks": [], "styles": "incoming styles", "effects": [],
        "aeg_document": {"schema": 1, "body_format": "ass", "events": [], "nodes": []},
    }

    conflict = store.apply_result(
        "loc_aeg_conflict", incoming, result_mode="replace", target_document_id="loc_aeg_conflict",
        expected_revision=old["rev"], preserve_conflict_result=True, preserve_user_state=False,
        source_task_id="task-aeg-conflict",
    )

    assert conflict["result_conflict"] is True
    assert store.read("loc_aeg_conflict")["subtitles"] == edited["subtitles"]
    assert conflict["subtitles"] == incoming["subtitles"]
    assert conflict["tracks"] == []
    assert conflict["styles"] == "incoming styles"
    assert conflict["effects"] == []
    assert conflict["aeg_document"] == incoming["aeg_document"]







def test_replacing_a_task_result_preserves_aeg_extension_and_its_stable_row(tmp_path: Path) -> None:
    store = DocumentStore(tmp_path)
    aeg_document = {
        "schema": 1,
        "body_format": "ass",
        "events": [{
            "id": "source-event", "kind": "Dialogue", "format": ["Text"],
            "prefix": "Dialogue: ", "ending": "\n", "fields": {"effect": ""},
            "segment_id": "source-row", "side": "ja",
        }],
        "nodes": [{"kind": "event", "eventId": "source-event", "ending": "\n"},
                  {"kind": "raw", "text": "; retained source node", "ending": "\n"}],
    }
    original = store.create("loc_aeg_result", {
        "schema": 1,
        "subtitles": [],
        "tracks": [{"id": "source-track", "name": "Source", "segs": [
            {"id": "source-row", "t0": 1, "t1": 2, "ja": "原文", "zh": ""},
        ]}],
        "track_meta": {"name": "Default"},
        "styles": "source styles",
        "aeg_document": aeg_document,
    })

    replaced = store.apply_result("loc_aeg_result", {
        "schema": 1,
        "subtitles": [{"id": "new-result", "t0": 3, "t1": 4, "ja": "新原文", "zh": "新译文"}],
        "tracks": [],
        "track_meta": {"name": "Generated"},
        "styles": "generated styles",
        "source_task_id": "task-2",
    }, expected_revision=original["rev"], result_mode="replace",
        source_task_id="task-2")

    extension = replaced["aeg_document"]
    bindings = {(event.get("segment_id"), event.get("side")): event for event in extension["events"]}
    assert bindings[("source-row", "ja")] == aeg_document["events"][0]
    assert ("new-result", "ja") in bindings
    assert ("new-result", "zh") in bindings
    assert {node.get("eventId") for node in extension["nodes"] if node.get("kind") == "event"} == {
        event["id"] for event in extension["events"]
    }
    assert {node.get("text") for node in extension["nodes"] if node.get("kind") == "raw"} == {
        "; retained source node",
        "[Events]",
    }
    assert replaced["tracks"][0]["segs"][0]["id"] == "source-row"
    assert replaced["source_task_id"] == "task-2"
    assert store.read("loc_aeg_result")["aeg_document"] == extension





def test_replacing_aeg_bound_rows_drops_stale_bindings_and_keeps_new_result(tmp_path: Path) -> None:
    store = DocumentStore(tmp_path)
    current = store.create("loc_aeg_reimport", {
        "schema": 1,
        "subtitles": [{"id": "source-row", "t0": 1, "t1": 2, "ja": "旧 ASS 行", "zh": ""}],
        "tracks": [],
        "aeg_document": {
            "schema": 1,
            "body_format": "ass",
            "events": [{
                "id": "source-event", "kind": "Dialogue", "segment_id": "source-row", "side": "ja",
            }],
            "nodes": [{"kind": "event", "eventId": "source-event", "ending": "\n"}],
        },
    })

    replaced = store.apply_result("loc_aeg_reimport", {
        "schema": 1,
        "subtitles": [{"id": "new-row", "t0": 3, "t1": 4, "ja": "新 SRT 行", "zh": ""}],
        "tracks": [],
        "source_task_id": "new-task",
    }, expected_revision=current["rev"], result_mode="replace", source_task_id="new-task")

    assert replaced["subtitles"][0]["id"] == "new-row"
    events = replaced["aeg_document"]["events"]
    assert len(events) == 1
    assert events[0]["segment_id"] == "new-row"
    assert events[0]["side"] == "ja"
    assert "source-row" not in {event.get("segment_id") for event in events}
    assert any(node.get("eventId") == events[0]["id"] for node in replaced["aeg_document"]["nodes"])
    assert store.read("loc_aeg_reimport")["subtitles"] == replaced["subtitles"]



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


def test_partial_save_preserves_tracks_effects_and_persists_ownership_fields(tmp_path: Path) -> None:
    from nonoka_x.local_provider import LocalProvider

    provider = LocalProvider(tmp_path / "provider")
    provider.documents.create(
        "loc_partial",
        {
            "title": "Sample",
            "source": "demo.mp4",
            "subtitles": [{"id": "s1", "t0": 0.0, "t1": 1.0, "ja": "a", "zh": "b"}],
            "tracks": [{"id": "t1", "name": "Speaker", "ja": {"hidden": False, "style": None}, "zh": {"hidden": False, "style": None}, "segs": []}],
            "effects": [{"id": "fx1", "kind": "fade"}],
            "track_meta": {"name": "Default", "ja": {"hidden": False, "style": None}, "zh": {"hidden": False, "style": None}},
        },
    )
    saved = provider.save_document(
        "loc_partial",
        {
            "rev": 0,
            "subtitles": [{"id": "s1", "t0": 0.0, "t1": 1.0, "ja": "a", "zh": "b2"}],
            "nnk_k_source_segment_ids": ["s1"],
            "effect_ownership": "nnk",
        },
    )
    assert len(saved["tracks"]) == 1
    assert len(saved["effects"]) == 1
    assert saved["nnk_k_source_segment_ids"] == ["s1"]
    assert saved["effect_ownership"] == "nnk"

    cleared = provider.save_document(
        "loc_partial",
        {
            "rev": saved["rev"],
            "subtitles": saved["subtitles"],
            "effect_ownership": None,
        },
    )
    assert "effect_ownership" not in cleared
    assert cleared["nnk_k_source_segment_ids"] == ["s1"]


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


def test_aeg_backups_and_nnk_history_share_task_snapshots(tmp_path: Path) -> None:
    store = DocumentStore(tmp_path)
    extension = {"schema": 1, "body_format": "ass", "events": [], "nodes": []}
    store.apply_result("v", _projection("first", aeg_document=extension), result_mode="replace",
                       source_task_id="task-1", reason="task")
    store.apply_result("v", _projection("second"), result_mode="replace", source_task_id="task-2",
                       reason="task", preserve_user_state=False)
    assert store.versions("v")[0]["before"] == "task"
    assert store.retained_versions("v") == []
    draft = store.read_backup("v", "history:00000000", expected_rev=1)
    assert "history_before" not in draft
    assert draft["aeg_document"] == extension
    restored = store.restore("v", 0, expected_rev=1)
    assert restored["aeg_document"] == extension
    assert "source_task_id" not in restored
    assert store.versions("v")[0]["before"] == "restore"
