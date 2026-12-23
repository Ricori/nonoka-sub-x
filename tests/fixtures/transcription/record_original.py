"""Records the cloud engines' behaviour baselines from FineSub's own, unmodified `speech/joint/`.

`src/nonoka_x/transcription/` is Nonoka's port of that package, so what the original does with an answer is what the
port must do. Run after a FineSub sync, on a checkout of the new version (never on the port), from the repository root:

    PYTHONPATH=<finesub checkout>/src python tests/fixtures/transcription/record_original.py

1. **Provider answers.** A synthetic conversation (seeded, `random.Random(SEED)`) is "heard" by fake providers in
   the providers' own answer formats: MAI2 over OpenRouter and Azure, Gemini Transcribe, MOSS Pro, Qwen, Scribe.
   Each window gets its own speaker numbering and timing jitter, so the seams have real work to do; some windows are
   made to stop early, glitch in time, repeat themselves, hit MOSS Pro's output cap, miss a stretch or answer in the
   wrong script. The unmodified `transcribe()` of each backend asks for them through its own `CallCache` (ffmpeg's
   clip cut is replaced by a file naming the clip's span), so the cache layout under `cases/<case>/cache/` is the
   backends' own (but for the name of the field that says which key answered).
2. **Replay.** Every case is then run again with `offline=True` from those caches -- what the tests do with the port --
   and the transcript (turns, units, log), the reporter's warnings and the lines (production's DP through `lines.py`,
   per backend as `stage.py` builds them) are written to `expected/<case>.json`. The sentence DP is also recorded on
   its own (`expected/segmentation.json`).

Speech spans (the Silero gate, and the pauses the windows are cut at) and frame probabilities come with each case
(`case.json`), as Silero would have produced them; nothing sings, and the voiceprint model is absent (`embed()` is
None), so every re-ask's unmatched label takes the no-model path. `expected/sbd.json` and `scribe/` are recorded
elsewhere and left alone.

Recorded from FineSub 0.9.0 (c9aa3b2).
"""

from __future__ import annotations

import json
import random
import shutil
import sys
import tempfile
from pathlib import Path

import numpy as np

from finesub.reporting import reporting_to
from finesub.api_keys import ApiKeyEntry
from finesub.speech.joint import MOSS_PRO, gemini_transcribe, lines as L, mai2, moss_timing, mosspro, quota, qwen, scribe
from finesub.speech.postprocessing import segmentation as seg

HERE = Path(__file__).resolve().parent
CASES = HERE / "cases"
EXPECTED = HERE / "expected"
SOURCE = HERE / "source.bin"
SEED = 20261111

JA = ["今日はいい天気ですね。", "そうですね、散歩に行きましょうか。", "えっと、それはちょっと待ってください。",
      "昨日の配信、見ましたか？", "見ました！すごく面白かったです。", "あの、ゲームの話なんですけど。",
      "なるほど、そういうことか。", "じゃあ、次の質問に行きます。", "ありがとうございます、本当に嬉しいです。",
      "うん、うん。", "それで、最後どうなったんですか？", "いや、全然わからなかったです。"]
EN = ["Good morning, everyone.", "Thanks for having me today.", "So what happened next?",
      "I honestly have no idea, it was a mess.", "Let's move on to the next question.", "Right, right.",
      "That's a great point, actually.", "Wait, can you say that again?", "Okay, I think we're done here.",
      "No way, that's incredible!", "Well, it depends on the budget.", "Sure."]
ZH = ["大家好，欢迎来到今天的节目。", "这个问题我们之前讨论过。", "对，对，我同意你的看法。",
      "那么接下来我们聊聊游戏。", "其实我也不太清楚。", "好的，谢谢大家的收看！",
      "你说的那个版本是哪一年的？", "嗯，我想想。", "这个真的很有意思。", "我们下次再见。"]
TEXTS = {"ja": JA, "en": EN, "zh": ZH}


# --- the conversation ---------------------------------------------------------------------------------------


def tokens_of(text: str, lang: str) -> list[str]:
    if lang == "en":
        return text.split()
    out: list[str] = []
    for ch in text:
        if ch in "。、，！？,.!?" and out:
            out[-1] += ch
        else:
            out.append(ch)
    return out


def conversation(rng: random.Random, duration: float, lang: str, speakers: int, *, silent=(), overlap_share=0.0,
                 sparse=0.0):
    """Utterances {speaker, start, end, text, words:[{start,end,text}]} until `duration`, none starting in a
    `silent` span. `overlap_share` of them start before the previous one ended (another speaker); after `sparse`
    of them nobody talks for 15-60 s (keeps the long cases' fixtures small)."""
    out, t = [], rng.uniform(0.3, 2.0)
    while t < duration - 3:
        if any(a <= t < b for a, b in silent):
            t = next(b for a, b in silent if a <= t < b) + rng.uniform(0.2, 1.0)
            continue
        speaker = rng.randrange(speakers)
        start = t
        if out and rng.random() < overlap_share:
            speaker = (out[-1]["speaker"] + 1 + rng.randrange(speakers - 1)) % speakers
            start = max(out[-1]["start"] + 0.3, out[-1]["end"] - rng.uniform(0.3, 1.5))
        text = rng.choice(TEXTS[lang])
        words, at = [], start
        per = 0.32 if lang == "en" else 0.14
        for tok in tokens_of(text, lang):
            d = per * (0.7 + 0.6 * rng.random()) * (1 + 0.15 * len(tok) if lang == "en" else 1)
            words.append({"start": round(at, 3), "end": round(at + d, 3), "text": tok})
            at += d + (rng.uniform(0.0, 0.08) if rng.random() < 0.8 else rng.uniform(0.2, 0.6))
        end = words[-1]["end"]
        if end >= duration:
            break
        out.append({"speaker": speaker, "start": start, "end": end, "text": text, "words": words})
        gap = rng.uniform(0.15, 1.2) if rng.random() < 0.85 else rng.uniform(1.5, 6.0)
        if sparse and rng.random() < sparse:
            gap = rng.uniform(15.0, 60.0)
        t = max(t, end) + gap
    return out


def speech_spans(utts) -> list[list[float]]:
    spans = sorted([u["start"], u["end"]] for u in utts)
    merged: list[list[float]] = []
    for a, b in spans:
        if merged and a - merged[-1][1] < 0.25:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return [[round(a, 3), round(b, 3)] for a, b in merged]


def probabilities_rle(spans, duration: float) -> list[list[float]]:
    """Silero-like probabilities per 32 ms frame, run-length coded [[value, frames], ...]."""
    frames = int(duration * 16000) // moss_timing.HOP
    p = np.full(frames, 0.03, np.float32)
    for a, b in spans:
        i, j = int(a / moss_timing.FRAME), int(b / moss_timing.FRAME)
        p[i:j] = 0.92
        if i > 0:
            p[i - 1] = 0.4
        if j < frames:
            p[j] = 0.38
    out: list[list[float]] = []
    for v in p.tolist():
        if out and out[-1][0] == v:
            out[-1][1] += 1
        else:
            out.append([v, 1])
    return out


def probabilities(rle) -> np.ndarray:
    return np.concatenate([np.full(int(n), v, np.float32) for v, n in rle]) if rle else np.zeros(0, np.float32)


# --- the fake providers -------------------------------------------------------------------------------------


def clip_span(path: Path) -> tuple[float, float]:
    return tuple(json.loads(Path(path).read_text(encoding="utf-8")))


def fake_extract(src, start, end, out):
    out = Path(out)
    out.write_text(json.dumps([round(float(start), 3), round(float(end), 3)]), encoding="utf-8")
    return out


def window_view(utts, lo: float, hi: float, *, seed: str, labels: int):
    """The words a window hears: (utterance, words) with times relative to `lo`, jittered per window, and the
    window's own speaker numbering."""
    r = random.Random(f"{SEED}:{seed}:{lo:.1f}")
    perm = list(range(labels))
    r.shuffle(perm)
    jitter = r.uniform(-0.06, 0.06)
    out = []
    for u in utts:
        ws = []
        for w in u["words"]:
            if lo <= (w["start"] + w["end"]) / 2 < hi:
                ws.append({"start": round(max(0.0, w["start"] - lo + jitter), 3),
                           "end": round(max(0.0, w["end"] - lo + jitter), 3), "text": w["text"]})
        if ws:
            out.append((perm[u["speaker"]], u, ws))
    return out


class Mai2Fake:
    """MAI2: integer speakers per window; the first pass (the planned windows) misses the `drop` spans."""

    def __init__(self, utts, route: str, *, planned, drop=(), labels=4):
        self.utts, self.route, self.planned, self.drop, self.labels = utts, route, planned, drop, labels
        self.calls: list[list[float]] = []

    def __call__(self, clip, *, locale):
        lo, hi = clip_span(clip)
        self.calls.append([lo, hi])
        view = window_view(self.utts, lo, hi, seed=f"mai2-{self.route}", labels=self.labels)
        if [lo, hi] in self.planned:
            view = [(s, u, ws) for s, u, ws in view if not any(a <= u["start"] < b for a, b in self.drop)]
        if self.route == "openrouter":
            return {"text": "...", "words": [{"word": w["text"], "start": w["start"], "end": w["end"], "speaker": s}
                                             for s, _, ws in view for w in ws]}
        phrases = []
        for s, _, ws in view:
            phrases.append({"speaker": s, "offsetMilliseconds": 0, "durationMilliseconds": 0,
                            "words": [{"text": w["text"], "offsetMilliseconds": round(w["start"] * 1000),
                                       "durationMilliseconds": round((w["end"] - w["start"]) * 1000)} for w in ws]})
        return {"durationMilliseconds": round((hi - lo) * 1000), "phrases": phrases}


class GeminiFake:
    """Gemini Transcribe: speaker strings, a 100 ms grid, output in utterance order (overlaps keep turns whole)."""

    def __init__(self, utts, *, early_stop=None, glitch=None, repeat=None, no_speaker=None, labels=4):
        self.utts, self.early_stop, self.glitch = utts, early_stop, glitch
        self.repeat, self.no_speaker, self.labels = repeat, no_speaker, labels
        self.calls: list[list[float]] = []

    def __call__(self, clip, *, language, seconds):
        lo, hi = clip_span(clip)
        self.calls.append([lo, hi])
        if self.repeat is not None and lo == 0.0 and hi - lo > self.repeat:
            anns = [{"type": "word_info", "start_offset": f"{1.0 + 0.4 * k:.1f}s", "end_offset": f"{1.3 + 0.4 * k:.1f}s",
                     "speaker": "speaker_1", "text": "はい"} for k in range(25)]
            return {"status": "completed", "steps": [{"content": [{"annotations": anns}]}]}
        stop = self.early_stop if self.early_stop is not None and 0 < lo < self.early_stop - 100 < hi else None
        anns = []
        for s, u, ws in window_view(self.utts, lo, hi, seed="gemini", labels=self.labels):
            if stop is not None and u["start"] >= stop:  # as if it had nothing more to hear
                continue
            for k, w in enumerate(ws):
                a, b = round(w["start"], 1), round(w["end"], 1)
                if (self.glitch is not None and f"{lo:.1f}" == self.glitch[0] and u is self.utts[self.glitch[1]]
                        and 2 <= k < len(ws) - 1):
                    a, b = round(a + 8.0, 1), round(b + 8.0, 1)  # a run thrown 8 s late; the last word back
                speaker = None if self.no_speaker and self.no_speaker[0] <= lo < self.no_speaker[1] else f"speaker_{s + 1}"
                anns.append({"type": "word_info", "start_offset": f"{a:.1f}s", "end_offset": f"{b:.1f}s",
                             "speaker": speaker, "text": w["text"]})
        return {"status": "completed", "steps": [{"content": [{"type": "text", "annotations": anns}]}]}


class MossFake(mosspro.Caller):
    """MOSS Pro: one segment per utterance, `S0<k>` per call; the output cap, a missed span, the wrong script. The
    account and the plan of the pieces are the caller's own, over two keys that start the day unused."""

    def __init__(self, utts, state_path, *, cap_at=None, missed=(), wrong_script=None, labels=4):
        super().__init__(ledger=quota.KeyLedger(MOSS_PRO, mosspro.MODEL, quota.BEIJING, state_path=state_path),
                         entries=[ApiKeyEntry("one", "k1"), ApiKeyEntry("two", "k2")], paid=True)
        self.utts, self.cap_at, self.missed, self.wrong, self.labels = utts, cap_at, missed, wrong_script, labels
        self.calls: list[list[float]] = []
        self._seen: dict[tuple, int] = {}

    def _once(self, audio, key):
        lo, hi = clip_span(audio)
        n = self._seen.get((lo, hi), 0)
        self._seen[(lo, hi)] = n + 1
        self.calls.append([lo, hi])
        segs, tokens = [], 1200
        first = n == 0 and hi - lo > 500  # a piece, not a re-ask
        for s, u, ws in window_view(self.utts, lo, hi, seed=f"moss-{n}", labels=self.labels):
            if first and any(a <= u["start"] < b for a, b in self.missed):
                continue
            if first and self.cap_at is not None and lo <= self.cap_at[0] < hi and u["start"] >= self.cap_at[1]:
                tokens = 16200
                continue
            text = u["text"]
            if first and self.wrong is not None and f"{lo:.1f}" == self.wrong:
                text = "This is a translated line."
            segs.append({"start": ws[0]["start"], "end": ws[-1]["end"], "speaker": f"S{s + 1:02d}", "text": text})
        return {"status": "SUCCESS", "result": {"text": "".join(x["text"] for x in segs), "segments": segs},
                "usage": {"completion_tokens": tokens}}


class QwenFake:
    """Qwen-Audio: one sentence per utterance, millisecond words, a mark in its own field; misses the `missed` spans
    when a window is first asked."""

    def __init__(self, utts, *, missed=(), labels=4):
        self.utts, self.missed, self.labels = utts, missed, labels
        self.calls: list[list[float]] = []

    def __call__(self, clip):
        lo, hi = clip_span(clip)
        self.calls.append([lo, hi])
        sentences = []
        for s, u, ws in window_view(self.utts, lo, hi, seed="qwen", labels=self.labels):
            if hi - lo > 120 and any(a <= u["start"] < b for a, b in self.missed):
                continue
            words = []
            for w in ws:
                text = w["text"].rstrip("。、，！？,.!?")
                words.append({"begin_time": round(w["start"] * 1000), "end_time": round(w["end"] * 1000),
                              "text": text, "punctuation": w["text"][len(text):]})
            sentences.append({"begin_time": words[0]["begin_time"], "end_time": words[-1]["end_time"],
                              "text": "".join(w["text"] + w["punctuation"] for w in words), "speaker_id": s,
                              "words": words})
        return {"output": {"sentences": sentences}}


class ScribeFake:
    """Scribe: `word` and `spacing` tokens; the whole source's answer misses the `missed` spans."""

    def __init__(self, utts, *, missed=(), labels=4):
        self.utts, self.missed, self.labels = utts, missed, labels
        self.calls: list[list[float]] = []

    def __call__(self, clip, *, language, seconds, whole=False):
        lo, hi = clip_span(clip)
        self.calls.append([lo, hi])
        words = []
        for s, u, ws in window_view(self.utts, lo, hi, seed="scribe", labels=self.labels):
            if whole and any(a <= u["start"] < b for a, b in self.missed):
                continue
            for w in ws:
                if words:
                    words.append({"type": "spacing", "text": " ", "start": words[-1]["end"], "end": w["start"],
                                  "speaker_id": f"speaker_{s}"})
                words.append({"type": "word", "text": w["text"], "start": w["start"], "end": w["end"],
                              "speaker_id": f"speaker_{s}"})
        return {"language_code": "eng", "words": words}


class NoVoiceprints:
    error = "no voiceprint model in the baseline"

    def embed(self):
        return None


class Recorder:
    def __init__(self):
        self.events: list[list] = []

    def warning(self, code, message, *, impact="", action=""):
        self.events.append(["warning", code, message, impact])

    def debug(self, message, fields=None):
        pass

    def __getattr__(self, name):
        return lambda *a, **k: None


# --- the cases ----------------------------------------------------------------------------------------------


def build_cases() -> dict[str, dict]:
    rng = random.Random(SEED)
    cases: dict[str, dict] = {}

    conversation(rng, 2100.0, "ja", 3, overlap_share=0.05, sparse=0.3)  # an older case's: keeps the ones below
    utts = conversation(random.Random(f"{SEED}:mai2"), 3400.0, "ja", 3, overlap_share=0.05, sparse=0.5)
    cases["mai2-openrouter-windows"] = {"backend": "mai2", "via": "openrouter", "language": "ja",
                                        "duration": 3400.0, "repair": "off", "utts": utts, "scales": [1.0]}

    utts = conversation(rng, 900.0, "en", 3, silent=[(400.0, 430.0)])
    cases["mai2-azure-repair"] = {"backend": "mai2", "via": "azure", "language": "en", "duration": 900.0,
                                  "repair": "on", "utts": utts, "drop": [[300.0, 326.0]], "scales": [1.0, 1.3]}

    utts = conversation(rng, 1500.0, "ja", 3, overlap_share=0.12, sparse=0.15)
    # the 2nd window stops early; a run of one utterance's words in the 1st is thrown 8 s late
    glitch = next(i for i, u in enumerate(utts) if 100 < u["start"] < 300 and len(u["words"]) >= 6)
    cases["gemini-windows"] = {"backend": "gemini-transcribe", "language": "ja", "duration": 1500.0, "repair": "off",
                               "utts": utts, "early_stop": 900.0, "glitch": ["0.0", glitch],
                               "no_speaker": None, "scales": [1.0]}

    utts = conversation(rng, 700.0, "en", 2, overlap_share=0.1)
    cases["gemini-split-speakerless"] = {"backend": "gemini-transcribe", "language": "en", "duration": 700.0,
                                         "repair": "off", "utts": utts, "repeat": 400.0,
                                         "no_speaker": [100.0, 400.0], "scales": [1.0, 1.3]}

    utts = conversation(rng, 4000.0, "zh", 4, silent=[(2000.0, 2045.0)], overlap_share=0.1, sparse=0.4)
    cases["moss-parts-continue-gap"] = {"backend": "moss-pro", "language": "zh", "duration": 4000.0, "utts": utts,
                                        "cap_at": [1.0, 3000.0], "missed": [[1500.0, 1550.0]], "scales": [1.0]}

    utts = conversation(rng, 600.0, "ja", 2, overlap_share=0.15)
    cases["moss-wrong-script"] = {"backend": "moss-pro", "language": "ja", "duration": 600.0, "utts": utts,
                                  "wrong_script": "0.0", "scales": [1.0, 1.3]}

    rng = random.Random(f"{SEED}:2")  # its own numbers: the conversations above stay as they are
    utts = conversation(rng, 700.0, "zh", 3, overlap_share=0.1, sparse=0.1)
    cases["qwen-windows-gap"] = {"backend": "qwen-asr", "language": "zh", "duration": 700.0, "repair": "on",
                                 "utts": utts, "missed": [[250.0, 290.0]], "scales": [1.0]}
    utts = conversation(rng, 600.0, "en", 3, overlap_share=0.1, sparse=0.1)
    cases["scribe-gap"] = {"backend": "scribe", "language": "en", "duration": 600.0, "repair": "on",
                           "utts": utts, "missed": [[200.0, 260.0]], "scales": [1.0]}
    return cases


def speech_of(case_json: dict) -> mosspro.SpeechSpans:
    samples = int(case_json["duration"] * 16000)
    speech = mosspro.SpeechSpans(SOURCE, spans=[tuple(s) for s in case_json["speech_spans"]],
                                 pcm=np.zeros(samples, np.int16), song=False)
    speech._scored = probabilities(case_json["probabilities"])
    return speech


def run_case(name: str, case: dict, case_json: dict, state_path: Path, *, offline: bool):
    utts, duration = case["utts"], case["duration"]
    kwargs = dict(cache_root=CASES / name / "cache", language=case["language"], duration=duration, offline=offline,
                  speech=speech_of(case_json), voiceprints=NoVoiceprints())
    if case["backend"] == "mai2":
        # the windows it plans; a re-ask is shorter
        caller = Mai2Fake(utts, case["via"], planned=[[0.0, duration]], drop=case.get("drop", ()))
        return mai2.transcribe(SOURCE, via=case["via"], repair=case["repair"], caller=caller, **kwargs), caller
    if case["backend"] == "gemini-transcribe":
        caller = GeminiFake(utts, early_stop=case.get("early_stop"), glitch=case.get("glitch"),
                            repeat=case.get("repeat"), no_speaker=case.get("no_speaker"))
        return gemini_transcribe.transcribe(SOURCE, repair=case["repair"], caller=caller, **kwargs), caller
    if case["backend"] == "qwen-asr":
        caller = QwenFake(utts, missed=case["missed"])
        return qwen.transcribe(SOURCE, repair=case["repair"], caller=caller, **kwargs), caller
    if case["backend"] == "scribe":
        caller = ScribeFake(utts, missed=case["missed"])
        return scribe.transcribe(SOURCE, repair=case["repair"], caller=caller, **kwargs), caller
    caller = MossFake(utts, state_path, cap_at=case.get("cap_at"), missed=case.get("missed", ()),
                      wrong_script=case.get("wrong_script"))
    return mosspro.transcribe(SOURCE, caller=caller, **kwargs), caller


def transcript_dict(t) -> dict:
    return {"provider": t.provider, "model": t.model, "duration": t.duration, "unit": t.unit,
            "turns": [{"speaker": turn.speaker, "units": [u.as_dict() for u in turn.units]} for turn in t.turns],
            "log": t.log}


def fake_sentence_ends(words):
    for w in words:
        w[seg.SENTENCE_END_BONUS_KEY] = 0.9 if w["word"][-1:] in "。.?？!！" else 0.05


def fake_align(long_ones, every):
    """S6b's shape: per index into `long_ones`, units -- here the plain interpolation of every other one."""
    return {k: [dict(u, start=round(u["start"], 3), end=round(u["end"], 3)) for u in L.interpolated(s)]
            for k, s in enumerate(long_ones) if k % 2 == 0}


def cued(segments, params) -> dict:
    """The lines, and what `overlap_cues` makes of them (the stage's last step)."""
    joined, merges = L.overlap_cues(segments, params=params)
    return {"segments": segments, "merges": merges, "cues": [line for line in joined if L.CUE_PIECES in line]}


def lines_of(case: dict, transcript, case_json: dict) -> dict:
    """The lines `stage.run` builds for the backend (and a few variants)."""
    units = [u.as_dict() for u in transcript.units()]
    duration, language = case["duration"], case["language"]
    out = {}
    for scale in case["scales"]:
        params = seg.split_params_for_length_scale(scale)
        if case["backend"] in ("mai2", "scribe"):
            pad = (L.MAI2_EDGE_PAD, L.MAI2_EDGE_PAD) if case["backend"] == "mai2" else (scribe.START_PAD, 0.0)
            segments, _ = L.word_lines(units, duration=duration, params=params, language=language)
            segments = L.widened(segments, pad=pad[0], end_pad=pad[1], duration=duration)
            out[f"scale-{scale}"] = cued(segments, params)
        elif case["backend"] == "gemini-transcribe":
            for label, ends in (("plain", None), ("sbd", fake_sentence_ends)):
                segments, _ = L.word_lines(units, duration=duration, params=params, language=language,
                                           per_turn=True, grid=True, sentence_ends=ends)
                out[f"scale-{scale}-{label}"] = cued(segments, params)
        else:
            probs, clauses = probabilities(case_json["probabilities"]), L.clause_bonus(language)
            for label, align in (("s5b", None), ("s6b", fake_align)):
                timed, counts = moss_timing.timed(units, probs, duration=duration, params=params, align=align)
                segments, _ = L.segment_lines(timed, duration=duration, params=params, language=language,
                                              clauses=clauses)
                out[f"scale-{scale}-{label}"] = {"counts": counts, **cued(segments, params)}
    return out


# --- the sentence DP on its own -----------------------------------------------------------------------------


def dp_inputs(rng: random.Random) -> list[dict]:
    """Whisper-shaped input segments with words, a VAD, and the parameters; ja, en, zh; with gaps, a long run
    without punctuation, and one segment carrying sentence-end bonuses."""
    cases = []
    for k, (lang, n) in enumerate((("ja", 25), ("en", 25), ("zh", 20), ("ja", 12))):
        utts = conversation(random.Random(f"{SEED}:dp:{k}"), 400.0, lang, 2)[:n]
        words = []
        for u in utts:
            for i, w in enumerate(u["words"]):
                text = w["text"] if k != 3 else w["text"].strip("。、，！？,.!?")
                words.append({"start": w["start"], "end": w["end"], "word": text,
                              "space_before": lang == "en" and bool(words), "speaker": u["speaker"],
                              "seam": i == 0})
        if k == 3:  # no punctuation: the DP has only time and length to go on
            for w in words:
                w[seg.SENTENCE_END_BONUS_KEY] = round(rng.random(), 3)
        segs = L._input_segments(words)
        vad = L.derived_vad(sorted(words, key=lambda w: w["start"]))
        for scale in (0.8, 1.0, 1.5):
            cases.append({"language": lang, "scale": scale, "segments": segs, "vad": vad})
    return cases


def record_segmentation() -> dict:
    rng = random.Random(f"{SEED}:dp")
    out = []
    for item in dp_inputs(rng):
        params = seg.split_params_for_length_scale(item["scale"])
        result = seg.split_segments(json.loads(json.dumps(item["segments"])), item["vad"], params=params)
        out.append({**item, "params": seg.split_params_metadata(params), "result": result})
    return {"cases": out}


def dumps(data) -> str:
    """One JSON line per top-level item: compact, still diffable by item."""
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def main() -> int:
    SOURCE.write_bytes(bytes(range(256)) * 16)
    cases = build_cases()
    for name in cases:
        shutil.rmtree(CASES / name, ignore_errors=True)
    for module in (gemini_transcribe, mai2, mosspro, qwen):
        module.extract_upload_mp3 = fake_extract
    scribe.upload_flac = lambda src, out, span=None: fake_extract(src, *(span or (0.0, cases["scribe-gap"]["duration"])),
                                                                  out)
    for name, case in cases.items():
        spans = speech_spans(case["utts"])
        case_json = {k: v for k, v in case.items() if k != "utts"}
        case_json["speech_spans"] = spans
        case_json["probabilities"] = probabilities_rle(spans, case["duration"])
        (CASES / name).mkdir(parents=True)
        (CASES / name / "case.json").write_text(dumps(case_json) + "\n", encoding="utf-8")
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quota.json"
            with reporting_to(Recorder()):
                _, caller = run_case(name, case, case_json, state, offline=False)  # 1. ask the fake provider
            recorder = Recorder()
            with reporting_to(recorder):  # 2. replay, as the tests will
                transcript, _ = run_case(name, case, case_json, state, offline=True)
        for path in (CASES / name / "cache").rglob("*.raw.json"):  # which key answered, under the port's field name
            text = path.read_text(encoding="utf-8")
            path.write_text(text.replace('"_finesub_key"', '"_nonoka_key"') + "\n", encoding="utf-8")
        lines = lines_of(case, transcript, case_json)
        expected = {"calls": caller.calls, "transcript": transcript_dict(transcript), "events": recorder.events,
                    "lines": lines}
        (EXPECTED / f"{name}.json").write_text(dumps(expected) + "\n", encoding="utf-8")
        print(name, caller.calls, sum(len(t["units"]) for t in expected["transcript"]["turns"]),
              "units", {k: len(v["segments"]) for k, v in lines.items()})
        print("  ", [k for e in expected["transcript"]["log"] for k in e], recorder.events)
    (EXPECTED / "segmentation.json").write_text(dumps(record_segmentation()) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
