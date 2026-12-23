"""MOSS Pro as a transcription engine.

Offline: the recorded answers (`tests/fixtures/transcription/cases/moss-*`, recorded through FineSub's unmodified
`speech/joint/` without a voiceprint model) replayed through the engine as the launcher runs it (`launcher_only`):

- gaps are not re-requested: the engine's transcript is the baseline's less exactly the segments the gap re-request
  recovered, its log the baseline's less the gap entries;
- unit times inside a segment are interpolated by weighted character count, which is what the S5b timing falls back
  to when Silero hears nothing (shown against `enhance.moss_timing` where numpy is there).

The output cap, the wrong script and the key pool's daily account each have their own tests; what runs in the Python
layer is held to the baselines by `test_transcription_engines_replay.py`.
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
import shutil
import sys
from pathlib import Path

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "tests"))

from nonoka_x.transcription import ReadinessContext, TranscriptionEngine, audio, keys, read_transcript  # noqa: E402
from nonoka_x.transcription import lines as L  # noqa: E402
from nonoka_x.transcription import joint, wrongscript  # noqa: E402
from nonoka_x.transcription.engines import cloud, moss_pro  # noqa: E402
from nonoka_x.transcription.reporting import reporting_to  # noqa: E402
from nonoka_x.transcription.segmentation import dp as seg  # noqa: E402
from tests.joint_support import launcher_only  # noqa: E402
from test_engine_mai2 import FIXTURES, SOURCE, Recorder, Runtime, Store, job_for, load, run_in_launcher  # noqa: E402

POOL = [("", "m1"), ("", "m2"), ("", "m3"), ("", "m4")]


@pytest.fixture
def store(tmp_path: Path, monkeypatch):
    launcher_only(monkeypatch)
    yield Store(tmp_path, {keys.MOSS_PRO: list(POOL)})
    keys.use_store(None)
    audio.use_runtime(None)


def refuse_calls(monkeypatch) -> list:
    asked = []

    def refuse(*a, **k):
        asked.append(a)
        raise AssertionError("an offline test must not call MOSS Pro")

    monkeypatch.setattr(moss_pro.Caller, "__call__", refuse)
    return asked


def run_engine(tmp_path: Path, store, monkeypatch, name: str, *, options=None, cache=None):
    case, expected = load(name)
    monkeypatch.setattr(audio, "probe_media_duration", lambda path, **k: case["duration"])
    asked = refuse_calls(monkeypatch)
    job = job_for(tmp_path, name, options=options, cached=cache is None)
    if cache is not None:
        shutil.copytree(cache, job.cache_dir)
    report = Recorder()
    result = moss_pro.MossProEngine(store, Runtime()).transcribe(job, report)
    assert not asked
    return read_transcript(result.transcript_json), expected, report


def baseline_units(expected: dict) -> list[dict]:
    return [u for turn in expected["transcript"]["turns"] for u in turn["units"]]


def without_gap_reasks(expected: dict) -> tuple[list[dict], list[dict], list[dict]]:
    """(units, log, the dropped units) of the baseline without what its gap re-requests recovered."""
    log = expected["transcript"]["log"]
    units = baseline_units(expected)
    spans = [entry["gap"] for entry in log if "gap" in entry and not entry.get("skipped")]
    dropped = [u for u in units if any(lo <= u["start"] and u["end"] <= hi for lo, hi in spans)]
    return units, [e for e in log if "gap" not in e and "keys" not in e], dropped


# --- spec and readiness -------------------------------------------------------------------------------------


def test_the_spec_says_what_the_engine_needs() -> None:
    spec = moss_pro.SPEC
    assert isinstance(moss_pro.MossProEngine(), TranscriptionEngine)
    assert (spec.id, spec.kind, spec.keys) == ("moss-pro", "cloud-api", ("MOSS_PRO",))
    assert spec.environment.components == ("media",) and not spec.environment.models
    assert spec.features.speakers and not spec.features.word_timestamps


def test_readiness_wants_a_moss_pro_key(tmp_path: Path) -> None:
    issues = moss_pro.MossProEngine(Store(tmp_path, {}), Runtime()).readiness(ReadinessContext()).issues
    assert [i.code for i in issues] == ["missing_key"]
    assert moss_pro.MossProEngine(Store(tmp_path, {keys.MOSS_PRO: POOL}), Runtime()).readiness(
        ReadinessContext()).ready


def test_the_paid_option_is_a_boolean_defaulting_on(store) -> None:
    assert moss_pro.Caller(paid=None).paid is True and moss_pro.Caller(paid=False).paid is False
    assert joint.read_options({}, "moss-pro").paid is None
    with pytest.raises(cloud.CloudEngineError, match="paid"):
        joint.read_options({"paid": "no"}, "moss-pro")


# --- runs against the baselines -----------------------------------------------------------------------------


def test_parts_and_a_continuation_without_gap_reasks(tmp_path: Path, store, monkeypatch) -> None:
    """A 66-min source in two pieces, the second from where the first hit the output cap; the baseline re-requested
    a gap Silero heard speech in, and the launcher, which hears nothing, does not."""
    name = "moss-parts-continue-gap"
    _, expected = load(name)
    want, want_log, dropped = without_gap_reasks(expected)
    (gap,) = [e for e in expected["transcript"]["log"] if "gap" in e and not e.get("skipped")]
    assert len(dropped) == gap["recovered"] > 0

    document, _, report = run_engine(tmp_path, store, monkeypatch, name)
    assert (document.engine, document.model, document.language) == ("moss-pro", "moss-transcribe-diarize-pro", "zh")
    log = document.metadata["log"]
    assert [e for e in log if "gap" not in e and "keys" not in e] == want_log and "capped" in want_log[0]
    assert all(e.get("skipped") for e in log if "gap" in e)
    assert document.metadata["timing"] == "interpolated" and "repair" not in document.metadata
    units = [u for u in want if u not in dropped]
    timed = L.interpolated_timed(units, duration=4000.0)
    lines = L.segment_lines(timed, duration=4000.0, params=seg.DEFAULT_SPLIT_PARAMS, language="zh",
                            clauses=L.CLAUSE_BONUS)[0]
    plain = L.segment_lines(timed, duration=4000.0, params=seg.DEFAULT_SPLIT_PARAMS, language="zh")[0]
    assert len(lines) > len(plain)  # Chinese breaks after clause marks (FineSub 0.7.2)
    assert [line.to_dict() for line in document.lines] == [
        {"id": str(i + 1), "start": s["start"], "end": s["end"], "text": s["text"], "speaker": s["line_speaker"],
         "words": [{"text": w["word"], "start": w["start"], "end": w["end"]} for w in s["words"]]}
        for i, s in enumerate(L.overlap_cues(lines, params=seg.DEFAULT_SPLIT_PARAMS)[0])]
    assert {line.speaker.split(":")[0] for line in document.lines} >= {"w0", "w1"}
    assert report.warnings == []  # every piece cached; without a voiceprint model nothing is said twice
    assert any("没有用上的增强" in message for message, _ in report.logs)


def test_a_wrong_script_is_asked_again_in_halves(tmp_path: Path, store, monkeypatch) -> None:
    name = "moss-wrong-script"
    document, expected, report = run_engine(tmp_path, store, monkeypatch, name, options={"split_length_scale": 1.3})
    assert document.metadata["log"][:2] == expected["transcript"]["log"][:2] == [
        {"wrong_script": [0.0, 600.0]}, {"halves": [0.0, 312.3, 600.0]}]
    want = baseline_units(expected)
    assert sorted("".join("".join(line.text.split()) for line in document.lines)) == sorted(
        "".join("".join(u["text"].split()) for u in want))
    assert {line.speaker for line in document.lines} == {u["speaker"] for u in want}
    assert report.warnings == []


# --- line timing without Silero -----------------------------------------------------------------------------


@pytest.mark.parametrize("name", ["moss-parts-continue-gap", "moss-wrong-script"])
def test_interpolated_times_are_what_s5b_falls_back_to(name: str) -> None:
    """With Silero hearing nothing, FineSub's S5b timing interpolates every segment: `interpolated_timed` is that,
    on the baseline's segments (numpy, which `enhance.moss_timing` needs, is only here to show it)."""
    np = pytest.importorskip("numpy")
    from nonoka_x.transcription.enhance import moss_timing

    case, expected = load(name)
    units = baseline_units(expected)
    silent = np.zeros(int(case["duration"] / moss_timing.FRAME) + 1, np.float32)
    timed, _ = moss_timing.timed(units, silent, duration=case["duration"], params=seg.DEFAULT_SPLIT_PARAMS)
    assert L.interpolated_timed(units, duration=case["duration"]) == timed


def test_interpolation_shares_a_segment_by_weighted_characters() -> None:
    (segment,) = L.interpolated_timed([{"start": 1.0, "end": 4.0, "text": "你好 world", "speaker": "S01"},
                                       {"start": 9.0, "end": 9.5, "text": "  ", "speaker": "S02"}], duration=10.0)
    units = segment["units"]
    assert [u["text"] for u in units] == ["你", "好", "world"]
    assert units[0]["start"] == 1.0 and units[-1]["end"] == pytest.approx(4.0)
    assert all(a["end"] == pytest.approx(b["start"]) for a, b in zip(units, units[1:]))


# --- the continuation and the account -----------------------------------------------------------------------


def _answer(segments, tokens):
    return {"segments": [{"start": a, "end": b, "speaker": spk, "text": text} for a, b, spk, text in segments],
            "usage": {"completion_tokens": tokens}}


def test_an_answer_at_the_output_cap_goes_on_from_its_last_segment(tmp_path: Path, store, monkeypatch) -> None:
    asked = []

    def once(self, clip, key):
        lo, hi = map(float, clip.parent.name.split("_"))
        asked.append((lo, hi))
        if lo == 0.0:
            return _answer([(1.0, 5.0, "S01", "前半です"), (6.0, 200.0, "S02", "長い発言")], moss_pro.CAP_TOKENS)
        return _answer([(1.0, 3.0, "S01", "続きです"), (10.0, 20.0, "S02", "後半")], 300)

    def clip(src, start, end, out, **k):
        path = Path(out).parent / f"{start}_{end}" / "p.mp3"
        path.parent.mkdir(parents=True)
        path.write_bytes(b"mp3")
        return path

    monkeypatch.setattr(moss_pro.Caller, "_once", once)
    monkeypatch.setattr(moss_pro, "extract_upload_mp3", clip)
    keys.use_store(store)
    with reporting_to(Recorder()):
        got = moss_pro.transcribe(SOURCE, cache_root=tmp_path, language="ja", duration=600.0,
                                  speech=moss_pro.NoSpeech(SOURCE), voiceprints=moss_pro.NoVoiceprints())
    assert asked == [(0.0, 600.0), (200.0, 600.0)]
    assert [(u.start, u.text, u.speaker) for u in got.units()] == [
        (1.0, "前半です", "w0:S01"), (6.0, "長い発言", "w0:S02"), (201.0, "続きです", "w1:S01"),
        (210.0, "後半", "w1:S02")]
    assert got.log[0] == {"capped": [0.0, 600.0], "at": 200.0}
    assert sorted(p.name for p in (tmp_path / "moss-pro").glob("*.raw.json")) == [
        "s-0.0-600.0.raw.json", "s-200.0-600.0.raw.json"]


def _clock(hour: int = 2):
    return lambda: datetime(2026, 11, 12, hour, 0, tzinfo=timezone.utc)


def test_the_account_moves_to_the_next_key_and_the_paid_key_goes_on(store, monkeypatch) -> None:
    used: list[str] = []
    refuse = {"m1"}

    def handler(request: httpx.Request) -> httpx.Response:
        key = request.headers["Authorization"].removeprefix("Bearer ")
        used.append(key)
        if key in refuse:
            return httpx.Response(402, json={"error": "quota"})
        return httpx.Response(200, json=_answer([(0.0, 1.0, "S01", "はい")], 10))

    monkeypatch.setattr(moss_pro, "_client", lambda: httpx.Client(transport=httpx.MockTransport(handler)))
    keys.use_store(store)
    caller = moss_pro.Caller(paid=True)
    assert [e.key for e in caller.entries()] == ["m1", "m2", "m3"]  # the pool's first three
    assert caller.ledger.path == store.state_file("cloud-asr-quota")
    caller.ledger._clock = _clock()
    clip = store.root / "clip.mp3"
    clip.write_bytes(b"mp3")
    hour = 3600.0

    caller(clip, seconds=hour)  # m1 refuses (402): spent for the day, m2 takes the hour
    assert used == ["m1", "m2"] and caller.refused == ["m1"]
    used.clear()
    caller(clip, seconds=0.5 * hour)  # m2 has 1.2 h a day (counted x1.06): no room, m3
    assert used == ["m3"]
    used.clear()
    caller(clip, seconds=2 * hour)  # m3 is the paid last key: past its free hours it goes on
    assert used == ["m3"]
    rows = json.loads(store.state_file("cloud-asr-quota").read_text(encoding="utf-8"))["keys"]
    by_key = {k.rsplit("/", 1)[1]: v for k, v in rows.items()}
    m1, m2, m3 = (keys.ApiKey("", k, named=False).key_id for k in ("m1", "m2", "m3"))
    assert by_key[m1]["exhausted"] and by_key[m1]["calls"] == 0  # refunded, marked spent
    assert by_key[m2]["seconds"] == hour and by_key[m3]["seconds"] == 2.5 * hour

    free_only = moss_pro.Caller(paid=False)
    free_only.ledger._clock = _clock()
    used.clear()
    with pytest.raises(keys.QuotaExhausted, match="every key"):
        free_only(clip, seconds=hour)  # m2 full, m3 over its free hours: nothing is asked
    assert used == []

    refuse.add("m3")
    used.clear()
    with pytest.raises(keys.QuotaExhausted, match="paid last key"):
        caller(clip, seconds=0.5 * hour)  # no room on m2; the paid key refused: its balance is empty; not marked spent
    rows = json.loads(store.state_file("cloud-asr-quota").read_text(encoding="utf-8"))["keys"]
    assert not {k.rsplit("/", 1)[1]: v for k, v in rows.items()}[m3]["exhausted"]


def test_a_new_day_refreshes_the_account(store, monkeypatch) -> None:
    def handler(request):
        return httpx.Response(200, json=_answer([(0.0, 1.0, "S01", "はい")], 10))

    monkeypatch.setattr(moss_pro, "_client", lambda: httpx.Client(transport=httpx.MockTransport(handler)))
    keys.use_store(store)
    caller = moss_pro.Caller(paid=False)
    clip = store.root / "clip.mp3"
    clip.write_bytes(b"mp3")
    caller.ledger._clock = _clock(2)  # 10:00 Beijing
    for _ in range(3):
        caller(clip, seconds=3600.0)
    with pytest.raises(keys.QuotaExhausted):
        caller(clip, seconds=3600.0)
    caller.ledger._clock = _clock(17)  # 01:00 Beijing the next day
    caller(clip, seconds=3600.0)


def test_a_cancelled_task_makes_no_call(tmp_path: Path, store, monkeypatch) -> None:
    monkeypatch.setattr(audio, "probe_media_duration", lambda path, **k: 600.0)
    asked = refuse_calls(monkeypatch)
    with pytest.raises(cloud.EngineCancelled):
        moss_pro.MossProEngine(store, Runtime()).transcribe(job_for(tmp_path, "moss-wrong-script", cached=False),
                                                            Recorder(cancelled=True))
    assert not asked


def test_the_engine_runs_where_only_the_launcher_is_installed(tmp_path: Path) -> None:
    run_in_launcher(tmp_path, module="moss_pro", engine="MossProEngine", case="moss-parts-continue-gap",
                    pools={"MOSS_PRO": "m1"})
