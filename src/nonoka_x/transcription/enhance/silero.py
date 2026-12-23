"""The Silero VAD model the cloud engines' gates and MOSS Pro's unit timing read, one pass at a time.

Copied from FineSub `finesub/speech/preprocessing/silero_ghost.py` (v0.7.0 @ 7123055), `silero_model` and
`silero_exclusive` only and unchanged (WP1). The model is the one the `silero_vad` package ships, loaded through
a file object (`native_paths.load_torchscript`). Inside FineSub this lock was shared with the local VAD's Silero
assist; here only the cloud engines take it. Nonoka maintains this copy; FineSub's original is left as it is.
"""

from __future__ import annotations

import contextlib
import copy
import threading

import numpy as np
import torch

from .native_paths import load_torchscript

_MODEL = None
_LOCK = threading.RLock()


def silero_model():
    """The Silero VAD TorchScript model, loaded once per process."""
    global _MODEL
    if _MODEL is not None:  # loaded: no need to wait out a cloud task's exclusive pass
        return _MODEL
    with _LOCK:
        if _MODEL is None:
            # silero_vad/model.py calls torch.set_num_threads(1) at import time.
            # That is a process-global setting and it never restores it, so every
            # later torch op in this run would be single-threaded.
            # Importing anything under `silero_vad` runs its package __init__,
            # which imports that module.
            threads = torch.get_num_threads()
            try:
                from importlib import resources

                # Located the way `load_silero_vad()` locates it, but loaded
                # through a file object: its own loader hands the path string to
                # libtorch, which misreads non-ASCII paths (see native_paths).
                archive = resources.files("silero_vad.data").joinpath("silero_vad.jit")
                with resources.as_file(archive) as path:
                    _MODEL = load_torchscript(path, map_location="cpu").eval()
            finally:
                torch.set_num_threads(threads)
        return _MODEL


@contextlib.contextmanager
def silero_exclusive():
    """The shared model for one stateful pass over it (`reset_states`, calls, `reset_states`), one caller at
    a time: cloud-ASR items of a batch run side by side on the network lane (`scheduler`)."""
    with _LOCK:
        yield silero_model()


SILERO_HOP = 512  # samples; silero's native frame step at 16 kHz
SILERO_CONTEXT = 64  # samples of the previous frame silero prepends to each one
SILERO_CHUNK_FRAMES = 8192  # extractor batch; result is chunk-size independent


class SileroProbStream:
    """Vectorized silero speech probability, sequential over the audio.

    The shipped JIT model is STFT -> 4 conv blocks -> LSTMCell(128) ->
    conv+sigmoid, and only the LSTMCell carries state between frames. So the
    frame-independent half runs as one batch over many frames, and the cell's
    four weight tensors drive a full-sequence ``nn.LSTM`` -- the same recurrence,
    one call instead of one call per 32 ms. Against the per-frame loop that is
    ~21x on CPU with a max probability difference of 1.4e-05.

    ``feed`` may be called repeatedly to score a long file piece by piece. Each
    call carries the LSTM state, the trailing SILERO_CONTEXT samples and any
    sub-hop remainder forward, which makes the concatenated result identical to
    scoring the whole file at once (measured 4.7e-10 over 60 minutes) whatever
    the piece boundaries are. Scoring pieces *independently*, with a fresh state
    per piece, is a different -- and materially worse -- signal; that is what
    this class exists to avoid.

    A remainder shorter than SILERO_HOP at the very end of the audio is dropped,
    as the per-frame loop also dropped the file's tail. Pieces that are whole
    multiples of SILERO_HOP (as the streaming blocks are) avoid one buffer copy.
    """

    def __init__(self, device: str = "cpu", chunk_frames: int = SILERO_CHUNK_FRAMES):
        # deepcopy: .to(device) on the JIT submodules mutates them in place, and
        # _MODEL is a process-global cache. Without autograd: copied with it on,
        # the LSTM cell's parameters come out as clones with a grad_fn, and .to()
        # then reads their .grad, which torch warns about on stderr.
        with torch.no_grad():
            inner = copy.deepcopy(silero_model()._model)
        inner = inner.to(device).eval()
        self._stft = inner.stft
        self._encoder = inner.encoder
        self._head = inner.decoder.decoder
        cell = inner.decoder.rnn.state_dict()
        self._lstm = torch.nn.LSTM(128, 128).to(device).eval()
        with torch.no_grad():
            self._lstm.weight_ih_l0.copy_(cell["weight_ih"])
            self._lstm.weight_hh_l0.copy_(cell["weight_hh"])
            self._lstm.bias_ih_l0.copy_(cell["bias_ih"])
            self._lstm.bias_hh_l0.copy_(cell["bias_hh"])
        self._device = device
        self._chunk = max(1, int(chunk_frames))
        self.reset()

    def reset(self) -> None:
        """Start a new stream: zero LSTM state and zero context, as silero's own
        ``reset_states`` does."""
        self._state: tuple[torch.Tensor, torch.Tensor] | None = None
        self._ctx = torch.zeros(SILERO_CONTEXT)
        self._pending = torch.zeros(0)

    @torch.no_grad()
    def feed(self, wav: torch.Tensor) -> np.ndarray:
        flat = wav.reshape(-1)
        if self._pending.numel():
            flat = torch.cat([self._pending, flat])
        n = (flat.numel() // SILERO_HOP) * SILERO_HOP
        if n <= 0:
            self._pending = flat.clone()
            return np.zeros(0, dtype=np.float32)

        head = self._ctx
        n_frames = n // SILERO_HOP
        parts: list[torch.Tensor] = []
        with contextlib.nullcontext():
            for i in range(0, n_frames, self._chunk):
                lo = i * SILERO_HOP
                hi = min(i + self._chunk, n_frames) * SILERO_HOP
                # Every frame is [SILERO_CONTEXT previous | SILERO_HOP new];
                # only a piece's first chunk has no previous samples on hand.
                piece = (
                    torch.cat([head, flat[:hi]])
                    if lo == 0
                    else flat[lo - SILERO_CONTEXT : hi]
                )
                frames = piece.unfold(0, SILERO_HOP + SILERO_CONTEXT, SILERO_HOP)
                frames = frames.contiguous().to(self._device)
                feats = self._encoder(self._stft(frames)).squeeze(-1).unsqueeze(1)
                hidden, self._state = self._lstm(feats, self._state)
                probs = self._head(hidden.permute(1, 2, 0))
                parts.append(probs.reshape(-1).float().cpu())

        self._ctx = flat[n - SILERO_CONTEXT : n].clone()
        self._pending = flat[n:].clone()
        return torch.cat(parts).numpy()
