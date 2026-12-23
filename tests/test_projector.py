"""The projection: FineSub's products -> `correction.json` (the correction package) -> EditDocument (the core).

Until WP-L the core lined FineSub's products up itself; that moved into the
correction package's adapter (`finesub_correct.document`), and the core copies
`correction.json` line by line. These tests drive both halves, as a task does:
`project_edit_document` below is the old signature over the two steps.
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from finesub.speech.diarization.judgments import Inserted, Judgments
from finesub.subtitles.stable_rows import lines_hash
from finesub_correct.document import ProjectionError, parse_srt, write_correction
from nonoka_x import projector
from nonoka_x.document_store import DocumentStore, RevisionConflict
from nonoka_x.projector import hide_source_lanes


def project_edit_document(
    stable: Path,
    *,
    annotated_csv: Path | None = None,
    final_srt: Path | None = None,
    correction_mode: Path | None = None,
    video_id: str,
    title: str,
) -> dict:
    """FineSub's products through `correction.json` into a document, as a task's two halves do."""

    with tempfile.TemporaryDirectory() as temp:
        correction = write_correction(
            Path(temp) / "correction.json", stable, annotated_csv=annotated_csv, final_srt=final_srt,
            correction_mode=correction_mode,
        )
        return projector.project_edit_document(correction_json=correction, video_id=video_id, title=title)


FIXTURES = Path(__file__).parent / "fixtures" / "finesub"


class ProjectorTests(unittest.TestCase):
    def test_srt_parser_accepts_blank_line_between_index_and_timing(self) -> None:
        cues = parse_srt(
            "1\r\n\r\n00:00:01,000 --> 00:00:02,000\r\n第一句\r\n\r\n"
            "2\r\n\r\n00:00:03,000 --> 00:00:04,500\r\n第二句\r\n"
        )

        self.assertEqual([(cue.start, cue.end, cue.text) for cue in cues], [
            (1.0, 2.0, "第一句"),
            (3.0, 4.5, "第二句"),
        ])

    def test_srt_parser_accepts_empty_text(self) -> None:
        self.assertEqual(parse_srt(""), [])
        self.assertEqual(parse_srt("\n"), [])
        self.assertEqual(parse_srt("\ufeff  \r\n"), [])

    def test_srt_parser_still_rejects_files_without_any_timing(self) -> None:
        with self.assertRaisesRegex(ProjectionError, "has no timing lines"):
            parse_srt("1\n\n")

    def test_srt_parser_treats_loose_text_between_timings_as_cue_body(self) -> None:
        cues = parse_srt(
            "1\n00:00:01,000 --> 00:00:02,000\n第一行\n\n溶于清水的身体\n\n"
            "2\n00:00:03,000 --> 00:00:04,000\n第二行\n"
        )

        self.assertEqual(cues[0].text, "第一行\n溶于清水的身体")
        self.assertEqual(cues[1].text, "第二行")

    def test_final_projection_recovers_empty_srt_cue_from_annotated_translation(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            final_srt = Path(temp) / "empty-cue.srt"
            final_srt.write_text(
                "1\n00:00:01,000 --> 00:00:03,000\n\n"
                "2\n00:00:04,000 --> 00:00:05,000\n回头见\n",
                encoding="utf-8",
            )

            document = project_edit_document(
                FIXTURES / "sample-stable.json",
                annotated_csv=FIXTURES / "sample-annotated.csv",
                final_srt=final_srt,
                video_id="video-1",
                title="Sample",
            )

        self.assertEqual(document["subtitles"][0]["ja"], "おはようございます")
        self.assertEqual(document["subtitles"][0]["zh"], "早上好")
        self.assertEqual(document["subtitles"][1]["zh"], "回头见")

    def test_stable_only_projection_preserves_words(self) -> None:
        document = project_edit_document(
            FIXTURES / "sample-stable.json", video_id="video-1", title="Sample"
        )
        self.assertEqual(document["projection"]["mode"], "stable")
        self.assertEqual(document["subtitles"][0]["ja"], "おはよう")
        self.assertEqual(document["subtitles"][0]["zh"], "")
        self.assertEqual(document["subtitles"][0]["words"][0]["word"], "おはよう")
        self.assertTrue(document["subtitles"][2]["low_conf"])

    @staticmethod
    def _split_stable(directory: Path) -> Path:
        """A stable of two lines whose first is cut by acoustic row splitting."""

        def word(text: str, start: float, end: float) -> dict[str, object]:
            return {"word": text, "start": start, "end": end}

        segments = [
            {"id": "1", "start": 0.0, "end": 2.0, "text": "AB",
             "words": [word("A", 0.0, 1.0), word("B", 1.0, 2.0)]},
            {"id": "2", "start": 3.0, "end": 4.0, "text": "C", "words": [word("C", 3.0, 4.0)]},
        ]
        stable = directory / "task-stable.json"
        stable.write_text(json.dumps({"segments": segments}), encoding="utf-8")
        (directory / "task-diar-rows.json").write_text(
            json.dumps({
                "version": 1,
                "stable": lines_hash(segments),
                "speaker": {},
                "split": {"chosen": True, "version": 1, "cuts": 1},
                "rows": [
                    {"split": {"at": 1, "speakers": [{"track": 0}, {"track": 1}]}},
                    {"speaker": {"track": 0}},
                ],
            }),
            encoding="utf-8",
        )
        return stable

    def test_acoustic_split_rows_and_labels_come_from_the_rows_file(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            stable = self._split_stable(Path(temporary))
            document = project_edit_document(stable, video_id="video-1", title="Sample")
        self.assertEqual(
            [(item["ja"], item["t0"], item["t1"], item.get("spk")) for item in document["subtitles"]],
            # ends padded 0.3 s (A stops at B's start): the raw timeline pass
            [("A", 0.0, 1.0, "s1"), ("B", 1.0, 2.3, "s2"), ("C", 3.0, 4.3, "s1")],
        )

    def test_annotated_ids_count_the_split_rows(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            stable = self._split_stable(directory)
            annotated = directory / "task-annotated.csv"
            annotated.write_text(
                "# type|position|duration|gap|corrected|translation|conf|char_count|note\n"
                "sub|2|1.0|0.0|B|乙|high|1|\n"
                "sub|3|1.0|1.0|C|丙|high|1|\n",
                encoding="utf-8",
            )
            final = directory / "task.srt"
            final.write_text(
                "1\n00:00:01,000 --> 00:00:02,000\n乙\n\n2\n00:00:03,000 --> 00:00:04,000\n丙\n",
                encoding="utf-8",
            )
            document = project_edit_document(
                stable, annotated_csv=annotated, final_srt=final, video_id="video-1", title="Sample"
            )
        self.assertEqual([item["words"][0]["word"] for item in document["subtitles"]], ["B", "C"])
        self.assertEqual([item["spk"] for item in document["subtitles"]], ["s2", "s1"])

    def test_a_judges_second_half_and_inserted_line_have_ids(self) -> None:
        judgments = Judgments(
            moved={},
            halves={"1": (1, 1)},
            inserts=(Inserted(after="2", text="X", track=1, heard=(4.0, 5.0), shown=(4.0, 5.0)),),
        )
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            segments = [
                {"id": "1", "start": 0.0, "end": 2.0, "text": "AB", "speaker": {"track": 0},
                 "words": [{"word": "A", "start": 0.0, "end": 1.0}, {"word": "B", "start": 1.0, "end": 2.0}]},
                {"id": "2", "start": 3.0, "end": 4.0, "text": "C", "speaker": {"track": 0},
                 "words": [{"word": "C", "start": 3.0, "end": 4.0}]},
            ]
            stable = directory / "task-stable.json"
            stable.write_text(json.dumps({"segments": segments}), encoding="utf-8")
            annotated = directory / "task-annotated.csv"
            annotated.write_text(
                "# type|position|duration|gap|corrected|translation|conf|char_count|note\n"
                "sub|1b|1.0|0.0|B|乙|high|1|\n"
                "sub|2i|1.0|1.0|X|丁|high|1|\n",
                encoding="utf-8",
            )
            final = directory / "task.srt"
            final.write_text(
                "1\n00:00:01,000 --> 00:00:02,000\n乙\n\n2\n00:00:04,000 --> 00:00:05,000\n丁\n",
                encoding="utf-8",
            )
            with mock.patch("finesub.speech.diarization.product.read_judgments", return_value=judgments):
                document = project_edit_document(
                    stable, annotated_csv=annotated, final_srt=final, video_id="video-1", title="Sample"
                )
        self.assertEqual([item["zh"] for item in document["subtitles"]], ["乙", "丁"])
        self.assertEqual(document["subtitles"][0]["words"][0]["word"], "B")
        self.assertNotIn("words", document["subtitles"][1])

    def test_final_projection_merges_source_words_and_uses_final_timeline(self) -> None:
        document = project_edit_document(
            FIXTURES / "sample-stable.json",
            annotated_csv=FIXTURES / "sample-annotated.csv",
            final_srt=FIXTURES / "sample-final.srt",
            video_id="video-1",
            title="Sample",
        )
        first = document["subtitles"][0]
        self.assertEqual((first["t0"], first["t1"]), (1.0, 3.0))
        self.assertEqual(first["ja"], "おはようございます")
        self.assertEqual(first["zh"], "早上好")
        self.assertEqual([word["word"] for word in first["words"]], ["おはよう", "ございます"])
        self.assertTrue(document["subtitles"][1]["low_conf"])

    def test_empty_stable_projects_to_empty_subtitles(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            stable = root / "silent-stable.json"
            stable.write_text(json.dumps({"segments": []}), encoding="utf-8")

            document = project_edit_document(stable, video_id="video-1", title="Silent")
            self.assertEqual(document["subtitles"], [])
            self.assertEqual(document["projection"], {"schema": 1, "mode": "stable"})

            annotated = root / "silent-annotated.csv"
            annotated.write_text("# type|position|duration|gap|corrected|translation|conf|char_count|spk|note\n", encoding="utf-8")
            final = root / "silent.srt"
            final.write_text("\n", encoding="utf-8")
            final_doc = project_edit_document(
                stable, annotated_csv=annotated, final_srt=final, video_id="video-1", title="Silent"
            )
            self.assertEqual(final_doc["subtitles"], [])
            self.assertEqual(final_doc["projection"], {"schema": 1, "mode": "final"})

    def test_all_empty_translations_with_empty_final_srt_projects(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            stable = root / "filler-stable.json"
            stable.write_text(json.dumps({"segments": [{"start": 1.0, "end": 1.4, "text": "呃"}]}), encoding="utf-8")
            annotated = root / "filler-annotated.csv"
            annotated.write_text(
                "# type|position|duration|gap|corrected|translation|conf|char_count|spk|note\n"
                "sub|1|0.4||呃||high|0||整行只有垫词\n",
                encoding="utf-8",
            )
            final = root / "filler.srt"
            final.write_text("\n", encoding="utf-8")
            document = project_edit_document(
                stable, annotated_csv=annotated, final_srt=final, video_id="video-1", title="Filler"
            )
            self.assertEqual(len(document["subtitles"]), 1)
            self.assertEqual(document["subtitles"][0]["ja"], "呃")
            self.assertEqual(document["subtitles"][0]["zh"], "")

    def test_non_empty_annotated_with_empty_final_srt_still_refuses(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            empty_srt = Path(temp) / "empty.srt"
            empty_srt.write_text("\n", encoding="utf-8")
            with self.assertRaisesRegex(ProjectionError, "row counts differ"):
                project_edit_document(
                    FIXTURES / "sample-stable.json",
                    annotated_csv=FIXTURES / "sample-annotated.csv",
                    final_srt=empty_srt,
                    video_id="video-1",
                    title="Sample",
                )

    def test_stable_without_segments_list_still_refuses(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            bad = Path(temp) / "bad-stable.json"
            bad.write_text(json.dumps({"segments": "not-a-list"}), encoding="utf-8")
            with self.assertRaisesRegex(ProjectionError, "segments list"):
                project_edit_document(bad, video_id="video-1", title="Bad")

    def test_row_count_mismatch_fails_instead_of_zipping(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            one_cue = Path(temp) / "one.srt"
            one_cue.write_text(
                "1\n00:00:01,000 --> 00:00:02,000\n一\n", encoding="utf-8"
            )
            with self.assertRaisesRegex(ProjectionError, "row counts differ"):
                project_edit_document(
                    FIXTURES / "sample-stable.json",
                    annotated_csv=FIXTURES / "sample-annotated.csv",
                    final_srt=one_cue,
                    video_id="video-1",
                    title="Sample",
                )

    def correct_only_run(self, temp: str, *, recorded: bool = True) -> dict[str, Path]:
        """A Chinese run as the engine leaves it: the filler line is in the annotated rows, not the subtitle."""

        root = Path(temp)
        stable = root / "zh-stable.json"
        stable.write_text(json.dumps({"segments": [
            {"start": 1.0, "end": 2.0, "text": "就是那个那个新角色"},
            {"start": 2.4, "end": 2.6, "text": "呃"},
            {"start": 3.0, "end": 4.0, "text": "下期再讲"},
        ]}, ensure_ascii=False), encoding="utf-8")
        annotated = root / "zh-annotated.csv"
        annotated.write_text(
            "# type|position|duration|gap|corrected|translation|conf|char_count|spk|note\n"
            "sub|1|1.0||就是那个那个新角色|就是那个新角色|high|7||\n"
            "sub|2|0.2|0.4|呃||high|0||整行只有垫词\n"
            "sub|3|1.0|0.4|下期再讲|下期再讲|high|4||\n",
            encoding="utf-8",
        )
        final = root / "zh.srt"
        final.write_text(
            "1\n00:00:01,000 --> 00:00:02,300\n就是那个新角色\n\n"
            "2\n00:00:03,000 --> 00:00:04,300\n下期再讲\n",
            encoding="utf-8",
        )
        mode = root / "correction-mode.json"
        if recorded:
            mode.write_text('{"version": 1, "mode": "single", "proofread": false, "correct_only": true}', encoding="utf-8")
        return {"stable": stable, "annotated": annotated, "final": final, "mode": mode}

    def project_run(self, run: dict[str, Path]) -> dict:
        return project_edit_document(
            run["stable"],
            annotated_csv=run["annotated"],
            final_srt=run["final"],
            correction_mode=run["mode"],
            video_id="video-1",
            title="中文",
        )

    def test_a_filler_row_keeps_its_transcript_without_taking_a_cue(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            document = self.project_run(self.correct_only_run(temp))

        self.assertEqual(
            [(row["t0"], row["t1"], row["ja"], row["zh"]) for row in document["subtitles"]],
            [
                (1.0, 2.3, "就是那个那个新角色", "就是那个新角色"),
                (2.4, 2.6, "呃", ""),
                (3.0, 4.3, "下期再讲", "下期再讲"),
            ],
        )
        self.assertEqual(document["projection"], {"schema": 1, "mode": "final", "correct_only": True})

    def test_a_task_without_the_correct_only_record_stays_a_translation(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            document = self.project_run(self.correct_only_run(temp, recorded=False))

        self.assertEqual(document["projection"], {"schema": 1, "mode": "final"})
        self.assertFalse(document["track_meta"]["ja"]["hidden"])

    def test_hiding_source_lanes_covers_the_speaker_tracks_and_keeps_styles(self) -> None:
        hidden = hide_source_lanes({
            "track_meta": {"name": "A", "ja": {"hidden": False, "style": "origin"}, "zh": {"hidden": False, "style": "cn"}},
            "tracks": [{"id": "d1", "ja": {"hidden": False, "style": "x"}, "zh": {"hidden": False, "style": "cn"}}],
        })

        self.assertEqual(hidden["track_meta"]["ja"], {"hidden": True, "style": "origin"})
        self.assertFalse(hidden["track_meta"]["zh"]["hidden"])
        self.assertEqual(hidden["tracks"][0]["ja"], {"hidden": True, "style": "x"})
        self.assertFalse(hidden["tracks"][0]["zh"]["hidden"])

    def test_zero_duration_stable_segment_is_widened_instead_of_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            stable = Path(temp) / "collapsed-stable.json"
            stable.write_text(
                json.dumps(
                    {
                        "segments": [
                            {"id": "1", "start": 1.0, "end": 1.0, "text": "はい"},
                            {"id": "2", "start": 1.02, "end": 1.02, "text": "うん"},
                            {"id": "3", "start": 4.0, "end": 4.0, "text": "またね"},
                        ]
                    }
                ),
                encoding="utf-8",
            )

            document = project_edit_document(stable, video_id="video-1", title="Sample")

        timings = [(cue["t0"], cue["t1"]) for cue in document["subtitles"]]
        # The second segment starts before the floor would put the first one's
        # end, so the first stops there instead of swallowing it; then the 0.3 s pad and the least time shown (0.6 s).
        self.assertEqual(timings, [(1.0, 1.02), (1.02, 1.62), (4.0, 4.6)])

    def test_zero_duration_final_srt_cue_is_widened_instead_of_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            final_srt = Path(temp) / "collapsed.srt"
            final_srt.write_text(
                "1\n00:00:01,000 --> 00:00:01,000\n早上好\n\n"
                "2\n00:00:04,000 --> 00:00:05,000\n再见\n",
                encoding="utf-8",
            )

            document = project_edit_document(
                FIXTURES / "sample-stable.json",
                annotated_csv=FIXTURES / "sample-annotated.csv",
                final_srt=final_srt,
                video_id="video-1",
                title="Sample",
            )

        first = document["subtitles"][0]
        self.assertEqual((first["t0"], first["t1"]), (1.0, 1.04))
        self.assertEqual(first["zh"], "早上好")

    def test_a_table_without_its_header_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            annotated = Path(temp) / "bare-annotated.csv"
            annotated.write_text("sub|1|1.0|0.0|B|乙|high|1|\n", encoding="utf-8")
            with self.assertRaisesRegex(ProjectionError, "before the header"):
                project_edit_document(
                    FIXTURES / "sample-stable.json", annotated_csv=annotated,
                    final_srt=FIXTURES / "sample-final.srt", video_id="video-1", title="Sample",
                )


class DocumentStoreTests(unittest.TestCase):
    def projection(self) -> dict:
        return project_edit_document(
            FIXTURES / "sample-stable.json", video_id="video-1", title="Sample"
        )

    def test_save_uses_revision_and_writes_history(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            store = DocumentStore(temp)
            created = store.create("video-1", self.projection(), artifacts={"schema": 1})
            saved = store.save(
                "video-1", expected_rev=created["rev"], subtitles=created["subtitles"]
            )
            self.assertEqual(saved["rev"], 1)
            self.assertTrue((Path(temp) / "video-1/history/00000000.json").is_file())
            self.assertTrue((Path(temp) / "video-1/original.json").is_file())
            with self.assertRaises(RevisionConflict):
                store.save("video-1", expected_rev=0, subtitles=[])

    def test_reprojection_preserves_manual_tracks(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            store = DocumentStore(temp)
            created = store.create("video-1", self.projection())
            track = {"id": "manual", "name": "Speaker", "segs": [{"t0": 1, "t1": 2, "ja": "x", "zh": ""}]}
            effects = [{
                "id": "fade-all", "templateId": "fade", "enabled": True,
                "target": {"scope": "all"}, "params": {"inMs": 200, "outMs": 200},
            }]
            store.save(
                "video-1",
                expected_rev=created["rev"],
                subtitles=created["subtitles"],
                tracks=[track],
                effects=effects,
            )
            replaced = store.create("video-1", self.projection(), replace_default=True)
            self.assertEqual(replaced["tracks"], [track])
            self.assertEqual(replaced["effects"], effects)
            self.assertEqual(replaced["rev"], 2)

    def meta(self, *, hidden: bool, style: str = "origin") -> dict:
        return {"name": "默认轨", "ja": {"hidden": hidden, "style": style}, "zh": {"hidden": False, "style": "cn"}}

    def test_switching_to_a_correct_only_run_hides_the_source_lane_but_keeps_its_style(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            store = DocumentStore(temp)
            store.create("video-1", {**self.projection(), "track_meta": self.meta(hidden=False, style="mine")})
            replaced = store.create(
                "video-1",
                {
                    **self.projection(),
                    "projection": {"schema": 1, "mode": "final", "correct_only": True},
                    "track_meta": self.meta(hidden=True),
                },
                replace_default=True,
                generated_track_prefixes=("d",),
            )

        self.assertEqual(replaced["track_meta"]["ja"], {"hidden": True, "style": "mine"})

    def test_rerunning_the_same_kind_of_task_keeps_what_the_person_chose(self) -> None:
        correct_only = {"schema": 1, "mode": "final", "correct_only": True}
        with tempfile.TemporaryDirectory() as temp:
            store = DocumentStore(temp)
            store.create("video-1", {**self.projection(), "projection": correct_only, "track_meta": self.meta(hidden=False)})
            replaced = store.create(
                "video-1",
                {**self.projection(), "projection": correct_only, "track_meta": self.meta(hidden=True)},
                replace_default=True,
                generated_track_prefixes=("d",),
            )

        self.assertFalse(replaced["track_meta"]["ja"]["hidden"])


class NonokaFormatProjectionTests(unittest.TestCase):
    """What the core reads (WP-L): `correction.json`, else `transcript.json`."""

    def write(self, directory: Path, name: str, document: dict) -> Path:
        path = directory / name
        path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
        return path

    def test_correction_lines_are_copied_line_by_line(self) -> None:
        words = [{"word": "A", "start": 0.0, "end": 0.5, "confidence": 0.9, "space_before": False}]
        with tempfile.TemporaryDirectory() as temp:
            correction = self.write(Path(temp), "correction.json", {
                "schema": 1, "engine": "finesub", "mode": "final", "correct_only": True, "future": 1,
                "lines": [
                    {"start": 0.0, "end": 1.0, "source": "A", "translation": "甲", "speaker": "s1",
                     "low_confidence": True, "words": words},
                    {"start": 1.0, "end": 2.0, "source": "B"},
                ],
            })
            document = projector.project_edit_document(correction_json=correction, video_id="v", title="t")
        self.assertEqual(document["subtitles"], [
            {"t0": 0.0, "t1": 1.0, "ja": "A", "zh": "甲", "words": words, "low_conf": True, "spk": "s1"},
            {"t0": 1.0, "t1": 2.0, "ja": "B", "zh": ""},
        ])
        self.assertEqual(document["projection"], {"schema": 1, "mode": "final", "correct_only": True})

    def test_a_stable_mode_correction_is_never_correct_only(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            correction = self.write(Path(temp), "correction.json", {
                "schema": 1, "engine": "finesub", "mode": "stable", "correct_only": True, "lines": [],
            })
            document = projector.project_edit_document(correction_json=correction, video_id="v", title="t")
        self.assertEqual(document["projection"], {"schema": 1, "mode": "stable"})

    def test_a_transcript_alone_projects_its_lines(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            transcript = self.write(Path(temp), "transcript.json", {
                "schema": 1, "engine": "mai2", "language": "ja", "duration": 10.0,
                "lines": [
                    {"id": "1", "start": 1.0, "end": 1.0, "text": " はい ", "speaker": "S1",
                     "words": [{"text": "はい", "start": 1.0, "end": 1.0}]},
                    {"id": "2", "start": 1.02, "end": 2.0, "text": "うん"},
                ],
            })
            document = projector.project_edit_document(transcript_json=transcript, video_id="v", title="t")
        self.assertEqual(document["subtitles"], [
            {"t0": 1.0, "t1": 1.6, "ja": "はい", "zh": "",
             "words": [{"text": "はい", "start": 1.0, "end": 1.0}], "spk": "S1"},
            {"t0": 1.02, "t1": 2.3, "ja": "うん", "zh": ""},
        ])
        self.assertEqual(document["projection"], {"schema": 1, "mode": "stable"})

    def test_the_correction_outranks_the_transcript(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            transcript = self.write(root, "transcript.json", {
                "schema": 1, "engine": "mai2", "language": "ja", "duration": 1.0,
                "lines": [{"id": "1", "start": 0.0, "end": 1.0, "text": "raw"}],
            })
            correction = self.write(root, "correction.json", {
                "schema": 1, "engine": "finesub", "mode": "final",
                "lines": [{"start": 0.0, "end": 1.0, "source": "fixed", "translation": "改"}],
            })
            document = projector.project_edit_document(
                transcript_json=transcript, correction_json=correction, video_id="v", title="t")
        self.assertEqual(document["subtitles"][0]["ja"], "fixed")

    def test_a_malformed_correction_is_refused_with_its_problem(self) -> None:
        cases = [
            ({"schema": 2, "engine": "x", "mode": "final", "lines": []}, "schema"),
            ({"schema": 1, "engine": "x", "mode": "raw", "lines": []}, "mode"),
            ({"schema": 1, "engine": "x", "mode": "final", "lines": [{"start": 2, "end": 1, "source": ""}]}, "start"),
            ({"schema": 1, "engine": "x", "mode": "final", "lines": [{"start": 0, "end": 1}]}, "source"),
            ({"schema": 1, "engine": "x", "mode": "final",
              "lines": [{"start": 0, "end": 1, "source": "", "speaker": ""}]}, "speaker"),
            ({"schema": 1, "engine": "x", "mode": "final",
              "lines": [{"start": 0, "end": 1, "source": "", "words": [1]}]}, "words"),
        ]
        with tempfile.TemporaryDirectory() as temp:
            for document, problem in cases:
                with self.subTest(problem=problem):
                    path = self.write(Path(temp), "correction.json", document)
                    with self.assertRaisesRegex(projector.ProjectionError, problem):
                        projector.project_edit_document(correction_json=path, video_id="v", title="t")

    def test_nothing_to_project_from_is_an_error(self) -> None:
        with self.assertRaisesRegex(projector.ProjectionError, "neither"):
            projector.project_edit_document(video_id="v", title="t")


class DescribedAtProjectionTests(unittest.TestCase):
    """A task that stopped at `stable`: its document is the correction package's reading of FineSub's stable."""

    def test_the_provider_asks_the_correction_package_and_records_the_file(self) -> None:
        from nonoka_x.local_provider import LocalProvider

        with tempfile.TemporaryDirectory(prefix="nx-") as temp:
            root = Path(temp)
            provider = LocalProvider(root / "tasks", Path(__file__).resolve().parents[1] / "engines", issues=[])
            try:
                task_dir = root / "tasks" / "abc123"
                native = task_dir / "native" / "finesub-transcribe"
                native.mkdir(parents=True)
                stable = native / "节目-stable.json"
                stable.write_bytes((FIXTURES / "sample-stable.json").read_bytes())
                transcript = task_dir / "transcript.json"
                transcript.write_text(json.dumps({
                    "schema": 1, "engine": "finesub", "language": "ja", "duration": 6.0,
                    "lines": [{"id": "1", "start": 1.0, "end": 2.0, "text": "おはよう"}],
                }, ensure_ascii=False), encoding="utf-8")
                manifest = {"schema": 1, "task_id": "abc123", "engine_commit": "c", "artifacts": {
                    "stable_json": {"uri": stable.resolve().as_uri()},
                    "transcript_json": {"uri": transcript.resolve().as_uri()},
                }}
                (task_dir / "artifacts.json").write_text(json.dumps(manifest), encoding="utf-8")
                document = provider._project_manifest("loc_1", {"title": "节目"}, manifest)
                recorded = json.loads((task_dir / "artifacts.json").read_text(encoding="utf-8"))
            finally:
                provider.shutdown()
        # Three lines: the stable's, not the transcript's one.
        self.assertEqual([(row["t0"], row["t1"], row["ja"]) for row in document["subtitles"]],
                         [(1.0, 2.2, "おはよう"), (2.2, 3.3, "ございます"), (4.0, 5.3, "またね")])
        self.assertTrue(document["subtitles"][2]["low_conf"])
        self.assertIn("correction_json", recorded["artifacts"])
        self.assertEqual(len(recorded["artifacts"]["correction_json"]["sha256"]), 64)


if __name__ == "__main__":
    unittest.main()
