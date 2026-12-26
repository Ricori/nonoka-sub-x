from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from nonoka_x.axis import (
    AxisError,
    ass_document_projection,
    axis_projection,
    axis_speakers,
    add_aeg_translation_events,
    conform_to_axis,
    merge_ass_style_text,
    normalize_axis,
    restore_aeg_ass_source_rows,
    split_diarized_tracks,
    split_speaker_tracks,
)
from nonoka_x.local_provider import LocalProvider, ProviderError
from nonoka_x.sidecar import SidecarServer


def row(t0: float, t1: float, ja: str = "", zh: str = "", spk: str = "") -> dict:
    return {"t0": t0, "t1": t1, "ja": ja, "zh": zh, "spk": spk}


def aeg_document_for_rows(rows: list[dict]) -> dict:
    events = []
    nodes = []
    for row_value in rows:
        event_id = row_value["source_ass_event_id"]
        events.append({
            "id": event_id, "kind": "Dialogue",
            "format": ["Layer", "Start", "End", "Style", "Text"],
            "prefix": "Dialogue: ", "ending": "\n", "fields": {"layer": "0"},
            "segment_id": row_value["id"], "side": "ja",
        })
        nodes.append({"kind": "event", "eventId": event_id, "ending": "\n"})
    return {"schema": 1, "body_format": "ass", "events": events, "nodes": nodes}


class NormalizeTests(unittest.TestCase):
    def test_none_passes_through(self) -> None:
        self.assertIsNone(normalize_axis(None))

    def test_rows_are_sorted_and_defaulted(self) -> None:
        axis = normalize_axis({"kind": "empty", "rows": [{"t0": 3, "t1": 4}, {"t0": 1, "t1": 2}]})
        self.assertEqual([item["t0"] for item in axis["rows"]], [1.0, 3.0])
        self.assertEqual(axis["rows"][0], {"t0": 1.0, "t1": 2.0, "ja": "", "zh": "", "spk": ""})

    def test_unknown_kind_is_refused(self) -> None:
        with self.assertRaisesRegex(AxisError, "axis.kind"):
            normalize_axis({"kind": "srt", "rows": [row(0, 1)]})

    def test_zero_length_row_is_refused(self) -> None:
        with self.assertRaisesRegex(AxisError, "non-positive duration"):
            normalize_axis({"kind": "empty", "rows": [row(2, 2)]})

    def test_empty_row_list_is_refused(self) -> None:
        with self.assertRaisesRegex(AxisError, "empty"):
            normalize_axis({"kind": "empty", "rows": []})

    def test_explicit_empty_style_is_preserved_only_for_aeg_document_imports(self) -> None:
        value = {"kind": "zh", "rows": [{
            **row(1, 2, zh="字幕"), "style": {"ja": "", "zh": "CN"},
        }]}

        native_axis = normalize_axis(value, preserve_source_metadata=True)
        aeg_axis = normalize_axis(value, preserve_source_metadata=True, preserve_empty_style=True)

        self.assertEqual(native_axis["rows"][0]["style"], {"zh": "CN"})
        self.assertEqual(aeg_axis["rows"][0]["style"], {"ja": "", "zh": "CN"})

class SpeakerTests(unittest.TestCase):
    def test_speakers_are_ordered_by_airtime(self) -> None:
        rows = [row(0, 1, spk="B"), row(1, 5, spk="A"), row(5, 6, spk="B")]
        self.assertEqual(axis_speakers(rows), ["A", "B"])

    def test_a_single_speaker_is_not_a_split(self) -> None:
        # One style is typesetting, not a cast: splitting on it would leave the
        # editor with one full track and one empty one.
        self.assertEqual(axis_speakers([row(0, 1, spk="A"), row(1, 2, spk="A")]), [])

    def test_unlabelled_rows_stay_with_the_busiest_speaker(self) -> None:
        rows = [row(0, 4, spk="A"), row(4, 5, spk="B"), row(5, 6)]
        segments = [{"t0": item["t0"], "t1": item["t1"], "ja": str(index), "zh": ""} for index, item in enumerate(rows)]
        primary, tracks, meta = split_speaker_tracks(segments, rows)
        self.assertEqual([item["ja"] for item in primary], ["0", "2"])
        self.assertEqual(len(tracks), 1)
        self.assertEqual(tracks[0]["name"], "B")
        self.assertEqual([item["ja"] for item in tracks[0]["segs"]], ["1"])
        self.assertEqual(meta["name"], "A")

    def test_split_tracks_show_the_translation_in_cn(self) -> None:
        rows = [row(0, 4, spk="A"), row(4, 5, spk="B")]
        segments = [{"t0": item["t0"], "t1": item["t1"], "ja": str(index), "zh": ""} for index, item in enumerate(rows)]
        _, tracks, _ = split_speaker_tracks(segments, rows)
        self.assertEqual(tracks[0]["zh"], {"hidden": False, "style": "cn"})
        self.assertEqual(tracks[0]["ja"], {"hidden": True, "style": "origin"})



class ImportProjectionTests(unittest.TestCase):
    def test_bilingual_rows_become_a_final_document(self) -> None:
        rows = [row(0, 1, "こんにちは", "你好"), row(1, 2, "またね", "回见")]
        document = axis_projection(rows, kind="bi", video_id="loc_1", title="片子")
        self.assertEqual(document["projection"], {"schema": 1, "mode": "final"})
        self.assertEqual(document["subtitles"], [
            {"t0": 0.0, "t1": 1.0, "ja": "こんにちは", "zh": "你好"},
            {"t0": 1.0, "t1": 2.0, "ja": "またね", "zh": "回见"},
        ])
        self.assertEqual(document["tracks"], [])

    def test_aeg_direct_import_keeps_paired_side_styles_without_style_combination_tracks(self) -> None:
        rows = [
            {**row(1, 2, "こんにちは", "你好"), "style": {"ja": "日文对白", "zh": "中文对白"}},
            {**row(3, 4, "おはよう", "早上好"), "style": {"ja": "日文对白", "zh": "中文对白-顶部"}},
        ]

        document = axis_projection(rows, kind="bi", video_id="loc_aeg_pair_style", title="Pair Style")

        self.assertEqual(document["tracks"], [])
        self.assertEqual(document["subtitles"], [
            {"t0": 1.0, "t1": 2.0, "ja": "こんにちは", "zh": "你好",
             "style": {"ja": "日文对白", "zh": "中文对白"}},
            {"t0": 3.0, "t1": 4.0, "ja": "おはよう", "zh": "早上好",
             "style": {"ja": "日文对白", "zh": "中文对白-顶部"}},
        ])

    def test_aeg_direct_import_style_hints_store_overlapping_rows_on_sibling_tracks(self) -> None:
        rows = [
            {**row(1, 2, zh="第一行", spk="CN"), "style": {"zh": "CN"}},
            {**row(1.5, 2.5, zh="重叠行", spk="CN (2)"), "style": {"zh": "CN"}},
            {**row(3, 4, zh="后续行", spk="CN"), "style": {"zh": "CN"}},
        ]

        document = axis_projection(rows, kind="zh", video_id="loc_aeg_style_track", title="Style Tracks")

        self.assertEqual([item["zh"] for item in document["subtitles"]], ["第一行", "后续行"])
        self.assertEqual(document["track_meta"]["name"], "CN")
        self.assertEqual(len(document["tracks"]), 1)
        self.assertEqual(document["tracks"][0]["name"], "CN (2)")
        self.assertEqual(document["tracks"][0]["segs"], [
            {"t0": 1.5, "t1": 2.5, "ja": "", "zh": "重叠行", "style": {"zh": "CN"}},
        ])
        self.assertTrue(all("spk" not in segment for segment in document["subtitles"] + document["tracks"][0]["segs"]))

    def test_an_unfinished_axis_cannot_be_imported(self) -> None:
        with self.assertRaisesRegex(AxisError, "cannot be imported"):
            axis_projection([row(0, 1)], kind="empty", video_id="loc_1", title="片子")

    def test_complete_ass_projection_keeps_event_bindings_and_styles(self) -> None:
        rows = [{
            **row(0, 1, "こんにちは", "你好"),
            "ass_event_ids": {"ja": "event-1", "zh": "event-2"},
            "style": {"ja": "JP", "zh": "CN"},
        }]

        document = ass_document_projection(rows, video_id="loc_1", title="片子")

        self.assertEqual(document["subtitles"][0]["ass_event_ids"], {"ja": "event-1", "zh": "event-2"})
        self.assertEqual(document["subtitles"][0]["style"], {"ja": "JP", "zh": "CN"})
        self.assertNotIn("preserve_ass_default_track", document["subtitles"][0])


class ConformTests(unittest.TestCase):
    def stable(self, subtitles: list[dict]) -> dict:
        return {"subtitles": subtitles, "projection": {"schema": 1, "mode": "stable"}, "tracks": []}

    def test_every_axis_row_survives_with_its_own_timing(self) -> None:
        rows = [row(0, 1), row(1, 2), row(2, 3)]
        projection = self.stable([{"t0": 0.1, "t1": 1.9, "ja": "まとめ", "zh": "合并"}])
        conformed = conform_to_axis(projection, rows)
        self.assertEqual([(item["t0"], item["t1"]) for item in conformed["subtitles"]], [(0.0, 1.0), (1.0, 2.0), (2.0, 3.0)])
        self.assertEqual(conformed["subtitles"][2], {"t0": 2.0, "t1": 3.0, "ja": "", "zh": ""})

    def test_word_timings_split_a_recognized_span_across_lines(self) -> None:
        rows = [row(0, 1), row(1, 2)]
        projection = self.stable([{
            "t0": 0.0,
            "t1": 2.0,
            "ja": "前半後半",
            "zh": "整句",
            "words": [
                {"word": "前半", "start": 0.1, "end": 0.6},
                {"word": "後半", "start": 1.1, "end": 1.6},
            ],
        }])
        conformed = conform_to_axis(projection, rows)
        self.assertEqual([item["ja"] for item in conformed["subtitles"]], ["前半", "後半"])
        # The translation has no word timing to split on, so it stays whole on
        # the line the segment overlaps most rather than being cut at a guess.
        self.assertEqual([item["zh"] for item in conformed["subtitles"]], ["整句", ""])

    def test_word_spacing_follows_transcript_without_altering_timings(self) -> None:
        for source, tokens, expected in [
            ("Hello world. Next one", ["Hello", "world.", "Next", "one"], ["Hello world.", "Next one"]),
            ("It's fine.", ["It", "'s", " fine", "."], ["It's", "fine."]),
            ("こんにちは世界", ["こん", "にちは", "世", "界"], ["こんにちは", "世界"]),
            ("", ["Hello", "world.", "Next", "one"], ["Hello world.", "Next one"]),
        ]:
            with self.subTest(source=source):
                words = [{"word": token, "start": i / 2, "end": (i + 1) / 2} for i, token in enumerate(tokens)]
                result = conform_to_axis(self.stable([{"t0": 0, "t1": 2, "ja": source, "words": words}]),
                                         [row(0, 1), row(1, 2)])["subtitles"]
                self.assertEqual([item["ja"] for item in result], expected)
                self.assertEqual(result[0]["words"] + result[1]["words"], words)

    def test_corrected_text_is_never_rebuilt_from_raw_words(self) -> None:
        rows = [row(0, 1), row(1, 2)]
        projection = {
            "subtitles": [{
                "t0": 0.0,
                "t1": 1.2,
                "ja": "訂正済みの一行",
                "zh": "已纠错",
                "words": [{"word": "訂正", "start": 0.1, "end": 0.4}],
                "low_conf": True,
            }],
            "projection": {"schema": 1, "mode": "final"},
            "tracks": [],
        }
        conformed = conform_to_axis(projection, rows)
        self.assertEqual(conformed["subtitles"][0]["ja"], "訂正済みの一行")
        self.assertTrue(conformed["subtitles"][0]["low_conf"])
        self.assertEqual(conformed["subtitles"][1]["ja"], "")

    def test_text_outside_the_axis_lands_on_the_nearest_line(self) -> None:
        rows = [row(10, 11), row(20, 21)]
        projection = self.stable([
            {"t0": 1.0, "t1": 2.0, "ja": "前", "zh": ""},
            {"t0": 40.0, "t1": 41.0, "ja": "後", "zh": ""},
        ])
        conformed = conform_to_axis(projection, rows)
        self.assertEqual([item["ja"] for item in conformed["subtitles"]], ["前", "後"])

    def test_an_axis_without_speakers_stays_one_lane(self) -> None:
        # No diarization and nothing in the axis to stand in for it: the result
        # is exactly what an ordinary transcription produces, which is the
        # no-regression case.
        rows = [row(0, 1), row(1, 2)]
        conformed = conform_to_axis(self.stable([{"t0": 0.1, "t1": 1.9, "ja": "せりふ", "zh": ""}]), rows)
        self.assertEqual(conformed["tracks"], [])
        self.assertEqual(len(conformed["subtitles"]), 2)

    def test_speaker_rows_become_tracks(self) -> None:
        rows = [row(0, 4, spk="A"), row(4, 5, spk="B")]
        projection = self.stable([
            {"t0": 0.0, "t1": 4.0, "ja": "主", "zh": ""},
            {"t0": 4.0, "t1": 5.0, "ja": "客", "zh": ""},
        ])
        conformed = conform_to_axis(projection, rows)
        self.assertEqual([item["ja"] for item in conformed["subtitles"]], ["主"])
        self.assertEqual(conformed["tracks"][0]["name"], "B")
        self.assertEqual(conformed["track_meta"]["name"], "A")

    def test_aeg_japanese_axis_restores_source_style_after_native_timing_seating(self) -> None:
        rows = [
            {**row(1, 2, ja="一つ目"), "id": "source-row-1", "source_ass_event_id": "event-1", "source_ass_style": "Blue"},
            {**row(3, 4, ja="二つ目"), "id": "source-row-2", "source_ass_event_id": "event-2", "source_ass_style": "Red"},
        ]
        projection = self.stable([
            {"t0": 3, "t1": 4, "ja": "二つ目・校正", "zh": "第二条"},
            {"t0": 1, "t1": 2, "ja": "一つ目・校正", "zh": "第一条"},
        ])

        conformed = restore_aeg_ass_source_rows(
            conform_to_axis(projection, rows, preserve_shared_row_ids=True), rows
        )

        self.assertEqual([(item["t0"], item["t1"]) for item in conformed["subtitles"]], [(1.0, 2.0), (3.0, 4.0)])
        self.assertEqual([(item["ja"], item["zh"]) for item in conformed["subtitles"]], [
            ("一つ目・校正", "第一条"),
            ("二つ目・校正", "第二条"),
        ])
        self.assertEqual([item["id"] for item in conformed["subtitles"]], ["source-row-1", "source-row-2"])
        self.assertEqual([item["style"] for item in conformed["subtitles"]], [
            {"ja": "Blue", "zh": "Blue"},
            {"ja": "Red", "zh": "Red"},
        ])

    def test_simultaneous_speech_cannot_be_split_without_diarization(self) -> None:
        # The engine has no diarization (`features.diarization=false` on both
        # providers), so a passage where two people talk at once comes back as
        # one mixed stream of words that say when they were said and nothing
        # about who said them. Overlapping axis rows both cover those words, and
        # seating them by time necessarily puts some on the wrong speaker.
        #
        # Pinned rather than fixed: any other tie-break is a different guess
        # wearing the costume of an improvement. `assAxis.parseAxisFile` counts
        # these rows so the dialog can warn that they need proofreading.
        rows = [row(0, 4, spk="A"), row(3, 5, spk="B")]
        projection = self.stable([
            {"t0": 0.2, "t1": 3.8, "ja": "AB", "zh": "", "words": [
                {"word": "A", "start": 0.2, "end": 2.0},
                {"word": "B", "start": 3.2, "end": 3.8},
            ]},
        ])
        conformed = conform_to_axis(projection, rows)
        # Both words land on the row that starts first; B's line comes back
        # empty rather than holding the word spoken inside its own span.
        self.assertEqual([item["ja"] for item in conformed["subtitles"]], ["AB"])
        self.assertEqual([item["ja"] for item in conformed["tracks"][0]["segs"]], [""])

    def test_a_bound_row_writes_its_result_back_to_the_event(self) -> None:
        lane = {"src": "e3", "actor": "Haru", "line": {"align": {"k": "tag", "n": "an", "v": 8}}}
        bound = {**row(0, 1), "src": "e3", "bind": {"lang": "zh", "lane": lane, "style": "Haru-CN", "plain": ""}}
        projection = self.stable([{"t0": 0.1, "t1": 0.9, "ja": "おはよう", "zh": "早上好"}])
        item = conform_to_axis(projection, [bound, row(1, 2)])["subtitles"][0]
        self.assertEqual(item["ass"], {"zh": lane})
        self.assertEqual(item["style"], {"zh": "Haru-CN"})
        self.assertEqual((item["ja"], item["zh"]), ("おはよう", "早上好"))

    def test_inline_tags_stay_only_while_the_words_do(self) -> None:
        inline = [{"at": 1, "tags": []}]
        def bound(plain: str) -> dict:
            lane = {"src": "e0", "actor": "", "inline": inline}
            return {**row(0, 1, ja=plain), "bind": {"lang": "ja", "lane": lane, "style": "JP", "plain": plain}}
        projection = self.stable([{"t0": 0.1, "t1": 0.9, "ja": "元気", "zh": "还好"}])
        corrected = {**projection, "projection": {"schema": 1, "mode": "final"}}
        self.assertEqual(conform_to_axis(corrected, [bound("元気")])["subtitles"][0]["ass"]["ja"]["inline"], inline)
        self.assertNotIn("inline", conform_to_axis(corrected, [bound("元気？")])["subtitles"][0]["ass"]["ja"])

    def test_a_malformed_binding_is_refused(self) -> None:
        with self.assertRaises(AxisError):
            normalize_axis({"kind": "empty", "rows": [{**row(0, 1), "bind": {"lang": "fr", "lane": {}}}]})
        with self.assertRaises(AxisError):
            normalize_axis({"kind": "empty", "rows": [row(0, 1)], "ass": {"encoding": "latin-1"}})



class ProviderAxisTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / "video.mp4"
        self.source.write_bytes(b"fixture")
        self.provider = LocalProvider(self.root / "tasks", ROOT / "engines", issues=[])

    def tearDown(self) -> None:
        self.provider.shutdown()
        self.temp.cleanup()

    def request(self, **overrides) -> dict:
        request = {
            "schema": 1,
            "provider": "local",
            "source": {"kind": "local_file", "path": str(self.source), "title": "片子"},
            "target": "final-srt",
            "language": "ja",
            "device": "cuda",
            "gpu_budget_gb": 8,
            "correction": {"enabled": True, "media": "text"},
            "knowledge": "none",
            "cleanup_intermediate": False,
        }
        request.update(overrides)
        return request

    def test_axis_round_trips_through_the_document_directory(self) -> None:
        axis = {"kind": "empty", "filename": "轴.ass", "rows": [row(0, 1)]}
        self.provider.set_document_axis("loc_1", {"axis": axis})
        self.assertEqual(self.provider.document_axis("loc_1")["axis"]["kind"], "empty")
        self.provider.set_document_axis("loc_1", {"axis": None})
        self.assertIsNone(self.provider.document_axis("loc_1")["axis"])

    def test_finished_axes_do_not_start_a_task(self) -> None:
        from nonoka_x.local_provider import validate_request

        with self.assertRaisesRegex(ProviderError, "does not start a task"):
            validate_request(self.request(axis={"kind": "bi", "rows": [row(0, 1, "あ", "啊")]}))

    def test_a_source_text_axis_needs_the_final_target(self) -> None:
        from nonoka_x.local_provider import validate_request

        with self.assertRaisesRegex(ProviderError, "final-srt"):
            validate_request(self.request(target="raw-srt", axis={"kind": "ja", "rows": [row(0, 1, "あ")]}))

    def test_a_source_text_axis_reaches_the_worker(self) -> None:
        from nonoka_x.local_provider import validate_request

        validated = validate_request(self.request(axis={"kind": "ja", "rows": [row(0, 1, "あ")]}))
        self.assertEqual(validated["axis"]["kind"], "ja")
        self.assertEqual(validated["axis"]["rows"][0]["ja"], "あ")

    def test_import_writes_an_editable_document_and_clears_the_axis(self) -> None:
        self.provider.set_document_axis("loc_1", {"axis": {"kind": "bi", "rows": [row(0, 1, "あ", "啊")]}})
        document = self.provider.import_axis({
            "video_id": "loc_1",
            "title": "片子",
            "source_path": str(self.source),
            "axis": {"kind": "bi", "filename": "修订 字幕.ass", "rows": [row(0, 1, "あ", "啊"), row(1, 2, "い", "咦")]},
        })
        self.assertEqual(len(document["subtitles"]), 2)
        self.assertEqual(document["version_source"], {"kind": "subtitle-file", "filename": "修订 字幕.ass"})
        self.assertEqual(document["edit_baseline"]["version_source"], document["version_source"])
        self.assertEqual(self.provider.document("loc_1")["subtitles"][1]["zh"], "咦")
        self.assertEqual(self.provider.document("loc_1")["version_source"], document["version_source"])
        # A finished import has nothing left to reshape; leaving the axis behind
        # would silently re-seat the next run on this video.
        self.assertIsNone(self.provider.document_axis("loc_1")["axis"])

    def test_import_rejects_axis_event_references_outside_the_source_ass(self) -> None:
        with self.assertRaisesRegex(ProviderError, "unknown ASS Event"):
            self.provider.import_axis({
                "video_id": "loc_1",
                "axis": {"kind": "zh", "rows": [{
                    **row(0, 1, zh="字幕"),
                    "ass_event_ids": {"zh": "not-in-source"},
                    "style": {"zh": "Main"},
                }]},
                "ass_document": {"events": [{
                    "id": "source-event", "kind": "Dialogue", "fields": {"style": "Main"}, "text": "字幕",
                }]},
            })

    def test_rejected_aeg_task_start_leaves_an_existing_draft_unchanged(self) -> None:
        video_id = "loc_aeg_task_failure"
        current_rows = [{
            **row(0, 1, ja="当前原文", zh="当前译文"), "id": "current-row",
            "source_ass_event_id": "current-event", "source_ass_style": "Current",
        }]
        current_styles = "[V4+ Styles]\nFormat: Name, Fontname\nStyle: Current,Arial\n"
        current = self.provider.import_axis({
            "video_id": video_id,
            "axis": {"kind": "bi", "rows": current_rows},
            "aeg_document": aeg_document_for_rows(current_rows),
            "styles": current_styles,
        })
        incoming_rows = [{
            **row(2, 3, ja="新源行"), "id": "incoming-row",
            "source_ass_event_id": "incoming-event", "source_ass_style": "Incoming",
        }]
        incoming_styles = "[V4+ Styles]\nFormat: Name, Fontname\nStyle: Incoming,Arial\n"

        incoming_axis = {
            "kind": "ja", "aeg_import": True, "rows": incoming_rows,
            "source_styles": incoming_styles, "aeg_document": aeg_document_for_rows(incoming_rows),
        }
        self.provider.set_document_axis(video_id, {"axis": {
            "kind": "result-policy", "axis": incoming_axis,
            "result_mode": "replace", "target_document_id": video_id,
            "expected_revision": current["rev"], "styles": current_styles,
        }})

        self.provider._issues = [{"code": "missing_engine", "message": "test task start rejection"}]
        with self.assertRaisesRegex(ProviderError, "test task start rejection"):
            self.provider.start(self.request(
                source={
                    "kind": "local_file", "path": str(self.source), "title": "片子", "video_id": video_id,
                },
                axis={"kind": "ja", "rows": [row(2, 3, ja="新源行")]},
            ))

        self.assertEqual(self.provider.document(video_id), current)
        saved_sidecar = self.provider.document_axis(video_id)
        self.assertEqual(saved_sidecar["axis"]["aeg_document"], aeg_document_for_rows(incoming_rows))
        self.assertEqual(saved_sidecar["result_policy"], {
            "result_mode": "replace", "target_document_id": video_id,
            "expected_revision": current["rev"], "styles": current_styles,
        })

    def test_japanese_ass_result_projects_correction_rows_by_source_order_and_style(self) -> None:
        video_id = "loc_ass_japanese"
        rows = [
            {**row(1, 2, ja="一つ目"), "id": "source-row-1", "source_ass_event_id": "event-1", "source_ass_style": "Blue"},
            {**row(3, 4, ja="二つ目"), "id": "source-row-2", "source_ass_event_id": "event-2", "source_ass_style": "Red"},
        ]
        source_styles = (
            "[V4+ Styles]\nFormat: Name, Fontname, Fontsize\n"
            "Style: Blue,SourceFont,46\nStyle: Red,SourceFont,48\n"
        )
        self.provider.set_document_axis(video_id, {"axis": {
            "kind": "ja", "aeg_import": True, "rows": rows, "source_styles": source_styles,
            "aeg_document": aeg_document_for_rows(rows),
        }})
        artifact_dir = self.provider.root / "axis-artifacts"
        artifact_dir.mkdir()
        stable = artifact_dir / "stable.json"
        stable.write_text(json.dumps({
            "schema": 1, "engine": "fixture", "language": "ja", "duration": 4,
            "lines": [
                {"id": "1", "start": 1, "end": 2, "text": "一つ目"},
                {"id": "2", "start": 3, "end": 4, "text": "二つ目"},
            ],
        }, ensure_ascii=False), encoding="utf-8")
        annotated = artifact_dir / "final-annotated.csv"
        annotated.write_text(
            "# type|position|duration|gap|corrected|translation|conf|char_count|note\n"
            "sub|2|1|0|二つ目・校正|第二条|high|5|\n"
            "sub|1|1|0|一つ目・校正|第一条|high|5|\n",
            encoding="utf-8",
        )
        final = artifact_dir / "final.srt"
        final.write_text(
            "1\n00:00:03,000 --> 00:00:04,000\n第二条\n\n"
            "2\n00:00:01,000 --> 00:00:02,000\n第一条\n",
            encoding="utf-8",
        )
        correction = artifact_dir / "correction.json"
        correction.write_text(json.dumps({
            "schema": 1, "engine": "fixture", "mode": "final",
            "lines": [
                {"start": 3, "end": 4, "source": "二つ目・校正", "translation": "第二条"},
                {"start": 1, "end": 2, "source": "一つ目・校正", "translation": "第一条"},
            ],
        }, ensure_ascii=False), encoding="utf-8")
        result = self.provider._project_manifest(
            video_id,
            {"title": "ASS 日文轴", "path": str(self.source)},
            {"artifacts": {
                "transcript_json": {"uri": stable.as_uri()},
                "correction_json": {"uri": correction.as_uri()},
                "annotated_csv": {"uri": annotated.as_uri()},
                "final_srt": {"uri": final.as_uri()},
            }},
            projection_intent={
                "result_mode": "replace",
                "target_document_id": video_id,
                "preserve_user_state": False,
            },
        )

        self.assertEqual([(item["ja"], item["zh"], item["t0"], item["t1"]) for item in result["subtitles"]], [
            ("一つ目・校正", "第一条", 1.0, 2.0),
            ("二つ目・校正", "第二条", 3.0, 4.0),
        ])
        self.assertEqual([item["style"] for item in result["subtitles"]], [
            {"ja": "Blue", "zh": "Blue"},
            {"ja": "Red", "zh": "Red"},
        ])
        self.assertEqual([item["id"] for item in result["subtitles"]], ["source-row-1", "source-row-2"])
        self.assertNotIn("ass_document", result, "the generated task result does not write back the source ASS")
        self.assertEqual(result["styles"], source_styles,
                         "Aeg whole replacement carries the input ASS Style table without old policy styles")

    def test_aeg_empty_axis_result_keeps_style_and_native_source_axis_identity(self) -> None:
        video_id = "loc_aeg_empty_identity"
        row_value = {
            **row(1, 2), "id": "source-empty-row", "source_ass_event_id": "source-empty-event",
            "source_ass_style": "Caption",
        }
        source_styles = "[V4+ Styles]\nFormat: Name, Fontname\nStyle: Caption,Arial\n"
        self.provider.set_document_axis(video_id, {"axis": {
            "kind": "empty", "aeg_source": True, "rows": [row_value],
            "source_styles": source_styles,
        }})
        artifact_dir = self.provider.root / "aeg-empty-artifacts"
        artifact_dir.mkdir()
        correction = artifact_dir / "correction.json"
        correction.write_text(json.dumps({
            "schema": 1, "engine": "fixture", "mode": "final",
            "lines": [{"start": 1, "end": 2, "source": "识别原文", "translation": "识别译文"}],
        }, ensure_ascii=False), encoding="utf-8")

        result = self.provider._project_manifest(
            video_id, {"title": "Aeg empty identity", "path": str(self.source)},
            {"artifacts": {"correction_json": {"uri": correction.as_uri()}}},
        )

        self.assertNotEqual(result["subtitles"][0].get("id"), "source-empty-row")
        self.assertEqual(result["subtitles"][0]["source_axis_row_id"], "1")
        self.assertEqual(result["subtitles"][0]["style"], {"ja": "Caption", "zh": "Caption"})
        self.assertEqual(result["styles"], source_styles)

    def test_empty_ass_result_keeps_same_time_source_styles_and_assigns_ambiguous_text_to_first_event(self) -> None:
        video_id = "loc_ass_empty"
        rows = [
            {**row(1, 2), "source_ass_event_id": "event-first", "source_ass_style": "Caption A"},
            {**row(1, 2), "source_ass_event_id": "event-second", "source_ass_style": "Caption B"},
        ]
        self.provider.set_document_axis(video_id, {"axis": {
            "kind": "empty",
            "rows": rows,
            "source_styles": "[V4+ Styles]\nFormat: Name, Fontname\nStyle: Caption A,Arial\nStyle: Caption B,Arial\n",
        }})
        artifact_dir = self.provider.root / "empty-axis-artifacts"
        artifact_dir.mkdir()
        stable = artifact_dir / "stable.json"
        stable.write_text(json.dumps({
            "schema": 1, "engine": "fixture", "language": "ja", "duration": 2,
            "lines": [{"id": "1", "start": 1, "end": 2, "text": "识别"}],
        }, ensure_ascii=False), encoding="utf-8")

        result = self.provider._project_manifest(
            video_id,
            {"title": "ASS 空轴", "path": str(self.source)},
            {"artifacts": {"transcript_json": {"uri": stable.as_uri()}}},
            projection_intent={
                "styles": "[V4+ Styles]\nFormat: Name, Fontname\nStyle: Machine,Arial\n",
                "result_mode": "replace",
                "target_document_id": video_id,
            },
        )

        self.assertEqual([item["ja"] for item in result["subtitles"]], ["识别", ""])
        self.assertEqual([item["zh"] for item in result["subtitles"]], ["", ""])
        self.assertEqual([item["t0"] for item in result["subtitles"]], [1.0, 1.0])
        self.assertEqual([item["style"] for item in result["subtitles"]], [
            {"ja": "Caption A", "zh": "Caption A"},
            {"ja": "Caption B", "zh": "Caption B"},
        ])
        self.assertEqual([item["source_axis_row_id"] for item in result["subtitles"]], ["1", "2"])
        self.assertNotIn("ass_document", result)

    def test_complete_ass_with_only_generated_dialogues_imports_without_source_rows(self) -> None:
        incoming_ass = {
            "schema": 1,
            "script_info": {"title": "Generated only"},
            "styles": [],
            "events": [
                {"id": "fx-0", "kind": "Dialogue", "fields": {
                    "start": "0:00:00.50", "end": "0:00:01.40", "style": "Default",
                    "effect": "fx", "vendorflag": "keep-generated",
                }, "text": r"{\an5}生成行, 原始 Text"},
                {"id": "comment-0", "kind": "Comment", "fields": {
                    "start": "0:00:00.25", "end": "0:00:01.60", "style": "Template",
                    "effect": "", "vendorflag": "keep-comment",
                }, "text": "Template source"},
            ],
            "eventOrder": ["fx-0", "comment-0"],
            "nodes": [
                {"kind": "event", "eventId": "fx-0"},
                {"kind": "event", "eventId": "comment-0"},
            ],
            "unknown_sections": [{"name": "Future Section", "content": "opaque ASS data"}],
        }

        imported = self.provider.import_axis({
            "video_id": "loc_fx_only",
            "title": "Generated only",
            "axis": {"kind": "empty", "filename": "generated.ass", "rows": []},
            "ass_document": incoming_ass,
        })

        self.assertEqual(imported["subtitles"], [])
        self.assertEqual(imported["ass_document"], incoming_ass)
        self.assertEqual(imported["ass_document"]["eventOrder"], ["fx-0", "comment-0"])
        self.assertEqual(imported["ass_document"]["events"][0]["text"], r"{\an5}生成行, 原始 Text")
        self.assertEqual(imported["ass_document"]["events"][0]["fields"]["vendorflag"], "keep-generated")

    def test_projection_lands_on_a_recorded_axis(self) -> None:
        self.provider.set_document_axis("loc_1", {"axis": {"kind": "empty", "rows": [row(0, 1), row(1, 2)]}})
        document = self.provider.project_contents({
            "video_id": "loc_1",
            "task_id": "cloud_raw_on_imported_axis",
            "artifacts": {"transcript_json":
                '{"schema":1,"engine":"mai2","language":"ja","duration":2.0,'
                '"lines":[{"id":"1","start":0.1,"end":1.8,"text":"認識結果"}]}'},
        })
        self.assertEqual([(item["t0"], item["t1"]) for item in document["subtitles"]], [(0.0, 1.0), (1.0, 2.0)])
        self.assertEqual([item["ja"] for item in document["subtitles"]], ["認識結果", ""])

    def test_an_ass_axis_run_patches_the_file_it_came_from(self) -> None:
        text = "[Events]\r\nDialogue: 0,0:00:00.00,0:00:01.00,Haru-CN,Haru,0,0,0,,打轴备注\r\n"
        lane = {"src": "e0", "actor": "Haru"}
        axis = {
            "kind": "empty",
            "rows": [{**row(0, 1), "src": "e0", "bind": {"lang": "zh", "lane": lane, "style": "Haru-CN", "plain": "打轴备注"}}],
            "ass": {"text": text, "file": "ep01.ass", "encoding": "gbk", "bom": False, "passthrough": [],
                    "styles": "[V4+ Styles]\nStyle: Haru-CN,Arial,48\n"},
        }
        recorded = self.provider.set_document_axis("loc_1", {"axis": axis})["axis"]
        self.assertNotIn("text", recorded["ass"])
        transcript = self.root / "tasks" / "transcript.json"
        transcript.write_text(
            '{"schema":1,"engine":"mai2","language":"ja","duration":2.0,'
            '"lines":[{"id":"1","start":0.1,"end":0.9,"text":"認識結果"}]}',
            encoding="utf-8",
        )
        manifest = {"schema": 1, "artifacts": {"transcript_json": {"uri": transcript.resolve().as_uri()}}}
        document = self.provider._project_manifest("loc_1", {"title": "片子"}, manifest)
        self.assertEqual(document["ass_import"]["sha"], recorded["ass"]["sha"])
        self.assertEqual(document["ass_import"]["encoding"], "gbk")
        self.assertIn("Style: Haru-CN", document["styles"])
        self.assertEqual(document["subtitles"][0]["ass"], {"zh": lane})
        self.assertEqual(document["subtitles"][0]["ja"], "認識結果")
        self.assertEqual(self.provider.document_ass("loc_1")["text"], text)





class SidecarAxisRouteTests(unittest.TestCase):
    """The axis surface is new routing, and nothing else exercises it."""

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.provider = LocalProvider(self.root / "tasks", ROOT / "engines", issues=[])
        try:
            self.server = SidecarServer(("127.0.0.1", 0), self.provider, "secret-token")
        except PermissionError:
            self.provider.shutdown()
            self.temp.cleanup()
            self.skipTest("sandbox does not permit a loopback listener")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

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

    def test_axis_and_import_routes_round_trip(self) -> None:
        axis = {"kind": "bi", "filename": "轴.ass", "rows": [row(0, 1, "あ", "啊")]}
        self.assertEqual(self.call("PUT", "/v1/documents/loc_1/axis", {"axis": axis})["axis"]["kind"], "bi")
        self.assertEqual(self.call("GET", "/v1/documents/loc_1/axis")["axis"]["rows"][0]["zh"], "啊")
        document = self.call("POST", "/v1/documents/import", {"video_id": "loc_1", "title": "片子", "axis": axis})
        self.assertEqual(len(document["subtitles"]), 1)
        self.assertTrue(document["subtitles"][0]["id"])
        self.assertEqual(
            {key: value for key, value in document["subtitles"][0].items() if key != "id"},
            {"t0": 0.0, "t1": 1.0, "ja": "あ", "zh": "啊"},
        )
        self.assertEqual(self.call("GET", "/v1/documents/loc_1")["video_id"], "loc_1")

    def test_a_malformed_axis_is_refused_by_code(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.call("PUT", "/v1/documents/loc_1/axis", {"axis": {"kind": "empty", "rows": [row(2, 2)]}})
        self.assertEqual(raised.exception.code, 400)
        self.assertEqual(json.load(raised.exception)["error"]["code"], "invalid_axis")

    def test_multispeaker_ja_ass_axis_keeps_source_visible_and_preserves_inline_across_newlines(self) -> None:
        from nonoka_x.axis import conform_to_axis

        rows = [
            {
                "t0": 0.0, "t1": 2.0, "ja": "こん にちは", "zh": "", "spk": "A",
                "bind": {
                    "lang": "ja", "style": "A-JP", "plain": "こん\nにちは",
                    "lane": {"src": "e0", "inline": [{"at": 2, "tags": [{"k": "tag", "n": "b", "v": 1}]}]},
                },
            },
            {
                "t0": 2.0, "t1": 3.0, "ja": "やあ", "zh": "", "spk": "B",
                "bind": {"lang": "ja", "style": "B-JP", "plain": "やあ", "lane": {"src": "e1"}},
            },
        ]
        projection = {
            "subtitles": [
                {"t0": 0.0, "t1": 2.0, "ja": "こん にちは", "zh": "你好"},
                {"t0": 2.0, "t1": 3.0, "ja": "やあ", "zh": "嗨"},
            ]
        }
        out = conform_to_axis(projection, rows)
        self.assertEqual(out["subtitles"][0]["ja"], "こん\nにちは")
        self.assertIn("inline", out["subtitles"][0]["ass"]["ja"])
        self.assertEqual(out["tracks"][0]["ja"]["hidden"], False)



if __name__ == "__main__":
    unittest.main()
