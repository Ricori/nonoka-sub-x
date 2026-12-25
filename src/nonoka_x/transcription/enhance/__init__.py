"""The cloud engines' optional repairs that need the Python environment layer (torch, models).

Moved out of FineSub's `speech/joint/` (WP1; plan 2.2, third group, and 4.1 item 6):

- `silero`: the Silero VAD model, one stateful pass at a time (copied from FineSub's `silero_ghost`);
- `moss_timing`: unit times inside a segment from Silero's frame probabilities (S5b/S6b);
- `retime`: Gemini's words timed turn by turn, and its collapsed stretches moved back into their holes;
- `relink` with `voiceprint`: speakers merged and matched by voice (WeSpeaker + PLDA);
- `sbd`: the sentence-boundary model that tells the line splitter where a sentence ends (ONNX);
- `aligner` with `whisper_align` and `fw_refine`: Qwen3-ForcedAligner unit times (S6b), Whisper re-timing the
  boundaries it is unsure of on a GPU;
- `singing` with `dfsmn`: where the source is sung (FireRedVAD's audio-event model), for the songs a backend misses;
- `live`: Gemini Live, Gemini Transcribe's repair (a WebSocket);
- `gpu_stage_gate`, `thread_budget`, `resources`: who is on the card, and what each may use;
- `device`: the few device helpers they need (copied from FineSub's `speech/runtime/device.py`).

Nothing here is imported by this package: each module is imported where it is used, after `unavailable(feature)`
said it can run. Importing `nonoka_x.transcription.enhance` itself needs the standard library only.

Models come from Nonoka's model manifest through the `nonoka_x.runtime` facade (`model_dir`); nothing here
downloads one. A model that is not installed makes its repair unavailable, and the engine goes without it.
"""

from __future__ import annotations

import importlib.util
import threading
from pathlib import Path

#: One joint model computing on the GPU at a time: the forced aligner and local MOSS. ⚠ Take it before Silero's
#: lock (`silero.silero_exclusive`), never inside it: local MOSS runs Silero while holding this one.
GPU_LOCK = threading.Lock()

#: The Python modules each repair needs. All of them are in the Python environment layer, none in the launcher.
FEATURES: dict[str, tuple[str, ...]] = {
    "silero": ("numpy", "torch", "silero_vad"),
    "moss-timing": ("numpy", "torch", "silero_vad"),
    "voiceprint": ("numpy", "torch", "torchaudio", "scipy"),
    "sbd": ("numpy", "onnx", "onnxruntime", "sentencepiece"),
    "aligner": ("numpy", "torch", "transformers"),
    "whisper": ("numpy", "torch", "scipy", "faster_whisper"),
    "singing": ("numpy", "torch", "torchaudio"),
    "live": ("websocket",),
}

#: The models each repair needs, by model-manifest id (`nonoka_x.runtime.RuntimeManager.model_dir`). `sbd`,
#: `aligner` and `singing` come with the optional `models-joint` layer.
MODELS: dict[str, tuple[str, ...]] = {
    "voiceprint": ("speaker-embedding",),
    "sbd": ("sentence-boundary",),
    "aligner": ("qwen-aligner",),
    "whisper": ("whisper",),
    "singing": ("fireredvad-aed",),
}

#: What a transcript goes without when a repair cannot run, for the task log and the engine cards.
LABELS: dict[str, str] = {
    "sbd": "断句模型（断句更自然）",
    "aligner": "强制对齐（逐字时间更准）",
    "singing": "唱歌检测（补回漏掉的歌）",
    "voiceprint": "声纹（认出前后是同一个人）",
    "silero": "人声检测（补回漏掉的话）",
    "live": "Gemini Live 修补",
    "whisper": "Whisper 修切点",
}


def missing_modules(*modules: str) -> list[str]:
    """Those of `modules` this interpreter cannot import (found without importing them)."""

    out = []
    for name in modules:
        try:
            found = importlib.util.find_spec(name) is not None
        except (ImportError, ValueError):
            found = False
        if not found:
            out.append(name)
    return out


def layer_available() -> bool:
    """Whether this interpreter has the Python environment layer: every module any repair needs."""

    return not missing_modules(*sorted({m for modules in FEATURES.values() for m in modules}))


def unavailable(feature: str) -> str | None:
    """Why `feature` (a key of `FEATURES`) cannot run here, or None when it can. The one judgement every engine
    asks before it imports a module of this package; the reason goes into the task log."""

    if feature not in FEATURES:
        raise KeyError(f"unknown enhancement {feature!r}; known: {', '.join(FEATURES)}")
    missing = missing_modules(*FEATURES[feature])
    if missing:
        return f"Python 环境层不可用（缺 {', '.join(missing)}）"
    for model_id in MODELS.get(feature, ()):
        if model_dir(model_id) is None:
            return f"模型 {model_id} 没有安装"
    return None


def model_dir(model_id: str) -> Path | None:
    """The installed files of `model_id`, from the runtime the engine handed over (`audio.use_runtime`)."""

    from nonoka_x.transcription import audio

    manager = audio.current_runtime()
    return None if manager is None else manager.model_dir(model_id)


__all__ = ["FEATURES", "GPU_LOCK", "LABELS", "MODELS", "layer_available", "missing_modules", "model_dir", "unavailable"]
