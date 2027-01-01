"""One run of a joint-ASR engine: the source -> one backend -> lines -> `transcript.json`.

Follows FineSub 0.9.0's `speech/joint/stage.py`; what differs is Nonoka's:

- the product is `transcript.json` (`document`), not `-aligned.json`, so there is no VAD timeline in it and no task
  backend to read back;
- keys come from Nonoka's store (`keys.pool`), options from the job (`read_options`), and every request first asks
  whether the task was cancelled (`Uploads`);
- **the launcher** has no numpy, torch or models. The same code runs there with stand-ins (`moss_pro.NoSpeech`,
  `NoVoiceprints`): cuts at their nominal points, no repair that listens, times inside a segment by its characters. With
  the Python environment layer installed the engine classes run this in a process of that layer (`engines.child`),
  and each repair runs when its model is there (`enhance.unavailable`); one log line says which are missing;
- the voiceprint comparison the speaker judge reads (`voices`) is made here, beside the transcript: the correction
  package has no torch;
- FineSub's `--asr-transcript` (a transcript file or another task's cache as the lines' source) is a command-line
  import Nonoka has no use for: left out, though the backends keep their `answer` and `offline` parameters.

A local backend decodes on this machine's GPU (`moss_local`). `moss-diarization-aligner` takes a word backend's lines
(`options["rows"]`) and has local MOSS choose each line's speaker (`_diarization_aligned`); where local MOSS fails, the
run goes on as the word backend's own (`boost_off`).
"""

from __future__ import annotations

import functools
import importlib
import json
import threading
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, Mapping, Sequence

from nonoka_x.runtime.fsops import write_atomic

from . import (
    TRANSCRIPT_FILENAME,
    Reporter,
    TranscriptDocument,
    TranscriptionJob,
    TranscriptionResult,
    TranscriptLine,
    TranscriptWord,
    enhance,
    keys,
    wrongscript,
    write_transcript,
)
from . import fallback as other_engine
from . import lines as joint_lines
from . import repair as cloud_repair
from .cache import audio_fingerprint, recorded, take_tally
from .engines import (
    BACKENDS,
    GEMINI_TRANSCRIBE,
    MAI2,
    MOSS_DIAR_ALIGNER,
    MOSS_LOCAL,
    MOSS_PRO,
    QWEN,
    ROWS_BACKENDS,
    SCRIBE,
    SCRIPT_CHECKED,
    SEGMENT_BACKENDS,
    resolve_backend,
)
from .engines.cloud import CloudEngineError, EngineCancelled
from .enhance import singing
from .reporting import current_reporter
from .segmentation import dp as seg

if TYPE_CHECKING:
    from .engines.moss_pro import SpeechSpans
    from .enhance.whisper_align import Retime

#: The S5b / S6b names FineSub's `docs/joint-asr.md` uses, recorded with the MOSS segments' lines; `interpolated`:
#: neither could run, the times inside a segment are spread over its characters.
TIMING = {False: "S5b", True: "S6b"}
INTERPOLATED = "interpolated"
#: `options["aligner"]` (owner 2026-11-20). `auto`: the forced aligner in a language it was trained on (no language
#: given counts as one; local MOSS takes 50-odd), on the GPU where this run may use one, else on the CPU (2.6-3.1 min
#: an audio hour); on a GPU, Whisper then re-times the MOSS segments' unsure boundaries, except in English, where the
#: aligner alone is closer. `on`: the aligner in any language, and Whisper on a GPU in English too. Gemini's words
#: (every turn, a collapse, a gap-fill; `retime`) take the aligner alone: Whisper's offset is one material's, and the
#: evaluation measured the aligner alone.
ALIGNER_MODES = ("auto", "on", "off")
#: Qwen3-ForcedAligner's languages, as `--language` codes (transformers' `FORCED_ALIGNER_LANGUAGES`).
ALIGNER_LANGUAGES = frozenset({"zh", "yue", "en", "ja", "ko", "fr", "de", "it", "pt", "ru", "es"})
#: The provider's name as the user sees it, for the notices.
PROVIDER_NAMES = {MAI2: "MAI-Transcribe-2.5", GEMINI_TRANSCRIBE: "Gemini Transcribe 1", MOSS_PRO: "MOSS Pro",
                  SCRIBE: "ElevenLabs Scribe", QWEN: "Qwen-Audio 3.1 ASR"}

#: Each backend's engine, `module:class`: what `child` starts in the layer, and whose keys a job needs.
ENGINE_CLASSES = {
    MAI2: "mai2:Mai2Engine",
    GEMINI_TRANSCRIBE: "gemini:GeminiEngine",
    MOSS_PRO: "moss_pro:MossProEngine",
    SCRIBE: "scribe:ScribeEngine",
    QWEN: "qwen:QwenEngine",
    MOSS_LOCAL: "moss_local:MossLocalEngine",
    MOSS_DIAR_ALIGNER: "moss_local:MossDiarizationAlignerEngine",
}


def engine_class(backend: str) -> Any:
    module, _, name = ENGINE_CLASSES[backend].partition(":")
    return getattr(importlib.import_module(f"{__package__}.engines.{module}"), name)


# --- options ----------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Options:
    """What `job.options` says about a run, checked, with FineSub's defaults (`settings.py`, `[asr]`)."""

    params: seg.SplitParams
    #: What a cloud transcript's repair may spend (`repair.MODES`).
    repair: str = "on"
    #: `ALIGNER_MODES`.
    aligner: str = "auto"
    #: Whether the repairs look for songs (`singing.MODES`).
    song: bool = True
    #: One person's pieces around an interjection joined into one cue.
    overlap_cue: bool = True
    #: Go on with a stretch no retry put into the source's script.
    accept_flawed: bool = False
    #: Who transcribes such a stretch instead (`FALLBACK_BACKENDS`), None: nobody.
    fallback: str | None = None
    #: `moss-diarization-aligner`: the backend its lines come from (`ROWS_BACKENDS`).
    rows: str | None = None
    #: Go on past the free quota on the paid key; None: the backend's default.
    paid: bool | None = None
    gpu_tier: str | None = None
    device: str | None = None


def _flag(options: Mapping[str, Any], name: str, default: bool | None) -> bool | None:
    value = options.get(name)
    if value is None:
        return default
    if not isinstance(value, bool):
        raise CloudEngineError(f"{name} must be true or false, got {value!r}")
    return value


def read_options(options: Mapping[str, Any], backend: str) -> Options:
    """`Options` for `backend`; raises `CloudEngineError` for a value none of the choices has."""

    def text(name: str, default: str | None = None) -> str | None:
        value = options.get(name)
        return default if value is None or str(value).strip() == "" else str(value).strip().lower()

    scale = options.get("split_length_scale")
    try:
        params = seg.split_params_for_length_scale(
            seg.LENGTH_SCALE_DEFAULT if scale is None else seg.check_length_scale(scale))
        repair = cloud_repair.mode(text("repair", "on"))
        song = singing.enabled(text("song_rescue", "auto"))
        fallback = other_engine.chosen(text("fallback"))
    except ValueError as error:
        raise CloudEngineError(str(error)) from None
    aligner = text("aligner", "auto")
    if aligner not in ALIGNER_MODES:
        raise CloudEngineError(f"aligner must be one of {', '.join(ALIGNER_MODES)}, got {aligner!r}")
    rows = rows_backend(text("rows")) if backend == MOSS_DIAR_ALIGNER else None
    return Options(params=params, repair=repair, aligner=aligner, song=song,
                   overlap_cue=bool(_flag(options, "overlap_cue", True)),
                   accept_flawed=bool(_flag(options, "accept_flawed", False)),
                   fallback=fallback if backend in SCRIPT_CHECKED else None, rows=rows,
                   paid=_flag(options, "paid", None), gpu_tier=text("gpu_tier"), device=text("device"))


def rows_backend(value: str | None) -> str:
    """`options["rows"]` as a backend name: one of ROWS_BACKENDS, aliases taken."""
    if not value:
        raise CloudEngineError(f"{MOSS_DIAR_ALIGNER} needs `rows`, the backend its lines come from: "
                               f"{', '.join(ROWS_BACKENDS)}")
    try:
        name = resolve_backend(value)
    except ValueError:
        name = value
    if name not in ROWS_BACKENDS:
        raise CloudEngineError(f"rows must be one of {', '.join(ROWS_BACKENDS)} (got {value!r})")
    return name


def key_names(backend: str, options: Options) -> tuple[str, ...]:
    """The key pools a run of `backend` may read: its own, its lines' backend's and its fallback's."""
    names: list[str] = []
    for name in (backend, options.rows, options.fallback):
        if name:
            names += engine_class(name).spec.keys
    return tuple(dict.fromkeys(names))


# --- the aligner ------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class AlignerUse:
    """How a run that aligns does it: `device` (`cuda` or `cpu`) for the forced aligner; `whisper`, whether Whisper
    re-times the unsure boundaries (`whisper_align`), and `english`, English segments too."""

    device: str
    whisper: bool = False
    english: bool = False

    def retime(self, language: str | None) -> Retime | None:
        """The MOSS segments' Whisper step for a run in `language` (None: not re-timed)."""
        if not self.whisper:
            return None
        from .enhance.whisper_align import Retime

        return Retime(language, self.english)


def wants_aligner(value: str, backend: str, language: str | None) -> bool:
    """Whether `options["aligner"]` `value` times this backend's units with the forced aligner, where it can run."""
    if backend not in (*SEGMENT_BACKENDS, GEMINI_TRANSCRIBE) or value == "off":
        return False
    lang = (language or "").strip().lower().split("-")[0]
    return not (value == "auto" and lang and lang not in ALIGNER_LANGUAGES)


def uses_aligner(value: str, backend: str, language: str | None, *, gpu_tier: str | None = None,
                 device: str | None = None) -> AlignerUse | None:
    """How `value` times this backend's units (None: Silero, no aligner); `gpu_tier` and `device` are the run's
    (whether the aligner and Whisper may use a GPU)."""
    if not wants_aligner(value, backend, language) or enhance.unavailable("aligner") is not None:
        return None  # its module or model is not installed: said with the other missing repairs (`missing_repairs`)
    lang = (language or "").strip().lower().split("-")[0]
    if backend != MOSS_LOCAL and not gpu_allowed(gpu_tier, device):
        # asked for the CPU: there, quietly; otherwise (no usable card) the aligner asks for the device and
        # `resolve_device` says it runs on the CPU
        asked_cpu = str(device or "").strip().lower() == "cpu" or str(gpu_tier or "").strip().lower() == "cpu"
        return AlignerUse("cpu" if asked_cpu else str(device or "cuda"))
    english = value == "on"
    whisper = (backend in SEGMENT_BACKENDS and (english or lang != "en")
               and enhance.unavailable("whisper") is None)
    return AlignerUse("cuda", whisper=whisper, english=english and whisper)


def gpu_allowed(gpu_tier: str | None, device: str | None) -> bool:
    """Whether this run may put the aligner on a GPU: not the CPU device or tier, and a card torch can use
    (`device.cuda_usable`)."""
    if not str(device or "cuda").strip().lower().startswith("cuda") or enhance.missing_modules("torch"):
        return False
    from .enhance.device import cuda_usable
    from .enhance.resources import get_resource_profile

    return bool(get_resource_profile(gpu_tier, device=device).gpu) and cuda_usable()


def missing_repairs(options: Options, backend: str, language: str | None) -> list[str]:
    """What this run goes without because its module or model is not installed (`enhance.LABELS`'s names)."""
    wanted = ["silero", "sbd", "voiceprint"]
    if wants_aligner(options.aligner, backend, language):
        wanted.append("aligner")
    if options.song and (backend in (MOSS_PRO, MOSS_LOCAL) or options.repair != "off"):
        wanted.append("singing")
    if backend == GEMINI_TRANSCRIBE and options.repair != "off":
        wanted.append("live")
    return [name for name in wanted if enhance.unavailable(name) is not None]


# --- calling ---------------------------------------------------------------------------------------------


class Uploads:
    """What a backend's caller calls before each request: a cancelled task stops there, and the first request says
    once that the audio leaves this machine. `sent`: whether one went out (a transcript served wholly from the
    cache sent nothing)."""

    def __init__(self, backend: str, report: Reporter | None = None):
        self.backend = backend
        self.sent = False
        self._report = report
        self._masks_said = False
        self._lock = threading.Lock()  # Live's first calls come from several threads

    def _check(self) -> None:
        if self._report is not None and self._report.cancelled():
            raise EngineCancelled("task cancelled during transcription")

    def __call__(self) -> None:
        self._check()
        with self._lock:
            first, self.sent = not self.sent, True
        if first:
            current_reporter().warning("cloud-asr-upload", f"音频发给 {PROVIDER_NAMES[self.backend]} 转写",
                                       impact="音频离开本机")

    def masks(self) -> None:
        """What `fish.Caller` calls before each request: the first says that audio goes to a second service."""
        self._check()
        with self._lock:
            first, self._masks_said, self.sent = not self._masks_said, True, True
        if first:
            current_reporter().warning("cloud-asr-upload", "转写里有被打成星号的词，把它们前后的一小段音频发给 Fish Audio"
                                       "（经 Vercel）补字", impact="音频离开本机", action="不想发就把「修补」设为关闭")


@dataclass
class Ears:
    """What a run can listen with: the source's samples and Silero's verdicts, and the voiceprints; the launcher's
    stand-ins hear nothing."""

    speech: SpeechSpans
    voiceprints: Any


def ears(source: Path, *, song: bool) -> Ears:
    from .engines.moss_pro import NoSpeech, NoVoiceprints, SpeechSpans

    speech = SpeechSpans(source, song=song) if enhance.unavailable("silero") is None else NoSpeech(source)
    if not speech.available or enhance.unavailable("voiceprint") is not None:
        return Ears(speech, NoVoiceprints())
    from .enhance.relink import VOICEPRINTS

    return Ears(speech, VOICEPRINTS)


def transcribe(backend: str, source: Path, *, cache_root: Path, language: str | None, duration: float,
               repair: str, aligner: AlignerUse | None, speech: SpeechSpans, voiceprints: Any,
               uploads: Uploads, gpu_tier: str | None = None, device: str | None = None, paid: bool | None = None,
               merge_voices: bool = True, flaws: wrongscript.Flaws = wrongscript.STOP):
    """(transcript, what the metadata records about the route). `gpu_tier` and `device` are the run's, for local
    MOSS; `speech` the source's PCM and Silero's verdicts, shared with the caller's line timing. `uploads` says
    whether a request went out. `merge_voices`: Gemini's windows' labels merged by voice (not where local MOSS gives
    the speakers). `flaws`: what MOSS Pro and Qwen do with a stretch no retry put into the source's script. `paid`:
    `Options.paid`."""
    shared = dict(cache_root=cache_root, language=language, duration=duration, speech=speech)
    if not speech.available:  # every repair but Qwen's wrong-language re-asks listens to the source
        repair = "off"
    if backend == MAI2:
        from .engines import fish, mai2

        # the route a request would take; with none configured, the one the cache was made with (a source the cache
        # holds needs no key), else Vercel's
        kept = recorded(cache_root, MAI2, audio_fingerprint(source))
        made = kept.get("via")
        route = mai2.route()
        via = route.via if route else made or "vercel"
        # the masked words go to Fish through the key the masked answers come by; without it, its cached answers alone
        filler = fish.Caller(route.key, announce=uploads.masks) if route and route.via == "vercel" else None
        transcript = mai2.transcribe(source, via=via, repair=repair, voiceprints=voiceprints,
                                     unmask=functools.partial(fish.unmasked, caller=filler),
                                     caller=mai2.Billed(duration, repair, uploads), **shared)
        # the metadata names what the lines are made of: cached answers made on another route or model are kept
        # (the cache only warns), so a cache this source has answers in names the route and model it was first
        # stored with -- true of part only where this run asked for more (repairs too): `cloud-cache-identity` warns
        said = {key: value for key, value in (("via", made or via), ("model", kept.get("model"))) if value}
        return transcript, said
    if backend == GEMINI_TRANSCRIBE:
        from .engines import gemini
        from .enhance.live import Live

        return gemini.transcribe(source, repair=repair, caller=gemini.Caller(announce=uploads, paid=paid),
                                 live=Live(announce=uploads), aligner=aligner, voiceprints=voiceprints,
                                 merge_voices=merge_voices, **shared), {}
    if backend == MOSS_PRO:
        from .engines import moss_pro

        return moss_pro.transcribe(source, caller=moss_pro.Caller(announce=uploads, paid=paid), flaws=flaws,
                                   voiceprints=voiceprints, **shared), {}
    if backend == SCRIBE:
        from .engines import scribe

        pool = scribe.KeyPool(keys.pool(keys.ELEVENLABS), state_path=keys.current_store().state_file(scribe.STATE_NAME),
                              announce=uploads)
        return scribe.transcribe(source, repair=repair, caller=pool, voiceprints=voiceprints, **shared), {}
    if backend == QWEN:
        from .engines import qwen

        caller = qwen.Caller(announce=uploads, on_first=lambda: qwen.say_estimate(duration, repair))
        fallback = qwen.Caller(model=qwen.FALLBACK_MODEL, refused=qwen.FALLBACK_REFUSED, announce=uploads)
        return qwen.transcribe(source, repair=repair, caller=caller, fallback=fallback, flaws=flaws,
                               voiceprints=voiceprints, **shared), {}
    if backend == MOSS_LOCAL:
        from .engines import moss_local

        return moss_local.transcribe(source, language=language, duration=duration, gpu_tier=gpu_tier,
                                     device=device, speech=speech)
    raise ValueError(f"not a joint ASR backend: {backend!r}")


def repairs(backend: str) -> bool:
    """Whether the repair mode does anything on `backend`: the MOSS backends keep their own re-asks."""
    return backend not in (MOSS_PRO, MOSS_LOCAL)


# --- lines ------------------------------------------------------------------------------------------------


def _transcribed_lines(backend: str, src: Path, *, cache_root: Path, language: str | None, duration: float,
                       options: Options, aligner: AlignerUse | None, heard: Ears, uploads: Uploads,
                       forced: bool = False,
                       flaws: wrongscript.Flaws = wrongscript.STOP) -> tuple[list[dict], dict[str, Any]]:
    """The lines built from the transcript, and what `transcript.json`'s metadata records. `forced`: the rows of
    `moss-diarization-aligner`, whose speakers local MOSS gives."""
    speech, params = heard.speech, options.params
    transcript, route = transcribe(backend, src, cache_root=cache_root, language=language, duration=duration,
                                   repair=options.repair, aligner=aligner, gpu_tier=options.gpu_tier,
                                   device=options.device, speech=speech, voiceprints=heard.voiceprints,
                                   uploads=uploads, paid=options.paid, merge_voices=not forced, flaws=flaws)
    units = [u.as_dict() for u in transcript.units()]
    record: dict[str, Any] = {"backend": backend, "model": transcript.model, **route}
    # absent: off; the MOSS backends have no repair
    if repairs(backend) and options.repair != "off":
        record["repair"] = options.repair if speech.available else "unavailable"
    if not options.song:  # absent: on
        record["song_rescue"] = "off"
    elif enhance.unavailable("singing") is not None or singing.unavailable():  # the gates read the mix alone
        record["song_rescue"] = "unavailable"
    boundary = None
    if enhance.unavailable("sbd") is None:
        from .enhance import sbd

        boundary = sbd.loaded()  # None: switched off, or it could not load (warned)
    sentence_ends = functools.partial(sbd.sentence_ends, boundary) if boundary is not None else None
    record["sentence_boundary_model"] = boundary is not None
    clauses = joint_lines.clause_bonus(language)
    if clauses:
        record["clause_bonus"] = clauses
    if backend in SEGMENT_BACKENDS:
        if speech.available:
            timed, more = _timed(units, speech, duration=duration, params=params, language=language, aligner=aligner,
                                 record=record)
            record.update(more)
        else:
            timed = joint_lines.interpolated_timed(units, duration=duration)
            record["timing"] = INTERPOLATED
        segments, _ = joint_lines.segment_lines(timed, duration=duration, params=params, language=language,
                                                sentence_ends=sentence_ends, clauses=clauses)
    else:
        segments, _ = joint_lines.word_lines(units, duration=duration, params=params, language=language,
                                             per_turn=backend == GEMINI_TRANSCRIBE, grid=backend == GEMINI_TRANSCRIBE,
                                             sentence_ends=sentence_ends, clauses=clauses)
        pads = {MAI2: (joint_lines.MAI2_EDGE_PAD, joint_lines.MAI2_EDGE_PAD)}
        if backend == SCRIBE:
            from .engines.scribe import START_PAD

            pads[SCRIBE] = (START_PAD, 0.0)
        if backend in pads:
            start, end = pads[backend]
            segments = joint_lines.widened(segments, pad=start, end_pad=end, duration=duration)
            record["edge_pad"] = [start, end]
    if backend == GEMINI_TRANSCRIBE:  # how its words were timed, as the segment backends record it
        said = next((e for e in reversed(transcript.log) if "timing" in e), {})
        record.update({k: said[k] for k in ("timing", "aligner_error") if k in said})
    if transcript.log:
        record["log"] = transcript.log
    return segments, record


def _timed(units: list[dict], speech: SpeechSpans, *, duration: float, params: seg.SplitParams, language: str | None,
           aligner: AlignerUse | None, record: dict[str, Any]) -> tuple[list[dict], dict[str, Any]]:
    """The segments' unit times by Silero (S5b), the long ones' by the forced aligner (S6b); and the record of it."""
    from .enhance import moss_timing

    pcm = speech.pcm()
    align = None
    failed: list[str] = []
    if aligner:
        from .enhance.aligner import aligned_units

        def align(long_ones: list[dict], every: list[dict]) -> dict[int, list[dict]]:
            try:
                return aligned_units(long_ones, all_segments=every, pcm16k=pcm, device=aligner.device,
                                     retime=aligner.retime(language), record=record)
            except Exception as error:  # noqa: BLE001 -- S5b, as for a segment the aligner gives up on
                failed.append(str(error)[:300])
                current_reporter().warning("joint-aligner", f"强制对齐失败（{error}），长段改用 Silero 定时")
                return {}

    timed, counts = moss_timing.timed(units, speech.probs(), duration=duration, params=params, align=align)
    return timed, {"timing": TIMING[bool(aligner) and not failed], **counts,
                   **({"aligner_error": failed[0]} if failed else {})}


# --- the run ----------------------------------------------------------------------------------------------


def run(job: TranscriptionJob, report: Reporter, *, backend: str, label: str) -> TranscriptionResult:
    """Transcribe `job` with `backend` in this process and write its `transcript.json`; `keys.use_store` and
    `audio.use_runtime` have been called, and `report` is bound to this thread (`engines.cloud.CloudEngine`)."""
    if backend not in BACKENDS:
        raise ValueError(f"not a joint ASR backend: {backend!r}")
    from .audio import probe_media_duration

    options = read_options(job.options, backend)
    src = Path(job.source)
    cache_root = Path(job.cache_dir)
    # `auto` (or none): the provider detects it, as `--language` left out did; transcript.json says `auto`
    language = None if (job.language or "auto").strip().lower() == "auto" else job.language
    forced = backend == MOSS_DIAR_ALIGNER
    words_from = options.rows if forced else backend
    boost_error: str | None = None
    if forced:
        label = f"{PROVIDER_NAMES[words_from]}（增强）"  # as the desktop's task list names it
        # Asked before step 1: Gemini's windows are then merged by voice in the first pass.
        boost_error = _boost_unusable(backend, options)
        if boost_error is not None:
            forced, label = False, boost_off(words_from, boost_error)
    report.stage("asr", f"正在使用 {label} 识别")
    duration = probe_media_duration(src)
    missing = missing_repairs(options, words_from, language)
    if missing:
        report.log("这次没有用上：" + "、".join(enhance.LABELS[name] for name in missing)
                   + "；在「设置 → 运行环境」装好 Python 环境层和转写增强模型后就能用上")
    aligner = uses_aligner(options.aligner, words_from, language, gpu_tier=options.gpu_tier, device=options.device)
    song = options.song and "singing" not in missing
    # Decoded once, on first use: the backend's repairs, the parts' cuts and the line timing read the same samples.
    heard = ears(src, song=song)
    uploads = Uploads(words_from, report)
    flaws = wrongscript.Flaws(accept=options.accept_flawed)
    if options.fallback:
        if not wrongscript.checked(language):
            current_reporter().warning(
                "asr-fallback-unchecked",
                f"备用转写引擎这次不起作用：{'没有选定源语言' if not language else f'不检查 {language} 的文字'}",
                impact="认不出写成别的语言的段，也就不会换一家转写")
        # no aligner: the lines' times are all found below, in one pass
        again = functools.partial(transcribe, options.fallback, language=language, repair=options.repair, aligner=None,
                                  voiceprints=heard.voiceprints, uploads=Uploads(options.fallback, report))
        flaws = replace(flaws, engine=PROVIDER_NAMES[options.fallback], fallback=other_engine.filler(
            again, speech=heard.speech, cache_root=cache_root, song=song))

    def transcribed(forced: bool) -> tuple[list[dict], dict[str, Any]]:
        take_tally(cache_root)  # a failed run's
        try:
            return _transcribed_lines(
                words_from, src, cache_root=cache_root, language=language, duration=duration, options=options,
                aligner=aligner, heard=heard, uploads=uploads, forced=forced, flaws=flaws)
        finally:
            if aligner:  # its GPU memory back before local MOSS counts it
                from .enhance.aligner import release

                release()
            calls = take_tally(cache_root)
            if calls:
                report.log("转写请求统计", {"calls": calls})

    segments, record = transcribed(forced)
    if report.cancelled():
        raise EngineCancelled("task cancelled during transcription")
    if forced:
        try:
            segments, record = _diarization_aligned(
                src, segments, record, uploads=uploads, language=language, duration=duration, options=options,
                speech=heard.speech, diar_record=cache_root / "moss-diar.json")
        except EngineCancelled:
            raise
        except Exception as error:  # noqa: BLE001 - the lines are there: only the boost is lost
            boost_error = _reason(error)
            forced, label = False, boost_off(words_from, boost_error)
            if words_from == GEMINI_TRANSCRIBE:  # its windows' labels were left unmerged; the calls are cached
                segments, record = transcribed(False)
    if not forced:
        joined: list[list[int]] = []
        if options.overlap_cue:
            segments, joined = joint_lines.overlap_cues(segments, params=options.params)
        record["overlap_cues"] = len(joined)
    if boost_error is not None:
        record["boost_error"] = boost_error
    if missing:
        record["missing"] = missing
    target = Path(job.task_dir) / TRANSCRIPT_FILENAME
    attached = attach_voices(job, segments, heard)
    if attached:
        record["voices"] = attached
    metadata = {**record, "segment_split": seg.split_params_metadata(options.params)}
    made_by = words_from if boost_error is not None else backend
    write_transcript(document(engine=made_by, model=record["model"], language=language or "auto", duration=duration,
                              lines=segments, metadata=metadata), target)
    report.log(f"{label} 转写完成", joint_lines.summary(segments))
    return TranscriptionResult(transcript_json=target, metadata={"stage": "transcript", "transcript": True})


def document(*, engine: str, model: str, language: str, duration: float, lines: Sequence[Mapping[str, Any]],
             metadata: Mapping[str, Any]) -> TranscriptDocument:
    """`transcript.json` from the lines `lines.py` built: one per line, in its order, `id` the 1-based position;
    `start`, `end`, `text` as built; `words` with their `text`, `start`, `end`; `speaker` the line's `line_speaker`
    -- the provider's own label as the stitching left it (`S0`, `w0:S1`, `c1:S01`, ...), `unknown` for a line without
    one -- exactly what FineSub's joint-ASR stage wrote into `-aligned.json`, so finesub correction gets the same line
    labels as before."""

    out = []
    for index, line in enumerate(lines):
        words = tuple(TranscriptWord(text=w["word"], start=w["start"], end=w["end"]) for w in line.get("words") or ())
        out.append(TranscriptLine(id=str(index + 1), start=line["start"], end=line["end"], text=line["text"],
                                  speaker=line.get(joint_lines.LINE_SPEAKER) or None, words=words or None))
    return TranscriptDocument(engine=engine, model=model, language=language, duration=duration, lines=tuple(out),
                              metadata=dict(metadata))


# --- the voice attachment ---------------------------------------------------------------------------------

#: The targets whose correction judges speakers: a run that stops at the raw subtitles never reads the comparison.
JUDGED_TARGETS = ("translated-srt", "final-srt")
#: What a line carries for the judge beside its label: the pieces of a cue joined around an interjection, and how sure
#: `moss-diarization-aligner` is of its speaker.
LINE_MARKS = (joint_lines.CUE_PIECES, joint_lines.SPEAKER_MARGIN, joint_lines.SPEAKER_VOICE)


def attach_voices(job: TranscriptionJob, lines: Sequence[Mapping[str, Any]], heard: Ears) -> str | None:
    """What `transcript.json` has no place for, written beside it as `voices.FILENAME` for the correction: how alike
    the labels sound (`voices.compare`) and what its judge reads off the lines themselves (`LINE_MARKS`). Returns the
    file's name, which the transcript's metadata records, or None when there is nothing to attach."""
    from . import voices

    path = Path(job.task_dir) / voices.FILENAME
    marks = {str(i): {name: line[name] for name in LINE_MARKS if line.get(name) is not None} for i, line in enumerate(lines)}
    marks = {i: found for i, found in marks.items() if found}
    comparison = None
    if job.target in JUDGED_TARGETS and heard.speech.available:
        key = voices.identity(lines)
        kept = voices.read(path)
        if kept is not None and kept.get("key") == key and kept.get("comparison"):  # a rerun: not listened to again
            comparison = kept["comparison"]
        elif (embed := heard.voiceprints.embed()) is not None:
            current_reporter().stage("asr", "正在比对说话人声音")
            try:
                comparison = voices.compare(lines, heard.speech.pcm(), embed)
            except Exception as error:  # noqa: BLE001 - a hint: the judge goes on without it
                current_reporter().warning("joint-voices", f"声纹没算成（{type(error).__name__}: {error}）",
                                           impact="说话人裁判看不到各说话人的声音相似度")
    if comparison is None and not marks:
        path.unlink(missing_ok=True)  # another run's
        return None
    write_atomic(path, json.dumps({"version": voices.VERSION, "key": voices.identity(lines), "marks": marks,
                                   "comparison": comparison}, ensure_ascii=False))
    return path.name


# --- moss-diarization-aligner -----------------------------------------------------------------------------


def _reason(error: BaseException) -> str:
    """The first line of `error`: CUDA's messages run to pages."""
    lines = str(error).strip().splitlines()
    return (lines[0] if lines else type(error).__name__)[:300]


def _boost_unusable(backend: str, options: Options) -> str | None:
    """Why local MOSS cannot run here, a check that itself fails included; None if it can."""
    from .engines import moss_local

    try:
        return moss_local.unusable_reason(backend, options.gpu_tier, options.device)
    except Exception as error:  # noqa: BLE001
        return _reason(error)


def boost_off(rows: str, reason: str) -> str:
    """Say that this run goes on without local MOSS, as `rows` alone; returns the label it goes on under."""
    name = PROVIDER_NAMES[rows]
    current_reporter().warning("moss-diar-off", f"本机 MOSS 0.9B 运行失败，这次已关掉引擎增强（{reason}）",
                               impact=f"说话人改由 {name} 判断")
    return name


def _diarization_aligned(src: Path, lines: list[dict], rows_record: dict[str, Any], *, uploads: Uploads,
                         language: str | None, duration: float, options: Options, speech: SpeechSpans,
                         diar_record: Path | None) -> tuple[list[dict], dict[str, Any]]:
    """`moss-diarization-aligner`'s steps 2 and 3 over the word backend's `lines`: local MOSS's speaker for each
    line (`moss_local.label_rows`), the lines MOSS hears two people in split (S'+, `lines.split_rows`), the lines
    relabelled (`lines.relabelled`; both halves of a split line keep its `_row`), two shapes of an interjection's label
    fixed (`lines.root_relabels`), a line whose voice sounds like another label of its part marked (`lines.SPEAKER_VOICE`;
    not a split line, whose whole was scored; a relabelled one loses it) and, with `overlap_cue`, one person's pieces around an interjection
    joined (`lines.overlap_cues`). -> (lines, the metadata). `diar_record`
    gets the steps' record (`moss-diar.json` in the task's cache): written when the decode is done and again with the merges;
    nothing reads it back."""
    from .engines import moss_local

    got = moss_local.label_rows(src, lines, language=language, gpu_tier=options.gpu_tier,
                                device=options.device, speech=speech)
    rows = dict(rows_record)
    record: dict[str, Any] = {
        "backend": MOSS_DIAR_ALIGNER, "model": moss_local.MODEL_NAME, "revision": got.revision,
        "rows": rows.pop("backend"), "rows_model": rows.pop("model"),
        "rows_source": "api" if uploads.sent else "cache", **rows,
        "parts": [[p["lo"], p["hi"], p["kv"]] for p in got.parts], "unlabelled": got.unlabelled,
    }
    if got.unlabelled:
        current_reporter().warning("moss-diar-unlabelled", f"{got.unlabelled} 行没有落进任何一段，说话人记作未知",
                                   impact="这些行没有说话人")
    kept = {"rows": lines, "parts": got.parts, "voice_merges": [list(m) for m in got.merges],
            "labels": [{"row": i, "speaker": s, "margin": m, "part": p,
                        **({"voice": got.voice[i]} if i in got.voice else {})}
                       for i, (s, m, p) in enumerate(zip(got.speakers, got.margins, got.kept))]}
    _write_record(diar_record, kept)
    marked = [dict(line, _row=i, **({joint_lines.SPEAKER_VOICE: {"tier": "low", "alternative": got.voice[i]}}
                                    if i in got.voice and i not in got.splits else {}))
              for i, line in enumerate(lines)]
    split, speakers, margins = joint_lines.split_rows(marked, got.speakers, got.margins, got.splits)
    splits = [[i, k, got.speakers[i], back] for i, (k, back) in sorted(got.splits.items())]
    record["row_splits"] = len(splits)
    out = joint_lines.relabelled(split, speakers, margins, duration=duration)
    before = out
    out, root, aab = joint_lines.root_relabels(before, lambda k: got.alternatives(before[k]["_row"]),
                                               duration=duration)
    fixes = {name: [[before[k]["_row"], before[k][joint_lines.LINE_SPEAKER], label] for k, label in sorted(done.items())]
             for name, done in (("root_relabels", root), ("aab_relabels", aab))}
    record.update({name: len(done) for name, done in fixes.items()})
    merges: list[list[int]] = []
    if options.overlap_cue:
        order = [line["_row"] for line in out]
        out, joined = joint_lines.overlap_cues(out, params=options.params)
        merges = [[order[k] for k in ids] for ids in joined]
    record["overlap_cues"] = len(merges)
    for line in out:
        line.pop("_row", None)
    _write_record(diar_record, {**kept, "row_splits": splits, **fixes, "overlap_cues": merges})
    return out, record


def _write_record(path: Path | None, data: dict) -> None:
    if path is None:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    write_atomic(path, json.dumps(data, ensure_ascii=False, indent=1))
