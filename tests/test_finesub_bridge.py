"""What FineSub is handed, derived in each engine package's process from its launch context (WP-R5, WP-P1).

The derivation moved from the core (`nonoka_x.finesub_bridge`) into the
packages: each package's `__main__.apply_context`, built on its own copy of
`bridge`. Every key here is a fake. The assertions that matter most: keys
reach the engine as process variables and never as a file (D3); each half
derives what it reads; the derived `finesub.toml` and `model_catalog.toml` are
the texts the settings page used to write (the quality gate's environment
baseline holds them byte for byte); and a run directory lives exactly as long
as its process.

The contexts are applied in a child interpreter with nothing on its path but
the package's own roots, as the package's process applies them.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import textwrap
import tomllib

import pytest

ROOT = Path(__file__).resolve().parents[1]

from finesub_correct import bridge  # noqa: E402

from nonoka_x import engine_host  # noqa: E402
from nonoka_x.runtime import layer_manifest  # noqa: E402
from nonoka_x.settings import CORRECTION_SECRET_NAMES, KEY_SPECS, TRANSCRIPTION_SECRET_NAMES  # noqa: E402

PACKAGES = engine_host.discover(ROOT / "engines")
TRANSCRIBE, CORRECT = PACKAGES["finesub-transcribe"], PACKAGES["finesub-correct"]
FILE_VARIABLES = ("FINESUB_CONFIG_FILE", "FINESUB_MODEL_CATALOG", "FINESUB_ENV_FILE")

#: Applies a launch context the way the package's process does, then says what it has.
_APPLY = textwrap.dedent(
    """
    import importlib, json, os, sys
    from pathlib import Path

    entry, context, reads = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
    importlib.import_module(entry + ".__main__").apply_context(context, None)
    out = {"environment": dict(os.environ), "files": {}}
    run = Path((context.get("paths") or {}).get("run") or ".")
    if run.is_dir():
        out["files"] = {path.name: path.read_text(encoding="utf-8") for path in sorted(run.iterdir()) if path.name != "owner.lock"}
    if reads:
        try:
            from finesub import api_keys
        except ImportError:
            # The transcription package reads no key through FineSub's key layer (it
            # does not carry it): what it has is its environment, which the Hugging
            # Face libraries read `HF_TOKEN` from.
            out["keys"] = {name: [[name, os.environ[name]]] if os.environ.get(name) else [] for name in reads}
        else:
            from finesub.llm import llm_runtime

            dotenv = api_keys.read_dotenv()
            out["keys"] = {name: [[entry.name, entry.key] for entry in api_keys.key_entries(name, dotenv)] for name in reads}
            out["gemini"] = llm_runtime.gemini_api_base(dotenv)
    print(json.dumps(out, ensure_ascii=False))
    """
)


def apply(package, context: dict, *, inherited: dict | None = None, reads=()) -> dict:
    environment = {
        name: value for name, value in os.environ.items()
        if not name.upper().startswith("FINESUB_") and name.upper() not in {"PYTHONPATH"}
    }
    environment.update(inherited or {})
    environment["PYTHONPATH"] = os.pathsep.join(str(path) for path in package.paths)
    environment["PYTHONIOENCODING"] = "utf-8"
    completed = subprocess.run(
        [sys.executable, "-c", _APPLY, package.entry, json.dumps(context, ensure_ascii=False), json.dumps(list(reads))],
        capture_output=True, text=True, encoding="utf-8", env=environment, timeout=120,
    )
    assert completed.returncode == 0, completed.stderr
    return json.loads(completed.stdout.strip().splitlines()[-1])


def _transcription(tmp_path: Path, **overrides) -> dict:
    context = {
        "schema": 1,
        "package_id": TRANSCRIBE.id,
        "paths": {"run": str(tmp_path / "t-run"), "state_file": str(tmp_path / "state"),
                  "knowledge_root": str(tmp_path / "knowledge")},
        "runtime": {"models": str(tmp_path / "models"), "cache": str(tmp_path / "cache" / TRANSCRIBE.id)},
        "secrets": {},
        "llm": {},
    }
    context.update(overrides)
    return context


def _correction(tmp_path: Path, *, llm: dict | None = None, secrets: dict | None = None) -> dict:
    return {
        "schema": 1,
        "package_id": CORRECT.id,
        "paths": {
            "run": str(tmp_path / "c-run"),
            "state_file": str(tmp_path / "state"),
            "knowledge_root": str(tmp_path / "knowledge"),
        },
        "secrets": secrets or {},
        "llm": llm or {},
    }


# -- the two halves -----------------------------------------------------------------------------------------------


def test_the_transcription_half_gets_the_model_layer(tmp_path):
    seen = apply(TRANSCRIBE, _transcription(tmp_path, secrets={"HF_TOKEN": "hf_fake-aaaa"}))
    environment = seen["environment"]
    models = tmp_path / "models"
    assert environment["FINESUB_MODEL_DIR"] == str(models)
    assert environment["HF_HOME"] == str(models / layer_manifest.HF_HOME_DIR)
    assert environment["TORCH_HOME"] == str(models / "torch")
    assert environment["FINESUB_SEPARATOR_ACCEL"] == environment["FINESUB_REFEREE_ACCEL"] == "0"
    assert environment["NUMBA_CACHE_DIR"] == str(tmp_path / "cache" / TRANSCRIBE.id / "numba")
    assert environment["HF_TOKEN"] == "hf_fake-aaaa"
    assert environment["FINESUB_CHECKOUT_DATA"] == "0" and environment["FINESUB_ENV_PROTECT"] == "0"
    for name in FILE_VARIABLES:
        assert Path(environment[name]).parent == tmp_path / "t-run"
    # Its preparation reads the route presets and the knowledge base's location,
    # as it did in the worker that ran both halves; nothing more of the correction's.
    assert sorted(seen["files"]) == ["model_catalog.toml"]
    assert environment["FINESUB_KNOWLEDGE_ROOT"] == str(tmp_path / "knowledge")
    assert "OPENAI_COMPAT_API_KEY" not in environment


def test_the_transcription_half_has_no_token_unless_one_was_set(tmp_path):
    environment = apply(TRANSCRIBE, _transcription(tmp_path, secrets={"HF_TOKEN": ""}))["environment"]
    assert "HF_TOKEN" not in environment


def test_the_correction_half_writes_its_files_and_keeps_keys_off_disk(tmp_path):
    llm = {
        "endpoints": [{
            "provider": "openai-compat",
            "model": "fake-model",
            "row": {"provider_tier": "NONOKA_OPENAI_COMPAT", "base_url": "http://127.0.0.1:9/v1", "key_env": "OPENAI_COMPAT_API_KEY"},
        }],
        "routes": {"default": {"provider": "openai-compat", "model": "fake-model"}, "correction": {"provider": "", "model": ""}},
        "pins": [{"group": "default", "provider": "openai-compat", "model": "fake-model", "kind": "http"}],
        "gemini_base_url": "https://gemini.example.test/v1beta",
    }
    keys = {"OPENAI_COMPAT_API_KEY": "label:fake-compat-bbbb", "EXA_KEYS": "fake-exa-cccc"}
    seen = apply(CORRECT, _correction(tmp_path, llm=llm, secrets=keys))
    environment, files = seen["environment"], seen["files"]

    run = tmp_path / "c-run"
    target = bridge.custom_target("openai-compat", "fake-model")
    assert files["model_catalog.toml"] == (
        bridge.CATALOG_HEADER
        + f'\n[models."{target}"]\nprovider_tier = "NONOKA_OPENAI_COMPAT"\nbase_url = "http://127.0.0.1:9/v1"\n'
        'key_env = "OPENAI_COMPAT_API_KEY"\n'
    )
    assert files["finesub.toml"] == (
        '[nonoka_models]\ndefault_provider = "openai-compat"\ndefault_model = "fake-model"\n'
        f'\n[llm.preferred_targets]\ndefault = "{target}"\n'
    )
    assert files[".env"] == "GEMINI_BASE_URL=https://gemini.example.test/v1beta\n"
    assert {name: environment[name] for name in keys} == keys
    for text in files.values():
        assert "fake-compat" not in text and "fake-exa" not in text
    assert environment["FINESUB_ENV_PROTECT"] == "0"
    assert environment["FINESUB_KNOWLEDGE_ROOT"] == str(tmp_path / "knowledge")
    assert environment["FINESUB_STATE_FILE"] == str(tmp_path / "state")
    for name in FILE_VARIABLES:
        assert Path(environment[name]).parent == run
    # The transcription half's own variables are not its business.
    assert "FINESUB_MODEL_DIR" not in environment and "NUMBA_CACHE_DIR" not in environment


def test_nothing_configured_leaves_only_the_catalog_header(tmp_path):
    seen = apply(CORRECT, _correction(tmp_path))
    assert sorted(seen["files"]) == ["model_catalog.toml"]
    assert seen["files"]["model_catalog.toml"] == bridge.CATALOG_HEADER


def test_a_pin_on_an_endpoint_without_a_row_falls_back(tmp_path):
    llm = {"routes": {}, "pins": [{"group": "default", "provider": "openai-compat", "model": "gone", "kind": "http"}]}
    assert "finesub.toml" not in apply(CORRECT, _correction(tmp_path, llm=llm))["files"]


def test_a_local_agent_pin_resolves_only_the_offered_models():
    from nonoka_x.settings import LOCAL_AGENT_OVERLAY_MODELS, LOCAL_AGENT_PROVIDERS

    spec = LOCAL_AGENT_PROVIDERS["local-codex"]
    targets = dict((fact.api_model_id, target) for fact, target in bridge.local_agent_targets(spec["tier"]))
    packaged_model = next(model for model in spec["models"] if model in targets)
    pin = {"group": "default", "provider": "local-codex", "model": packaged_model, "kind": "local_agent",
           "tier": spec["tier"], "offered": list(spec["models"])}
    assert bridge._pin_target(pin, set()) == targets[packaged_model]
    assert bridge._pin_target({**pin, "offered": []}, set()) is None

    overlay_model, (overlay_target, _row) = next(iter(LOCAL_AGENT_OVERLAY_MODELS["local-codex"].items()))
    overlay_pin = {
        "group": "default", "provider": "local-codex", "model": overlay_model, "kind": "local_agent",
        "tier": spec["tier"], "offered": list(spec["models"]), "target": overlay_target,
    }
    assert bridge._pin_target(overlay_pin, {overlay_target}) == overlay_target
    assert bridge._pin_target(overlay_pin, set()) is None
    assert bridge._pin_target({**overlay_pin, "offered": []}, {overlay_target}) is None

    from nonoka_x.settings import GEMINI_OVERLAY_MODELS

    gemini_model, (gemini_target, _row) = next(iter(GEMINI_OVERLAY_MODELS["gemini-paid"].items()))
    gemini_pin = {
        "group": "default", "provider": "gemini-paid", "model": gemini_model, "kind": "gemini",
        "tier": "GEMINI_PAID", "target": gemini_target,
    }
    assert bridge._pin_target(gemini_pin, {gemini_target}) == gemini_target
    assert bridge._pin_target(gemini_pin, set()) is None


def test_inherited_finesub_variables_do_not_reach_an_engine(tmp_path):
    inherited = {"FINESUB_SEPARATOR_ACCEL": "1", "FINESUB_TASK_STRATEGY": "x", "FINESUBX": "kept"}
    environment = apply(CORRECT, _correction(tmp_path), inherited=inherited)["environment"]
    assert "FINESUB_TASK_STRATEGY" not in environment and "FINESUB_SEPARATOR_ACCEL" not in environment
    assert environment["FINESUBX"] == "kept"


#: Rewrites an SRT in place (FineSub's locked code) while a reader holds it open for `sys.argv[3]` seconds.
_HELD_SRT = textwrap.dedent(
    r"""
    import importlib, sys, threading
    from pathlib import Path

    importlib.import_module(sys.argv[1] + ".__main__").apply_context({"paths": {"run": sys.argv[4]}}, None)
    from finesub.subtitles.postprocess import postprocess_srt_file

    path = Path(sys.argv[2])
    path.write_text("1\n00:00:01,000 --> 00:00:02,000\nおはよう\n", encoding="utf-8")
    reader = open(path, "rb")
    threading.Timer(float(sys.argv[3]), reader.close).start()
    postprocess_srt_file(path, validate=False)
    """
)


@pytest.mark.skipif(os.name != "nt", reason="only Windows denies a rename onto an open file")
@pytest.mark.parametrize("package", [TRANSCRIBE, CORRECT], ids=lambda package: package.entry)
@pytest.mark.parametrize(("held", "succeeds"), [(0.5, True), (4.0, False)])
def test_a_subtitle_rewrite_waits_out_a_brief_reader(tmp_path, package, held, succeeds):
    path, run = tmp_path / "raw.srt", tmp_path / "run"
    run.mkdir()
    environment = {**os.environ, "PYTHONPATH": os.pathsep.join(str(root) for root in package.paths),
                   "PYTHONIOENCODING": "utf-8"}
    completed = subprocess.run([sys.executable, "-c", _HELD_SRT, package.entry, str(path), str(held), str(run)],
                               env=environment, capture_output=True, text=True, encoding="utf-8", timeout=60)

    assert (completed.returncode == 0) is succeeds, completed.stderr
    assert succeeds or "PermissionError" in completed.stderr
    assert "おはよう" in path.read_text(encoding="utf-8")


def test_the_task_knowledge_process_is_reached_through_the_context(tmp_path):
    endpoint = {"address": r"\\.\pipe\x", "family": "AF_PIPE", "authkey": "00", "pid": 1}
    context = {**_correction(tmp_path), "knowledge_endpoint": endpoint}
    environment = apply(CORRECT, context)["environment"]
    assert json.loads(environment["FINESUB_KNOWLEDGE_ENDPOINT"]) == endpoint


def test_the_secret_names_split_between_the_halves():
    assert TRANSCRIPTION_SECRET_NAMES == ("HF_TOKEN",) == TRANSCRIBE.secrets
    assert set(CORRECTION_SECRET_NAMES) == {spec["name"] for spec in KEY_SPECS} - {"HF_TOKEN"} | {"NONOKA_CLOUD_KEY"}
    assert set(CORRECT.secrets) == set(CORRECTION_SECRET_NAMES)


# -- run directories ----------------------------------------------------------------------------------------------


def test_a_run_directory_lives_as_long_as_its_process(tmp_path):
    package = tmp_path / "engines" / CORRECT.id
    with engine_host.EngineRun.claim(package) as run:
        assert run.directory.parent == package / "run"
        assert run.directory.name.startswith(f"{os.getpid()}-")
        (run.directory / "finesub.toml").write_text("x", encoding="utf-8")
        # Live: a sweep leaves it alone.
        assert engine_host.sweep_runs([package]) == []
        assert run.directory.is_dir()
    assert not run.directory.exists()


def test_the_sweep_removes_what_a_dead_owner_left(tmp_path):
    package = tmp_path / "engines" / CORRECT.id
    unlocked = package / "run" / "111-aaaaaaaaaaaa"
    unlocked.mkdir(parents=True)
    (unlocked / engine_host.OWNER_LOCK_NAME).write_bytes(b"")
    (unlocked / "finesub.toml").write_text("x", encoding="utf-8")
    never_locked = package / "run" / "222-bbbbbbbbbbbb"
    never_locked.mkdir()
    # Held by another process that is still running.
    held = package / "run" / "333-cccccccccccc"
    held.mkdir()
    holder = subprocess.Popen(
        [sys.executable, "-c",
         "import sys, time; sys.path.insert(0, sys.argv[1]);"
         "from pathlib import Path; from nonoka_x.runtime import fsops;"
         "lock = fsops.holding_lock(Path(sys.argv[2]), timeout=5); lock.__enter__(); print('held', flush=True); time.sleep(60)",
         str(ROOT / "src"), str(held / engine_host.OWNER_LOCK_NAME)],
        stdout=subprocess.PIPE, text=True,
    )
    try:
        assert holder.stdout.readline().strip() == "held"
        removed = engine_host.sweep_runs([package, tmp_path / "engines" / "missing"])
        assert sorted(removed) == sorted([unlocked, never_locked])
        assert held.is_dir()
    finally:
        holder.kill()
        holder.wait()
    assert engine_host.sweep_runs([package]) == [held]


def test_derive_llm_files_serializes_nested_search_request_tables(tmp_path):
    llm = {
        "endpoints": [
            {
                "provider": "deepseek",
                "model": "deepseek-flash",
                "row": {
                    "provider_tier": "NONOKA_DEEPSEEK",
                    "provider_kind": "openai_compat",
                    "base_url": "https://api.deepseek.com",
                    "key_env": "DEEPSEEK_API_KEY",
                    "display_name": "DeepSeek-V4.1-Flash",
                    "api_model_id": "deepseek-flash",
                    "max_input_tokens": 1_000_000,
                    "max_output_tokens": 384_000,
                    "supports_audio": False,
                    "supports_video": False,
                    "supports_native_search": True,
                    "thinking": ["max", "high", "low"],
                    "token_scale": 1.15,
                    "capability": 70,
                    "search_request": {"tools": [{"type": "deepseek_web_search"}]},
                },
            },
            {
                "provider": "aliyun-bailian",
                "model": "qwen4-max",
                "row": {
                    "provider_tier": "NONOKA_DASHSCOPE",
                    "provider_kind": "openai_compat",
                    "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                    "key_env": "DASHSCOPE_API_KEY",
                    "display_name": "Qwen4-Max",
                    "api_model_id": "qwen4-max",
                    "max_input_tokens": 1_000_000,
                    "max_output_tokens": 262_144,
                    "supports_audio": False,
                    "supports_video": False,
                    "supports_native_search": True,
                    "thinking": ["xhigh", "high", "low"],
                    "token_scale": 1.15,
                    "capability": 85,
                    "search_request": {"enable_search": True},
                },
            },
        ],
        "routes": {},
        "pins": [],
    }
    seen = apply(CORRECT, _correction(tmp_path, llm=llm, secrets={"DEEPSEEK_API_KEY": "sk-fake", "DASHSCOPE_API_KEY": "sk-fake"}))
    models = tomllib.loads(seen["files"]["model_catalog.toml"])["models"]
    assert models[bridge.custom_target("deepseek", "deepseek-flash")]["search_request"] == {
        "tools": [{"type": "deepseek_web_search"}]
    }
    assert models[bridge.custom_target("aliyun-bailian", "qwen4-max")]["search_request"] == {
        "enable_search": True
    }


@pytest.fixture(autouse=True)
def _engine_caches():
    """The engine caches its config, catalog and routes per process; each in-process test starts and ends clean."""

    from finesub.config import clear_config_cache
    from finesub.llm.routing.model_catalog import default_model_catalog
    from finesub.llm.routing.model_routes import default_model_routes

    resets = (clear_config_cache, default_model_catalog.cache_clear, default_model_routes.cache_clear)
    for reset in resets:
        reset()
    yield
    for reset in resets:
        reset()
