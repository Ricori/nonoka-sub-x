"""Opening an ASS file as a document: the file is kept beside it for the export to patch."""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from nonoka_x.local_provider import LocalProvider, ProviderError
from nonoka_x.sidecar import SidecarServer

TEXT = "[Script Info]\r\nPlayResX: 1280\r\n\r\n[Events]\r\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\b1}あ\r\n"
STYLES = "[Script Info]\nPlayResX: 1280\nPlayResY: 720\n\n[V4+ Styles]\n"


def payload(**changes: object) -> dict:
    value = {
        "video_id": "loc_1",
        "title": "片子",
        "ass": {"text": TEXT, "file": "ep01.ass", "encoding": "gbk", "bom": False, "passthrough": [[3, 4]]},
        "document": {
            "subtitles": [{"t0": 1.0, "t1": 2.0, "ja": "あ", "zh": "", "ass": {"ja": {"src": "e0"}}}],
            "tracks": [{"id": "ass1", "name": "排版·Sign", "segs": []}],
            "track_meta": {"name": "对白", "ja": {"hidden": False, "style": "Default"}, "zh": {"hidden": False, "style": "cn"}},
            "styles": STYLES,
        },
    }
    value.update(changes)
    return value


class AssImportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.provider = LocalProvider(self.root / "tasks", ROOT / "engines", issues=[])

    def tearDown(self) -> None:
        self.provider.shutdown()
        self.temp.cleanup()

    def test_the_file_is_kept_beside_the_document(self) -> None:
        document = self.provider.import_axis(payload())
        ref = document["ass_import"]
        self.assertEqual({k: ref[k] for k in ("file", "encoding", "bom", "passthrough")},
                         {"file": "ep01.ass", "encoding": "gbk", "bom": False, "passthrough": [[3, 4]]})
        self.assertEqual(document["styles"], STYLES)
        self.assertEqual(document["subtitles"][0]["ass"], {"ja": {"src": "e0"}})
        self.assertEqual(document["projection"]["mode"], "final")
        stored = self.provider.document_ass("loc_1")
        self.assertEqual(stored["sha"], ref["sha"])
        # CRLF and backslashes come back exactly as sent
        self.assertEqual(stored["text"], TEXT)
        self.assertNotIn(TEXT, json.dumps(self.provider.document("loc_1")))

    def test_saving_keeps_the_reference(self) -> None:
        document = self.provider.import_axis(payload())
        saved = self.provider.save_document("loc_1", {**document, "subtitles": []})
        self.assertEqual(saved["ass_import"], document["ass_import"])
        self.assertEqual(saved["rev"], document["rev"] + 1)

    def test_opening_again_replaces_the_whole_document(self) -> None:
        self.provider.import_axis({"video_id": "loc_1", "title": "片子",
                                   "axis": {"kind": "bi", "rows": [{"t0": 0, "t1": 1, "ja": "い", "zh": "咦"}]}})
        document = self.provider.import_axis(payload())
        self.assertEqual(document["rev"], 1)
        self.assertEqual([t["id"] for t in document["tracks"]], ["ass1"])
        self.assertEqual(document["subtitles"][0]["ja"], "あ")

    def test_a_new_run_keeps_the_file_it_patches(self) -> None:
        self.provider.import_axis(payload())
        ref = self.provider.document("loc_1")["ass_import"]
        document = self.provider.import_axis({"video_id": "loc_1", "title": "片子",
                                              "axis": {"kind": "bi", "rows": [{"t0": 0, "t1": 1, "ja": "い", "zh": "咦"}]}})
        self.assertEqual(document["ass_import"], ref)

    def test_a_document_not_opened_from_a_file_has_none(self) -> None:
        self.provider.import_axis({"video_id": "loc_1", "title": "片子",
                                   "axis": {"kind": "bi", "rows": [{"t0": 0, "t1": 1, "ja": "い", "zh": "咦"}]}})
        with self.assertRaises(ProviderError) as raised:
            self.provider.document_ass("loc_1")
        self.assertEqual(raised.exception.code, "ass_not_found")

    def test_history_reads_and_restores_through_the_provider(self) -> None:
        self.provider.import_axis({"video_id": "loc_1", "title": "片子",
                                   "axis": {"kind": "bi", "rows": [{"t0": 0, "t1": 1, "ja": "い", "zh": "咦"}]}})
        document = self.provider.import_axis(payload())
        added = self.provider.save_document("loc_1", {**document, "before": "import"})
        self.assertNotIn("before", added)
        listed = self.provider.document_history("loc_1")["versions"]
        self.assertEqual([(v["rev"], v["before"]) for v in listed], [(1, "import"), (0, "import")])
        self.assertEqual(self.provider.document_version("loc_1", 0)["subtitles"][0]["zh"], "咦")
        with self.assertRaises(ProviderError) as raised:
            self.provider.restore_document("loc_1", 0, {"rev": 1})
        self.assertEqual(raised.exception.code, "revision_conflict")
        with self.assertRaises(ProviderError) as raised:
            self.provider.document_version("loc_1", 7)
        self.assertEqual(raised.exception.code, "version_not_found")
        self.assertEqual(self.provider.restore_document("loc_1", 0, {"rev": 2})["subtitles"][0]["zh"], "咦")

    def test_malformed_imports_are_refused(self) -> None:
        for bad in (
            payload(ass={"text": "", "encoding": "utf-8"}),
            payload(ass={"text": TEXT, "encoding": "latin-1"}),
            payload(ass={"text": TEXT, "passthrough": [[1]]}),
            payload(document={"subtitles": [], "track_meta": {}, "styles": 3}),
        ):
            with self.assertRaises(ProviderError):
                self.provider.import_axis(bad)

    def test_switching_ass_file_drops_stale_ass_tracks_and_syncs_playres(self) -> None:
        self.provider.import_axis(payload())
        other_text = TEXT.replace("1280", "1920").replace("あ", "い")
        other_sha = self.provider.documents.store_ass_text("loc_1", other_text)
        other_styles = (
            "[Script Info]\nPlayResX: 1920\nPlayResY: 1080\n\n[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour\n"
            "Style: NewStyle,Arial,55,&H00FFFFFF\n"
        )
        doc = self.provider.documents.create(
            "loc_1",
            {
                "title": "片子",
                "subtitles": [{"t0": 0.0, "t1": 1.0, "ja": "い", "zh": ""}],
                "tracks": [],
                "track_meta": {"name": "对白", "ja": {"hidden": False, "style": "origin"}, "zh": {"hidden": False, "style": "cn"}},
                "styles": other_styles,
                "ass_import": {"sha": other_sha, "file": "ep02.ass", "encoding": "utf-8", "bom": False, "passthrough": []},
            },
            replace_default=True,
            generated_track_prefixes=("axis", "diar"),
        )
        self.assertEqual(doc["tracks"], [], "stale ass1 track from previous ASS file must be dropped")
        self.assertIn("PlayResX: 1920", doc["styles"])
        self.assertIn("PlayResY: 1080", doc["styles"])
        self.assertIn("Style: NewStyle,Arial,55,", doc["styles"])

    def test_ass_source_rejects_windows_device_names(self) -> None:
        doc = self.provider.import_axis(payload())
        doc["ass_import"]["sha"] = "CON"
        self.provider.documents.create("loc_2", doc)
        self.assertIsNone(self.provider.documents.ass_source("loc_2"))


class AssRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.provider = LocalProvider(Path(self.temp.name) / "tasks", ROOT / "engines", issues=[])
        try:
            self.server = SidecarServer(("127.0.0.1", 0), self.provider, "secret-token")
        except PermissionError:
            self.provider.shutdown()
            self.temp.cleanup()
            self.skipTest("sandbox does not permit a loopback listener")
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.provider.shutdown()
        self.temp.cleanup()

    def call(self, method: str, path: str, body: dict | None = None) -> dict:
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.server.server_port}{path}",
            method=method,
            data=None if body is None else json.dumps(body).encode("utf-8"),
            headers={"Authorization": "Bearer secret-token", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            return json.load(response)

    def test_import_then_read_the_file_back(self) -> None:
        document = self.call("POST", "/v1/documents/import", payload())
        self.assertEqual(self.call("GET", "/v1/documents/loc_1/ass"),
                         {"schema": 1, "video_id": "loc_1", "sha": document["ass_import"]["sha"], "text": TEXT})

    def test_history_routes(self) -> None:
        self.call("POST", "/v1/documents/import", payload())
        self.call("POST", "/v1/documents/import", payload(title="第二次"))
        listed = self.call("GET", "/v1/documents/loc_1/history")
        self.assertEqual([v["rev"] for v in listed["versions"]], [0])
        self.assertEqual(self.call("GET", "/v1/documents/loc_1/history/0")["title"], "片子")
        self.assertEqual(self.call("POST", "/v1/documents/loc_1/history/0/restore", {"rev": 1})["rev"], 2)


if __name__ == "__main__":
    unittest.main()
