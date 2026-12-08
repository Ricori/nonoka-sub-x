"""`nonoka_x.model_install`: the model ids and model presence in a model layer (WP-E3)."""

from __future__ import annotations

from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from nonoka_x.model_install import (  # noqa: E402
    DIARIZATION_MODEL_IDS,
    INSTALLABLE_MODEL_IDS,
    PIPELINE_MODEL_IDS,
    missing_managed_models,
    model_files,
)
from nonoka_x.runtime import layer_manifest as lm  # noqa: E402
from nonoka_x.runtime import manifests  # noqa: E402


def _lay_out(root: Path, model_id: str, *, skip: str | None = None, short: str | None = None) -> None:
    for name, size in model_files(model_id):
        if name == skip:
            continue
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "wb") as handle:
            handle.truncate((size or 1) - (1 if name == short else 0))


def test_the_model_layer_holds_exactly_the_installable_models():
    assert set(INSTALLABLE_MODEL_IDS) == set(lm.MODEL_LAYER_IDS)
    assert set(PIPELINE_MODEL_IDS).isdisjoint(DIARIZATION_MODEL_IDS)
    for model_id in INSTALLABLE_MODEL_IDS:
        assert model_id in manifests.model_manifest()["models"]


def test_model_files_follow_the_layout_the_engine_reads():
    separator = model_files("separator")
    assert all(name.startswith("audio-separator/") for name, _size in separator)
    whisper = model_files("whisper")
    entry = manifests.model_manifest()["models"]["whisper"]
    expected = f"huggingface/hub/models--{entry['repo'].replace('/', '--')}/snapshots/{entry['revision']}/"
    assert all(name.startswith(expected) for name, _size in whisper)


def test_presence_is_by_pinned_files_and_sizes(tmp_path):
    for model_id in INSTALLABLE_MODEL_IDS:
        _lay_out(tmp_path, model_id)
    assert missing_managed_models(tmp_path, INSTALLABLE_MODEL_IDS) == ()

    first = model_files("whisper")[0][0]
    (tmp_path / first).unlink()
    separator = model_files("separator")[0][0]
    with open(tmp_path / separator, "r+b") as handle:
        handle.truncate(1)
    assert missing_managed_models(tmp_path, INSTALLABLE_MODEL_IDS) == ("separator", "whisper")
    assert missing_managed_models(tmp_path, DIARIZATION_MODEL_IDS) == ()


def test_an_unknown_model_id_counts_as_missing(tmp_path):
    assert missing_managed_models(tmp_path, ("no-such-model",)) == ("no-such-model",)
