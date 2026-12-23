"""What the speaker judge reads of FineSub's joint ASR (local change 0014).

`speech/joint/` moved to Nonoka (0010); the judge only needs the label constant and the voice
comparison's reader, kept here so its files stay upstream's.
"""

from __future__ import annotations

LOCAL = "local"
MAI2 = "mai2"
GEMINI_TRANSCRIBE = "gemini-transcribe"
QWEN = "qwen-asr"
#: Upstream dropped it in 0.8.0; tasks Nonoka made with it stay readable.
GEMINI_35T = "gemini-35t"
MOSS_PRO = "moss-pro"
MOSS_LOCAL = "moss-local"
SCRIBE = "scribe"
MOSS_DIAR_ALIGNER = "moss-diarization-aligner"
