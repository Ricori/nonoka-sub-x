"""Side tracks, the filler tier and "go on with this stretch": from the request to what FineSub is handed.

The provider refuses what the engine would refuse only after the transcription and keeps a copy of the files; the
correction package's adapter makes FineSub's own side-track file of them and passes the settings under FineSub's
names, leaving out what the request does not say."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from finesub_correct import engine
from finesub_correct.flawed import can_accept_flawed
from finesub_correct.side_tracks import write_side_tracks
from nonoka_x import engine_host, local_provider, worker
from nonoka_x.local_provider import ProviderError, validate_request
from nonoka_x.transcription.wrongscript import WrongScriptError

SRT = "1\n00:00:01,000 --> 00:00:02,500\n変身！\n\n2\n00:00:03,000 --> 00:00:04,000\n行くぞ\n"


def chat_line(ms: int, text: str, *, paid: str = "") -> str:
    renderer = {"message": {"runs": [{"text": text}]}, "authorName": {"simpleText": "@viewer"}}
    name = "liveChatTextMessageRenderer"
    if paid:
        name, renderer = "liveChatPaidMessageRenderer", {**renderer, "purchaseAmountText": {"simpleText": paid}}
    return json.dumps({"replayChatItemAction": {"videoOffsetTimeMsec": str(ms),
                                                "actions": [{"addChatItemAction": {"item": {name: renderer}}}]}})


@pytest.fixture
def files(tmp_path: Path) -> dict[str, Path]:
    video = tmp_path / "a.mp4"
    video.write_bytes(b"x")
    anime = tmp_path / "第1話.srt"
    anime.write_text(SRT, encoding="utf-8")
    chat = tmp_path / "stream.live_chat.json"
    chat.write_text("\n".join([chat_line(0, "待機"), chat_line(620_000, "かわいい"), chat_line(621_000, "かわいい"),
                               chat_line(625_000, "wwwww"), chat_line(630_000, "お祝い", paid="¥500")]), encoding="utf-8")
    return {"video": video, "anime": anime, "chat": chat}


def request_for(files, *, tracks=None, **changes):
    correction = {"difficulty": "quality", **changes.pop("correction", {})}
    if tracks is not None:
        correction["side_tracks"] = tracks
    return {"schema": 1, "provider": "local", "source": {"kind": "local_file", "path": str(files["video"])},
            "target": "final-srt", "language": "ja", "knowledge": "none", "diarization": {"level": "judge-text"},
            "correction": correction, **changes}


def media(files, **changes):
    return {"kind": "media", "path": str(files["anime"]), "label": "一起看的动画第 1 集", "language": "ja",
            "audio": "present", "reliability": "官方字幕", "offset": 125, **changes}


def chat(files, **changes):
    return {"kind": "chat", "path": str(files["chat"]), "label": "观众弹幕", "language": "ja", "offset": -600, **changes}


# --- the request --------------------------------------------------------------------------------------------


def test_a_request_with_side_tracks_is_normalized(files) -> None:
    got = validate_request(request_for(files, tracks=[media(files), chat(files, reliability="ignored")]))
    assert got["correction"]["side_tracks"] == [
        {"kind": "media", "path": str(files["anime"].resolve()), "offset": 125.0, "language": "ja",
         "label": "一起看的动画第 1 集", "reliability": "官方字幕", "audio": "present"},
        {"kind": "chat", "path": str(files["chat"].resolve()), "offset": -600.0, "language": "ja", "label": "观众弹幕"}]
    assert "side_tracks" not in validate_request(request_for(files, tracks=[]))["correction"]


@pytest.mark.parametrize("change, said", [
    ({"correction": {"difficulty": "efficiency"}}, "quality"),
    ({"target": "raw-srt"}, "quality"),
    ({"language": "zh"}, "quality"),
    ({"diarization": {"level": "acoustics"}}, "AI 复核"),
    ({"track": {"audio": "loud"}}, "audio"),
    ({"track": {"reliability": " "}}, "reliability"),
    ({"track": {"offset": "12"}}, "offset"),
    ({"track": {"language": ""}}, "language"),
    ({"track": {"kind": "lyrics"}}, "kind"),
    ({"track": {"path": str(Path(__file__).with_name("no-such-file.srt"))}}, "does not exist"),
])
def test_what_the_engine_could_not_use_is_refused_before_anything_runs(files, change, said) -> None:
    change = dict(change)
    track = media(files, **change.pop("track", {}))
    with pytest.raises(ProviderError, match=said):
        validate_request(request_for(files, tracks=[track], **change))


def test_a_work_not_heard_in_the_recording_needs_no_judge(files) -> None:
    got = validate_request(request_for(files, tracks=[media(files, audio="absent")], diarization={"level": "off"}))
    assert got["correction"]["side_tracks"][0]["audio"] == "absent"


@pytest.mark.parametrize("field, good, bad", [
    ("filler_tier", "lean", "精简"), ("chat_condense", "llm", "fast"), ("accept_flawed", True, "yes")])
def test_the_correction_choices_are_checked(files, field, good, bad) -> None:
    assert validate_request(request_for(files, correction={field: good}))["correction"][field] == good
    assert field not in validate_request(request_for(files, correction={field: None}))["correction"]
    with pytest.raises(ProviderError, match=field):
        validate_request(request_for(files, correction={field: bad}))


def test_the_task_keeps_its_own_copy_of_the_files(files, tmp_path: Path) -> None:
    request = validate_request(request_for(files, tracks=[media(files), chat(files)]))
    task = tmp_path / "task"
    local_provider._keep_side_tracks(request, task)
    kept = [Path(track["path"]) for track in request["correction"]["side_tracks"]]
    assert [path.relative_to(task).as_posix() for path in kept] == ["side-tracks/1.srt", "side-tracks/2.live_chat.json"]
    assert kept[0].read_text(encoding="utf-8") == SRT


# --- the package ----------------------------------------------------------------------------------------------


def test_the_files_become_the_engines_side_track_file(files, tmp_path: Path) -> None:
    from finesub.llm.side_tracks.tracks import load

    said: list[str] = []
    made = write_side_tracks([media(files), chat(files)], tmp_path / "native", log=said.append)
    work, comments = load(made).tracks
    assert (work.kind, work.audio, work.reliability, work.label) == ("media", "present", "官方字幕", "一起看的动画第 1 集")
    assert [(item.start, item.text) for item in work.items] == [(126.0, "変身！"), (128.0, "行くぞ")]
    # the comment before the stream and the flooding are gone, two alike are one, the clip starts at 10 min
    assert [(item.start, item.text, item.count, item.paid) for item in comments.items] == [
        (20.0, "かわいい", 2, ""), (30.0, "お祝い", 1, "¥500")]
    assert "2 条" in said[0] and "刷屏" in said[1]
    # a resumed task goes on with the file it made, whatever became of the originals
    files["anime"].unlink()
    assert write_side_tracks([media(files)], tmp_path / "native", log=said.append) == made and len(said) == 2


def test_the_settings_reach_the_engine_under_its_own_names(files, tmp_path: Path) -> None:
    job = {"source": str(files["video"]), "target": "final-srt", "task_dir": str(tmp_path / "task"), "title": "t",
           "transcription": {}, "options": {"filler_tier": "lean", "chat_condense": "literal", "accept_flawed": True,
                                            "side_tracks": [media(files)]}}
    keywords = engine._post_stable_keywords(job, job["options"], tmp_path / "t.srt", log=lambda _line: None)
    assert (keywords["filler_tier"], keywords["chat_condense"], keywords["accept_flawed"]) == ("精简", "literal", True)
    assert keywords["side_track"].is_file() and keywords["ass"] is False
    plain = engine._post_stable_keywords({**job, "options": {}}, {}, tmp_path / "t.srt", log=lambda _line: None)
    assert not {"filler_tier", "chat_condense", "accept_flawed", "side_track"} & set(plain)
    # the raw subtitles read no side track, so none is made
    raw = engine._post_stable_keywords({**job, "target": "raw-srt"}, job["options"], tmp_path / "t.srt", log=lambda _: None)
    assert "side_track" not in raw


# --- going on with the stretch no retry put right -----------------------------------------------------------------


def test_only_a_failure_the_flag_helps_with_is_marked() -> None:
    from finesub.llm.content_filter import ContentFilterExhaustedError
    from finesub.llm.research import ResearchReplyError

    def out_of_tries(problem):
        raise problem

    def raised(call):
        try:
            call()
        except Exception as error:  # noqa: BLE001
            return error
        raise AssertionError("nothing was raised")

    def wrapped():
        try:
            out_of_tries(RuntimeError("Window 0007 failed validation"))
        except RuntimeError as error:
            raise RuntimeError("the task stops") from error

    assert can_accept_flawed(raised(wrapped))
    assert can_accept_flawed(ResearchReplyError("no reply parsed"))
    assert can_accept_flawed(ContentFilterExhaustedError("correction", 3))
    assert not can_accept_flawed(RuntimeError("HTTP 429: quota"))

    assert worker.can_accept_flawed(WrongScriptError("05:00–10:00")) == {"can_accept_flawed": True}
    assert worker.can_accept_flawed(RuntimeError("x")) == {}
    assert worker.can_accept_flawed(engine_host.PackageError({"message": "m", "can_accept_flawed": True})) == {
        "can_accept_flawed": True}
    assert worker.can_accept_flawed(engine_host.PackageError({"message": "m", "can_accept_flawed": False})) == {}
