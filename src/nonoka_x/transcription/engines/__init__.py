"""The transcription engines. This package imports none of its modules: each is imported where it is used.

- `finesub`: FineSub's recognition chain (WP4a).
- `mai2` (MAI-Transcribe-2.5, with `fish` and `mask_fill`), `gemini` (Gemini Transcribe 1), `moss_pro` (MOSS Pro),
  `scribe` (ElevenLabs Scribe v3), `qwen` (Qwen-Audio 3.1 ASR, with `langfix`): the cloud API engines Nonoka
  maintains (WP3), each a backend moved out of FineSub's `speech/joint/` (WP1) plus its `TranscriptionEngine`;
  what they share is `cloud.py`. They run in the Python environment layer where it is installed (their repairs
  need numpy, torch and the models), else in the launcher without those repairs.
- `moss_local`: local MOSS (MOSS 0.9B), an engine of the Python environment layer; the same package has
  `moss-diarization-aligner`, local MOSS choosing only the speakers of a word backend's lines.

All of them follow FineSub 0.9.0's `speech/joint/`; the stage that runs a backend, builds its lines and writes
`transcript.json` is `..joint`.

Each backend turns the source audio into a `units.Transcript` -- the provider's words (or, for MOSS and Qwen, its
segments) grouped into speaker turns in the order the provider emitted them. The cloud ones cache every call's
raw answer in the task's cache directory (`cache.CallCache`), so a rerun spends no quota; local MOSS caches
nothing. What happens to the turns after that (line building, timing, overlap rules) is `lines.py`.

What each provider does and why it is wired this way: FineSub's `docs/joint-asr.md`.
"""

from __future__ import annotations

#: The backends' names: their cache directories (`<cache>/<name>/`) and their ledger rows (`keys.KeyLedger`).
MAI2 = "mai2"
GEMINI_TRANSCRIBE = "gemini-transcribe"
MOSS_PRO = "moss-pro"
MOSS_LOCAL = "moss-local"
SCRIBE = "scribe"
QWEN = "qwen-asr"
MOSS_DIAR_ALIGNER = "moss-diarization-aligner"

BACKENDS = (MAI2, GEMINI_TRANSCRIBE, MOSS_PRO, MOSS_LOCAL, SCRIBE, QWEN, MOSS_DIAR_ALIGNER)
#: Where `moss-diarization-aligner` takes its lines from: the word backends.
ROWS_BACKENDS = (MAI2, SCRIBE, GEMINI_TRANSCRIBE)
#: Backends whose answers are checked against the task's language (`wrongscript`): what the fallback applies to.
SCRIPT_CHECKED = (MOSS_PRO, QWEN)
#: What the fallback may name (`..fallback`): the word backends.
FALLBACK_BACKENDS = ROWS_BACKENDS
#: Backends computing on this machine's GPU.
GPU_BACKENDS = (MOSS_LOCAL, MOSS_DIAR_ALIGNER)
#: Backends running local MOSS: they need its card (checked before anything is spent) and take GPU_LOCK.
LOCAL_MOSS_BACKENDS = (MOSS_LOCAL, MOSS_DIAR_ALIGNER)
#: Backends whose transcript comes in segments (segment times, one speaker each, overlapping across speakers):
#: their units are timed by Silero (S5b) or the forced aligner (S6b), and each turn is split on its own. Qwen's
#: sentences are taken as segments (its words abut, so its sentence edges are the times it gets right).
SEGMENT_BACKENDS = (MOSS_PRO, MOSS_LOCAL, QWEN)
#: The short names follow the provider's current model. `moss` is MOSS Pro.
ALIASES = {"gemini": GEMINI_TRANSCRIBE, "moss": MOSS_PRO, "qwen": QWEN}


def resolve_backend(name: str) -> str:
    """The full backend name for an option value (aliases resolved); metadata records this."""

    value = name.strip().lower()
    value = ALIASES.get(value, value)
    if value not in BACKENDS:
        raise ValueError(f"unknown ASR backend {name!r}; choose one of {', '.join((*BACKENDS, *ALIASES))}")
    return value


class JointAsrError(RuntimeError):
    """Local MOSS cannot run as asked (no suitable card, no model, no usable transformers)."""


class EngineCrashed(JointAsrError):
    """The layer's process ended without an answer (`child`): a native crash, or killed for memory."""
