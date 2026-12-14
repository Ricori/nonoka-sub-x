from __future__ import annotations

import json
import os
import tempfile
import time
import unittest
from pathlib import Path

from nonoka_x.local_provider import LocalProvider, ProviderError

ROOT = Path(__file__).resolve().parents[1]
DAY = 24 * 3600


class TaskCleanupTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.data = Path(temp.name).resolve()
        self.tasks = self.data / "tasks"
        self.provider = LocalProvider(self.tasks, ROOT / "engines", issues=[])
        self.addCleanup(self.provider.shutdown)

    def task(self, letter: str, state: str = "completed", *, age: float = 0, **request) -> Path:
        directory = self.tasks / (letter * 32)
        native = directory / "native" / "engine"
        native.mkdir(parents=True)
        (native / "a b-vocal.ogg").write_bytes(b"x" * 1000)
        (native / "a b-raw.srt").write_text("raw", encoding="utf-8")
        (directory / "transcript.json").write_text("{}", encoding="utf-8")
        (directory / "request.json").write_text(json.dumps(request), encoding="utf-8")
        snapshot = directory / "snapshot.json"
        snapshot.write_text(json.dumps({"task_id": directory.name, "state": state}), encoding="utf-8")
        os.utime(snapshot, (time.time() - age,) * 2)
        return directory

    def document(self, video: str, **paths: Path) -> None:
        directory = self.data / "documents" / video
        directory.mkdir(parents=True)
        manifest = {"artifacts": {name: {"uri": path.as_uri()} for name, path in paths.items()}}
        (directory / "artifacts.json").write_text(json.dumps(manifest), encoding="utf-8")

    def test_ended_tasks_go_and_running_or_kept_ones_stay(self) -> None:
        gone = [self.task(letter, state) for letter, state in
                zip("abcd", ("completed", "failed", "cancelled", "interrupted"))]
        stay = [self.task("e", "running"), self.task("f", "queued"), self.task("1", "failed")]
        result = self.provider.clear_task_files([stay[2].name])
        self.assertEqual((result["removed"], result["failed"]), (4, 0))
        self.assertGreaterEqual(result["freed"], 4000)
        self.assertFalse(any(path.exists() for path in gone))
        self.assertTrue(all((path / "native/engine/a b-vocal.ogg").is_file() for path in stay))
        self.assertFalse((self.tasks / ".trash").exists())

    def test_a_documents_task_keeps_what_the_cloud_sync_reads(self) -> None:
        task = self.task("a")
        raw, vocal = task / "native/engine/a b-raw.srt", task / "native/engine/a b-vocal.ogg"
        self.document("video", raw_srt=raw, transcript_json=task / "transcript.json", vocal_ogg=vocal)
        result = self.provider.clear_task_files([])
        self.assertEqual((result["removed"], result["freed"]), (0, 1000))
        self.assertTrue(raw.is_file() and (task / "transcript.json").is_file())
        self.assertFalse(vocal.exists())
        self.assertEqual(self.provider.status(task.name)["state"], "completed")

    def test_tasks_the_history_never_shows_stay_for_a_day(self) -> None:
        recent = [self.task("a", projection="none"), self.task("b", target="screen-text")]
        old = self.task("c", age=2 * DAY, projection="none")
        self.provider.clear_task_files([])
        self.assertTrue(all(path.is_dir() for path in recent))
        self.assertFalse(old.exists())

    def test_cloud_copies_stay_while_a_document_or_a_download_needs_them(self) -> None:
        copies = {name: self.tasks / "cloud" / name for name in ("held", "recent", "old")}
        for name, directory in copies.items():
            directory.mkdir(parents=True)
            (directory / "transcript_json.transcript.json").write_text("{}", encoding="utf-8")
            if name != "recent":
                os.utime(directory, (time.time() - 2 * DAY,) * 2)
        self.document("video", transcript_json=copies["held"] / "transcript_json.transcript.json")
        self.provider.clear_task_files([])
        self.assertEqual([name for name, path in copies.items() if path.exists()], ["held", "recent"])

    @unittest.skipUnless(os.name == "nt", "an open file blocks the rename only on Windows")
    def test_a_task_in_use_is_left_whole(self) -> None:
        task = self.task("a")
        with (task / "native/engine/a b-vocal.ogg").open("rb"):
            result = self.provider.clear_task_files([])
        self.assertEqual((result["removed"], result["freed"], result["failed"]), (0, 0, 1))
        self.assertTrue((task / "snapshot.json").is_file())

    def test_keep_must_be_a_list_of_ids(self) -> None:
        with self.assertRaises(ProviderError):
            self.provider.clear_task_files("abc")


if __name__ == "__main__":
    unittest.main()
