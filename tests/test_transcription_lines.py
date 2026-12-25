"""The cloud engines' line building gives what FineSub's own gives.

For every recorded case, the transcript FineSub's `speech/joint/` produced (`expected/<case>.json`) goes through
`lines.py` exactly as `joint.py` builds lines per backend -- MAI2 and Scribe: one DP by start, widened edges; Gemini:
a DP per turn on the ungridded words, with and without sentence-end evidence; MOSS Pro and Qwen: S5b timing from the
recorded frame probabilities (and S6b with a stand-in aligner), then the merged segments -- and the cues joined
around an interjection, and must give the recorded lines (`tests/fixtures/transcription/record_original.py`).
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from nonoka_x.transcription import lines as L  # noqa: E402
from nonoka_x.transcription.engines.scribe import START_PAD  # noqa: E402
from nonoka_x.transcription.segmentation import dp as seg  # noqa: E402

FIXTURES = ROOT / "tests" / "fixtures" / "transcription"
CASES = sorted(p.name for p in (FIXTURES / "cases").iterdir() if (p / "case.json").is_file())


def load(name: str) -> tuple[dict, dict]:
    case = json.loads((FIXTURES / "cases" / name / "case.json").read_text(encoding="utf-8"))
    expected = json.loads((FIXTURES / "expected" / f"{name}.json").read_text(encoding="utf-8"))
    return case, expected


def units_of(expected: dict) -> list[dict]:
    return [dict(u) for turn in expected["transcript"]["turns"] for u in turn["units"]]


def plain(data):
    return json.loads(json.dumps(data))


def fake_sentence_ends(words: list[dict]) -> None:
    for w in words:
        w[seg.SENTENCE_END_BONUS_KEY] = 0.9 if w["word"][-1:] in "。.?？!！" else 0.05


def fake_align(long_ones: list[dict], every: list[dict]) -> dict[int, list[dict]]:
    return {k: [dict(u, start=round(u["start"], 3), end=round(u["end"], 3)) for u in L.interpolated(s)]
            for k, s in enumerate(long_ones) if k % 2 == 0}


def cued(segments: list[dict], params) -> dict:
    joined, merges = L.overlap_cues(segments, params=params)
    return {"segments": segments, "merges": merges, "cues": [line for line in joined if L.CUE_PIECES in line]}


def build(case: dict, units: list[dict]) -> dict:
    duration, language = case["duration"], case["language"]
    out = {}
    for scale in case["scales"]:
        params = seg.split_params_for_length_scale(scale)
        if case["backend"] in ("mai2", "scribe"):
            pad = (L.MAI2_EDGE_PAD, L.MAI2_EDGE_PAD) if case["backend"] == "mai2" else (START_PAD, 0.0)
            segments, _ = L.word_lines(units, duration=duration, params=params, language=language)
            out[f"scale-{scale}"] = cued(L.widened(segments, pad=pad[0], end_pad=pad[1], duration=duration), params)
        elif case["backend"] == "gemini-transcribe":
            for label, ends in (("plain", None), ("sbd", fake_sentence_ends)):
                segments, _ = L.word_lines(units, duration=duration, params=params, language=language,
                                           per_turn=True, grid=True, sentence_ends=ends)
                out[f"scale-{scale}-{label}"] = cued(segments, params)
        else:
            np = pytest.importorskip("numpy")
            if language == "ja":
                pytest.importorskip("nagisa")  # Japanese lines split by word group
            from nonoka_x.transcription.enhance import moss_timing

            probs = np.concatenate([np.full(int(n), v, np.float32) for v, n in case["probabilities"]])
            for label, align in (("s5b", None), ("s6b", fake_align)):
                timed, counts = moss_timing.timed(units, probs, duration=duration, params=params, align=align)
                segments, _ = L.segment_lines(timed, duration=duration, params=params, language=language,
                                              clauses=L.clause_bonus(language))
                out[f"scale-{scale}-{label}"] = {"counts": counts, **cued(segments, params)}
    return out


@pytest.mark.parametrize("name", CASES)
def test_lines_match_the_baseline(name: str) -> None:
    case, expected = load(name)
    got = plain(build(case, units_of(expected)))
    assert sorted(got) == sorted(expected["lines"])
    for variant, want in expected["lines"].items():
        assert got[variant] == want, f"{name} {variant}: lines differ from the baseline"


def test_every_line_has_a_speaker_and_the_language() -> None:
    case, expected = load("gemini-windows")
    lines = build(case, units_of(expected))["scale-1.0-plain"]["segments"]
    assert lines and all(line[L.LINE_SPEAKER] and line["lang"] == "ja" for line in lines)
    starts = [line["start"] for line in lines]
    assert starts == sorted(starts)


def test_chinese_moss_lines_break_after_clause_marks() -> None:
    """FineSub 0.7.2: MOSS lines in Chinese take the clause evidence the word backends take."""
    text = "大家好，欢迎来到今天的节目，我们先聊游戏，然后聊音乐，最后回答问题。"
    timed = L.interpolated_timed([{"start": 0.0, "end": 9.0, "text": text, "speaker": "S01"}], duration=10.0)
    params = seg.DEFAULT_SPLIT_PARAMS
    plain = L.segment_lines(timed, duration=10.0, params=params, language="zh")[0]
    broken = L.segment_lines(timed, duration=10.0, params=params, language="zh", clauses=L.clause_bonus("zh"))[0]
    assert len(broken) > len(plain) and all(line["text"][-1] in "，。" for line in broken)
    assert L.clause_bonus("ja") is None and L.clause_bonus("zh-CN") == L.CLAUSE_BONUS


def test_a_timeless_mark_past_the_cut_joins_the_word_before_it() -> None:
    units = [{"start": 9.5, "end": 10.0, "text": "了", "speaker": "a"},
             {"start": 10.0, "end": 10.0, "text": "。", "speaker": "a"},
             {"start": 10.0, "end": 10.5, "text": "后", "speaker": "a"}]
    assert [w["word"] for w in L.dp_words(units, duration=10.0, keep_order=True)] == ["了。"]


def test_the_sentence_boundary_model_matches_its_baseline() -> None:
    """`enhance/sbd.py` against the baseline recorded on FineSub's original (`record_sbd.py`). Needs the model and
    an interpreter of the Python environment layer: set `NONOKA_SBD_PYTHON` (e.g. the PBS environment) and
    `NONOKA_SBD_HF_HOME` (the Hugging Face cache holding the model) to run it; skipped otherwise."""

    import os

    baseline = json.loads((FIXTURES / "expected" / "sbd.json").read_text(encoding="utf-8"))
    assert [len(c["bonus"]) for c in baseline["cases"]] == [len(c["words"]) for c in baseline["cases"]]
    python, hf_home = os.environ.get("NONOKA_SBD_PYTHON"), os.environ.get("NONOKA_SBD_HF_HOME")
    if not python or not hf_home:
        pytest.skip("NONOKA_SBD_PYTHON and NONOKA_SBD_HF_HOME not set")
    env = {**os.environ, "HF_HOME": hf_home, "HF_HUB_OFFLINE": "1", "PYTHONPATH": str(ROOT / "src"),
           "PYTHONIOENCODING": "utf-8"}
    done = subprocess.run([python, "-B", "-s", str(FIXTURES / "record_sbd.py"), "moved", "compare"],
                          env=env, cwd=ROOT, capture_output=True, text=True, encoding="utf-8")
    assert done.returncode == 0, done.stdout + done.stderr


def test_lines_import_in_a_launcher_only_environment() -> None:
    """`import nonoka_x.transcription.lines` needs nothing beyond the standard library (plan WP1)."""

    code = (
        f"import sys; sys.path.insert(0, {str(ROOT / 'src')!r}); "
        "import builtins; real = builtins.__import__\n"
        "def guard(name, *a, **k):\n"
        "    if name.split('.')[0] in {'finesub', 'finesub_bootstrap', 'numpy', 'torch', 'httpx', 'onnx'}:\n"
        "        raise ImportError('not in the launcher: ' + name)\n"
        "    return real(name, *a, **k)\n"
        "builtins.__import__ = guard\n"
        "import nonoka_x.transcription.lines, nonoka_x.transcription.stitch, nonoka_x.transcription.units\n"
    )
    subprocess.run([sys.executable, "-I", "-c", code], check=True, cwd=ROOT)
