from __future__ import annotations

import os
import sys
import tempfile
import tomllib
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from finesub_correct.bridge import custom_target
from finesub_correct.engine import correction_proofread as _package_proofread

from nonoka_x.settings import CLOUD_PROVIDER_ID, TASK_GROUPS_BY_ROUTE, FineSubSettings, LOCAL_AGENT_PROVIDERS


def correction_proofread(correction: dict) -> str:
    """The correction package's `proofread` for a task's correction block, as its process resolves it."""

    return _package_proofread(correction, CLOUD_PROVIDER_ID)


def install_llm_model_override(request: dict) -> None:
    """The correction package's `begin` for a request: its `llm_model` pin, with the core's route -> group table."""

    from finesub_correct.bridge import install_llm_model_override as install

    install(request.get("llm_model"), TASK_GROUPS_BY_ROUTE)


def _reset_engine_caches() -> None:
    from finesub.config import clear_config_cache
    from finesub.llm.routing.model_catalog import default_model_catalog
    from finesub.llm.routing.model_routes import default_model_routes

    clear_config_cache()
    default_model_catalog.cache_clear()
    default_model_routes.cache_clear()


def _derive(data_dir: str | Path) -> dict[str, str]:
    """Derive what a correction worker would be handed now, and make this process read it.

    The way the correction package's process does (its `apply_context`, over
    the launch context the worker builds from these settings), into one fixed
    run directory, in this process: the engine imported here reads what the
    correction's process would. `FineSubSettingsTests.setUp` restores the
    environment.
    """

    from finesub_correct.__main__ import apply_context

    from nonoka_x.engine_contexts import package_context
    from nonoka_x.engine_host import discover
    from nonoka_x.runtime.paths import NonokaPaths

    data = Path(data_dir).resolve()
    settings = FineSubSettings(data)
    package = discover(ROOT / "engines")["finesub-correct"]
    run = data / "engines" / package.id / "run" / "test"
    apply_context(package_context(package, paths=NonokaPaths.for_roots(data), run=run, settings=settings), None)
    return dict(os.environ)


def _derived(data_dir: str | Path, name: str) -> Path:
    """One file FineSub is handed, derived afresh (`_derive`)."""

    environment = _derive(data_dir)
    return Path(environment["FINESUB_CONFIG_FILE"]).with_name(name)


def _only_row(catalog: str) -> dict:
    """The single table of a generated `model_catalog.toml`."""

    rows = list(tomllib.loads(catalog)["models"].values())
    assert len(rows) == 1, rows
    return rows[0]


def _spec_fields(row: dict) -> tuple:
    return tuple(
        row[key]
        for key in (
            "display_name", "api_model_id", "max_input_tokens", "max_output_tokens",
            "supports_audio", "supports_video", "supports_native_search",
            "thinking", "token_scale", "capability",
        )
    )


@contextmanager
def _windows_agent_search(local_app_data: str):
    # Replacing os.name globally also changes how pathlib parses the real
    # temporary directory on POSIX. Only the settings module needs Windows.
    windows = SimpleNamespace(name="nt", environ={"LOCALAPPDATA": local_app_data})
    with patch("nonoka_x.settings.os", windows), patch("nonoka_x.settings.shutil.which", return_value=None):
        yield


class ModelSpecTests(unittest.TestCase):
    def test_local_qwen_specs_apply_only_to_local_video_routes(self) -> None:
        from nonoka_x.model_specs import normalize_model_id, spec_for

        for model, label, window, output, thinking in (
            ("qwen4-35b-a3b", "Qwen4-35B-A3B", 1_048_576, 131_072, "xhigh,high,low"),
            ("qwen3.8-flash-next", "Qwen3.8-Flash-Next", 262_144, 65_536, "xhigh,medium,low"),
            ("qwen3.5-vl", "Qwen3.5-VL", 262_144, 32_768, "false"),
            ("qwen2.5-vl", "Qwen2.5-VL", 128_000, 32_768, "false"),
        ):
            with self.subTest(model=model):
                spec = spec_for(model, local_video=True)
                self.assertEqual(spec.display_name, label)
                self.assertEqual((spec.max_input_tokens, spec.max_output_tokens), (window, output))
                self.assertEqual(spec.context_window, window)
                self.assertEqual((spec.thinking, spec.token_scale), (thinking, 1.15))
                decorated = f" Qwen/{label}-Q4_K_M:local "
                self.assertEqual(normalize_model_id(decorated), f"{model}-q4_k_m")
                self.assertEqual(spec_for(decorated, local_video=True), spec)

    def test_global_specs_leave_remote_and_text_routes_on_their_original_budgets(self) -> None:
        from nonoka_x.model_specs import UNKNOWN_MODEL_SPEC, spec_for

        for model, label, max_input, max_output in (
            ("qwen4-max-preview", "Qwen4-Max", 1_000_000, 262_144),
            ("qwen4-plus", "Qwen4", 1_000_000, 131_072),
            ("qwen4-35b", "Qwen4", 1_000_000, 131_072),
            ("qwen4-35b-a3b", "Qwen4", 1_000_000, 131_072),
            ("qwen3.8-max", "Qwen3.8-Max", 1_000_000, 131_072),
            ("qwen3.8-flash", "Qwen3.8", 1_000_000, 65_536),
            ("qwen3.8-flash-next", "Qwen3.8", 1_000_000, 65_536),
            ("qwen3.5", "Qwen", 131_072, 16_384),
            ("qwen3.5-vl", "Qwen", 131_072, 16_384),
            ("qwen2.5-instruct", "Qwen", 131_072, 16_384),
            ("qwen2.5-vl", "Qwen", 131_072, 16_384),
        ):
            with self.subTest(model=model):
                spec = spec_for(model)
                self.assertEqual((spec.display_name, spec.max_input_tokens, spec.max_output_tokens),
                                 (label, max_input, max_output))
                self.assertIsNone(spec.context_window)
        self.assertIs(spec_for("vendor/not-qwen3.5-vl"), UNKNOWN_MODEL_SPEC)
        self.assertIs(spec_for("vendor/not-qwen3.5-vl", local_video=True), UNKNOWN_MODEL_SPEC)


class FineSubSettingsTests(unittest.TestCase):
    def setUp(self) -> None:
        # `_derive` points this process at what a worker is handed.
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        # The engine caches config, catalog and routes per process, so a test
        # that pins a route would otherwise answer the next one's questions.
        from finesub.config import clear_config_cache
        from finesub.llm.routing.model_catalog import default_model_catalog
        from finesub.llm.routing.model_routes import default_model_routes

        for reset in (clear_config_cache, default_model_catalog.cache_clear, default_model_routes.cache_clear):
            reset()
            self.addCleanup(reset)

    def test_keys_are_saved_in_finesub_format_but_never_returned(self) -> None:
        previous = os.environ.get("FINESUB_ENV_PROTECT")
        os.environ["FINESUB_ENV_PROTECT"] = "0"
        try:
            with tempfile.TemporaryDirectory() as temporary:
                settings = FineSubSettings(temporary)
                snapshot = settings.update_keys(
                    {
                        "GEMINI_FREE": "primary:gemini-secret",
                        "EXA_KEYS": "exa-secret",
                        "GEMINI_BASE_URL": "https://gemini.example.test/v1beta/",
                    }
                )
                self.assertTrue(snapshot["llmKeyConfigured"])
                self.assertTrue(snapshot["retrievalKeyConfigured"])
                encoded = repr(snapshot)
                self.assertNotIn("gemini-secret", encoded)
                self.assertNotIn("exa-secret", encoded)
                gemini = next(item for item in snapshot["keys"] if item["name"] == "GEMINI_FREE")
                self.assertEqual(gemini["count"], 1)
                self.assertEqual(gemini["masked"][0]["name"], "primary")
                gemini_base_url = next(
                    item for item in snapshot["baseUrls"] if item["name"] == "GEMINI_BASE_URL"
                )
                self.assertEqual(gemini_base_url["value"], "https://gemini.example.test/v1beta")
                self.assertTrue(gemini_base_url["customized"])
                # Keys are handed as variables, never written (D3); the one
                # file carries the Gemini endpoint alone.
                environment = _derive(temporary)
                self.assertEqual(environment["GEMINI_FREE"], "primary:gemini-secret")
                self.assertEqual(environment["EXA_KEYS"], "exa-secret")
                self.assertEqual(
                    Path(environment["FINESUB_ENV_FILE"]).read_text(encoding="utf-8"),
                    "GEMINI_BASE_URL=https://gemini.example.test/v1beta\n",
                )
        finally:
            if previous is None:
                os.environ.pop("FINESUB_ENV_PROTECT", None)
            else:
                os.environ["FINESUB_ENV_PROTECT"] = previous

    def test_unknown_key_name_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(ValueError, "Unknown FineSub key"):
                FineSubSettings(temporary).update_keys({"NOT_A_KEY": "secret"})

    def test_invalid_base_url_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(ValueError, "must be an http"):
                FineSubSettings(temporary).update_keys({"OPENAI_BASE_URL": "not-a-url"})

    def test_openai_compat_video_round_trips_as_a_non_secret_boolean(self) -> None:
        from nonoka_x.config import ConfigStore

        name = "openaiCompatSupportsVideo"
        with tempfile.TemporaryDirectory() as temporary:
            settings = FineSubSettings(temporary)
            self.assertIs(settings.snapshot()[name], False)
            for value in (True, False, True, None):
                with self.subTest(value=value):
                    snapshot = settings.update_keys({name: value})
                    self.assertIs(snapshot[name], value is True)
                    self.assertIs(ConfigStore.open(temporary).snapshot()[name], value is True)
                    self.assertNotIn(name, {item["name"] for item in snapshot["keys"]})
                    self.assertNotIn(name, settings.values())
                    self.assertFalse(settings.secret_store.exists())
                    saved = settings.settings_store.read()
                    if value is None:
                        self.assertEqual(saved, {"schema": 1})
                    else:
                        self.assertIs(saved["llm"][name], value)

    def test_openai_compat_video_rejects_non_booleans_before_writing(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            settings = FineSubSettings(temporary)
            for value in (0, 1, 1.0, "true", "false", "1", "", [], {}):
                with self.subTest(value=value):
                    with self.assertRaisesRegex(ValueError, "openaiCompatSupportsVideo must be a boolean or null"):
                        settings.update_keys({
                            "OPENAI_COMPAT_API_KEY": "stub",
                            "OPENAI_COMPAT_BASE_URL": "http://localhost/v1",
                            "openaiCompatSupportsVideo": value,
                        })
                    self.assertFalse(settings.settings_store.exists())
                    self.assertFalse(settings.secret_store.exists())

    def test_model_routing_writes_custom_catalog_and_task_overrides(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            snapshot = settings.update_keys(
                {
                    "OPENAI_API_KEY": "openai-secret",
                    "OPENAI_BASE_URL": "https://proxy.example/v1",
                    # The research route below points at Gemini, and a
                    # provider without a key cannot be routed to.
                    "GEMINI_FREE": "gemini-secret",
                    "LLM_DEFAULT_PROVIDER": "openai",
                    "LLM_DEFAULT_MODEL": "gpt-custom",
                    "LLM_ROUTE_RESEARCH_PROVIDER": "gemini-free",
                    "LLM_ROUTE_RESEARCH_MODEL": "gemini/gemini-3.6-flash",
                }
            )
            self.assertEqual(
                snapshot["modelRouting"]["defaultRoute"],
                {"provider": "openai", "model": "gpt-custom"},
            )
            catalog = _derived(temporary, "model_catalog.toml").read_text(encoding="utf-8")
            row = _only_row(catalog)
            self.assertEqual(row["provider_kind"], "openai_compat")
            self.assertEqual(row["base_url"], "https://proxy.example/v1")
            self.assertEqual(row["key_env"], "OPENAI_API_KEY")
            self.assertEqual((row["display_name"], row["api_model_id"]), ("gpt-custom", "gpt-custom"))
            config = _derived(temporary, "finesub.toml").read_text(encoding="utf-8")
            self.assertIn("[llm.preferred_targets]", config)
            self.assertIn('default = "nonoka-openai-', config)
            self.assertIn('research = "gemini-free-3_6-flash"', config)

            from finesub.config import clear_config_cache
            from finesub.llm.routing.model_catalog import default_model_catalog
            from finesub.llm.routing.model_routes import default_model_routes

            clear_config_cache()
            default_model_catalog.cache_clear()
            _derive(temporary)
            _reset_engine_caches()
            routes = default_model_routes()
            correction, _ = routes.resolve_binding(
                routes.active_preset_id, "correction-text", "quality"
            )
            correction_mid, _ = routes.resolve_binding(
                routes.active_preset_id, "correction-text", "intermediate"
            )
            correction_eff, _ = routes.resolve_binding(
                routes.active_preset_id, "correction-text", "efficiency"
            )
            research, _ = routes.resolve_binding(
                routes.active_preset_id, "research", "quality"
            )
            self.assertTrue(correction.target_ids[0].startswith("nonoka-openai-"))
            self.assertTrue(correction_mid.target_ids[0].startswith("nonoka-openai-"))
            self.assertTrue(correction_eff.target_ids[0].startswith("nonoka-openai-"))
            self.assertEqual(research.target_ids[0], "gemini-free-3_6-flash")

    def test_named_openai_compatible_providers_have_hidden_fixed_endpoints(self) -> None:
        import json

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            snapshot = settings.snapshot()
            providers = snapshot["modelRouting"]["providers"]
            ids = [item["id"] for item in providers]
            index = ids.index("anthropic") + 1
            self.assertEqual(ids[index:index + 3], ["deepseek", "kimi", "aliyun-bailian"])
            for provider in providers[index:index + 3]:
                self.assertEqual(provider["mode"], "select" if provider["id"] == "deepseek" else "input")
                self.assertEqual(provider["baseUrlName"], "")
                self.assertFalse(provider["customEndpoint"])
                self.assertTrue(provider["requiresKey"])
                self.assertIn(provider["keyName"], {item["name"] for item in snapshot["keys"]})
            encoded = json.dumps(snapshot)
            for domain in ("api.deepseek.com", "api.moonshot.cn", "dashscope.aliyuncs.com"):
                self.assertNotIn(domain, encoded)
            for name in ("DEEPSEEK_BASE_URL", "KIMI_BASE_URL", "DASHSCOPE_BASE_URL"):
                with self.assertRaisesRegex(ValueError, "Unknown FineSub key"):
                    settings.update_keys({name: "https://override.example/v1"})

    def test_deepseek_offers_only_the_official_models(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            snapshot = settings.update_keys({"DEEPSEEK_API_KEY": "deepseek-secret"})
            provider = next(item for item in snapshot["modelRouting"]["providers"] if item["id"] == "deepseek")
            self.assertEqual(
                [(model["id"], model["label"], model["supportsNativeSearch"]) for model in provider["models"]],
                [("deepseek-flash", "DeepSeek-V4.1-Flash", True), ("deepseek-v4-pro", "DeepSeek-V4-Pro", True)],
            )
            self.assertEqual(provider["defaultModel"], "deepseek-flash")
            with self.assertRaisesRegex(ValueError, "not available in deepseek"):
                settings.update_keys({"LLM_DEFAULT_PROVIDER": "deepseek", "LLM_DEFAULT_MODEL": "deepseek-chat"})

            # Typed by hand before the list existed: moved to the default, a listed one is kept.
            settings._save_model_config({
                "default_provider": "deepseek",
                "default_model": "deepseek-chat",
                "correction_provider": "deepseek",
                "correction_model": "deepseek-v4-pro",
            })
            settings.refresh_model_routes()
            config = settings.model_config()
            self.assertEqual(config["default_model"], "deepseek-flash")
            self.assertEqual(config["correction_model"], "deepseek-v4-pro")

    def test_named_providers_route_with_independent_keys_and_fixed_urls(self) -> None:
        import json
        from finesub.llm.routing.model_catalog import default_model_catalog
        from finesub.llm.routing.model_routes import default_model_routes

        cases = (
            ("deepseek", "DEEPSEEK_API_KEY", "deepseek-v4-pro", "https://api.deepseek.com"),
            ("kimi", "KIMI_API_KEY", "kimi-k3", "https://api.moonshot.cn/v1"),
            ("aliyun-bailian", "DASHSCOPE_API_KEY", "qwen3.8-max", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
        )
        for provider, key_name, model, url in cases:
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as temporary, patch.dict(
                os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
            ):
                settings = FineSubSettings(temporary)
                selection = {"LLM_DEFAULT_PROVIDER": provider, "LLM_DEFAULT_MODEL": model}
                # Another service's credentials cannot enable this provider.
                settings.update_keys({"OPENAI_COMPAT_API_KEY": "compat-secret"})
                with self.assertRaisesRegex(ValueError, "API key is required"):
                    settings.update_keys(selection)
                snapshot = settings.update_keys({
                    **selection,
                    key_name: f"{provider}-secret",
                    "OPENAI_BASE_URL": "https://official-override.example/v1",
                    "OPENAI_COMPAT_BASE_URL": "https://compat-override.example/v1",
                    "LLM_ROUTE_RESEARCH_PROVIDER": provider,
                    "LLM_ROUTE_RESEARCH_MODEL": model,
                })
                self.assertTrue(snapshot["llmReady"])
                self.assertTrue(snapshot["llmKeyConfigured"])
                self.assertNotIn(f"{provider}-secret", json.dumps(snapshot))
                target_id = custom_target(provider, model)
                _derive(temporary)
                _reset_engine_caches()
                fact = next(item for item in default_model_catalog() if item.fact_id == target_id)
                self.assertEqual(fact.provider_kind, "openai_compat")
                self.assertEqual(fact.base_url, url)
                self.assertEqual(fact.key_env, key_name)
                _derive(temporary)
                _reset_engine_caches()
                routes = default_model_routes()
                for group in ("correction-text", "research"):
                    binding, _ = routes.resolve_binding(routes.active_preset_id, group, "quality")
                    self.assertEqual(binding.target_ids, (target_id,))
                    self.assertEqual(routes.targets[target_id].backend, "openai_compat")
                restarted = FineSubSettings(temporary)
                restarted.refresh_model_routes()
                self.assertEqual(restarted.snapshot()["modelRouting"]["defaultRoute"], {"provider": provider, "model": model})
                snapshot = restarted.update_keys({key_name: None})
                self.assertFalse(snapshot["llmReady"])

    def test_nonoka_cloud_is_only_offered_while_signed_in(self) -> None:
        import json
        from finesub.llm.routing.model_catalog import default_model_catalog
        from finesub.llm.routing.model_routes import default_model_routes

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            selection = {"LLM_DEFAULT_PROVIDER": "nonoka-cloud", "LLM_DEFAULT_MODEL": "gpt-6.1-terra"}
            cloud = settings.snapshot()["modelRouting"]["providers"][0]
            self.assertEqual(
                (cloud["id"], cloud["kind"], cloud["requiresKey"], cloud["available"], cloud["keyName"]),
                ("nonoka-cloud", "cloud", False, False, ""),
            )
            # The relay's allow list, its default first.
            self.assertEqual(
                [(model["id"], model["label"]) for model in cloud["models"]],
                [
                    ("gpt-6.1-terra", "GPT-6.1 Terra"),
                    ("MiniMax-M3", "MiniMax-M3"),
                    ("MiniMax-M3.1-flash", "MiniMax-M3.1-flash"),
                    ("MiniMax-M3.1", "MiniMax-M3.1"),
                    ("mimo-v2.6-flash", "mimo-v2.6-flash"),
                    ("glm-5.3-flash", "glm-5.3-flash"),
                    ("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash"),
                    ("doubao-seed-2.0-lite", "doubao-seed-2.0-lite"),
                    ("kimi-k2.6", "Kimi K2.6"),
                    ("qwen3.8-flash", "Qwen3.8"),
                ],
            )
            self.assertEqual(cloud["defaultModel"], "gpt-6.1-terra")
            with self.assertRaisesRegex(ValueError, "Sign in to Nonoka Cloud"):
                settings.update_keys(selection)
            # Nobody types the account in: SaveKeys refuses its settings.
            with self.assertRaisesRegex(ValueError, "Unknown FineSub key"):
                settings.update_keys({"NONOKA_CLOUD_KEY": "cloud-secret"})

            self.assertEqual(settings.set_cloud_account("https://cloud.example/", "cloud-secret"), {"changed": True})
            self.assertEqual(settings.set_cloud_account("https://cloud.example", "cloud-secret"), {"changed": False})
            snapshot = settings.update_keys(selection)
            self.assertTrue(snapshot["llmReady"])
            self.assertTrue(snapshot["modelRouting"]["providers"][0]["available"])
            self.assertNotIn("cloud-secret", json.dumps(snapshot))
            target_id = custom_target("nonoka-cloud", "gpt-6.1-terra")
            _derive(temporary)
            _reset_engine_caches()
            fact = next(item for item in default_model_catalog() if item.fact_id == target_id)
            self.assertEqual(
                (fact.provider_kind, fact.base_url, fact.key_env),
                ("openai_compat", "https://cloud-jp.nonoka.online/v1/llm", "NONOKA_CLOUD_KEY"),
            )
            _derive(temporary)
            _reset_engine_caches()
            routes = default_model_routes()
            binding, _ = routes.resolve_binding(routes.active_preset_id, "correction-text", "quality")
            self.assertEqual(binding.target_ids, (target_id,))

            # Signing out keeps the saved route but takes the provider away.
            self.assertEqual(settings.set_cloud_account("", ""), {"changed": True})
            snapshot = settings.snapshot()
            self.assertFalse(snapshot["llmReady"])
            self.assertEqual(snapshot["modelRouting"]["defaultRoute"], {"provider": "nonoka-cloud", "model": "gpt-6.1-terra"})
            self.assertNotIn(target_id, _derived(temporary, "model_catalog.toml").read_text(encoding="utf-8"))

    def test_withdrawn_nonoka_cloud_model_moves_to_the_cloud_default(self) -> None:
        """GPT-6 Luna left the relay's allow list on 2026-11-08.

        A route saved while it was offered has to name the model that now
        answers, or the windows are planned against the wrong limits and every
        later save is refused for naming a model the cloud does not list.
        """

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings._save_model_config({
                "default_provider": "nonoka-cloud",
                "default_model": "gpt-6-luna",
                "correction_provider": "nonoka-cloud",
                "correction_model": "gpt-6-luna",
            })
            settings.set_cloud_account("https://cloud.example", "cloud-secret")
            routing = settings.snapshot()["modelRouting"]
            self.assertEqual(routing["defaultRoute"], {"provider": "nonoka-cloud", "model": "gpt-6.1-terra"})
            routes = {item["id"]: item["route"] for item in routing["taskRoutes"]}
            self.assertEqual(routes["correction"], {"provider": "nonoka-cloud", "model": "gpt-6.1-terra"})
            # An unrelated save goes through instead of tripping on the old name.
            settings.update_keys({"LLM_DEFAULT_PROVIDER": "nonoka-cloud", "LLM_DEFAULT_MODEL": "gpt-6.1-terra"})
            self.assertNotIn("gpt-6-luna", _derived(temporary, "finesub.toml").read_text(encoding="utf-8"))

    def test_nonoka_cloud_account_is_validated(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            settings = FineSubSettings(temporary)
            for backend, key, message in (
                ("https://cloud.example", "", "together"),
                ("ftp://cloud.example", "k", "http"),
                ("https://user@cloud.example", "k", "credentials"),
                ("https://cloud.example", "a:b", "not a Nonoka Cloud key"),
            ):
                with self.subTest(backend=backend, key=key), self.assertRaisesRegex(ValueError, message):
                    settings.set_cloud_account(backend, key)

    def test_the_two_gemini_pools_share_one_provider_row(self) -> None:
        # 对配置的人来说 Gemini 是一个服务：同一个控制台、同一个端点，两档配额
        # 各一个 Key。对路由来说仍然是两个 tier——打包目录给了它们不同的 fact
        # id 和不同的模型清单（免费池七个、付费池两个），路由存的就是 tier。所
        # 以两条记录保留，靠 groupId 在设置里折成一行。
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            providers = {
                item["id"]: item
                for item in settings.snapshot()["modelRouting"]["providers"]
            }
            free, paid = providers["gemini-free"], providers["gemini-paid"]
            self.assertEqual(free["groupId"], paid["groupId"])
            self.assertEqual(free["groupLabel"], "Gemini")
            self.assertEqual(paid["groupLabel"], "Gemini")
            self.assertEqual({free["tierLabel"], paid["tierLabel"]}, {"免费池", "付费池"})
            # 档位各自的 Key，也各自的模型清单——切换档位时模型必须跟着换。
            self.assertNotEqual(free["keyName"], paid["keyName"])
            self.assertNotEqual(
                [item["id"] for item in free["models"]],
                [item["id"] for item in paid["models"]],
            )
            # 其余提供商不分组，用空串说出来而不是缺字段。
            self.assertEqual(providers["openai"]["groupId"], "")
            self.assertEqual(providers["local-agy"]["groupId"], "")

    def test_gemini_free_and_paid_pools_include_gemini4_and_resolve_targets(self) -> None:
        from finesub.llm import llm_runtime
        from finesub.llm.routing.config import role_config_for
        from finesub.llm.routing.model_router import ModelRouter
        from finesub.llm.routing.model_routes import default_model_routes

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            providers = {
                item["id"]: item
                for item in settings.snapshot()["modelRouting"]["providers"]
            }
            free_ids = [item["id"] for item in providers["gemini-free"]["models"]]
            paid_ids = [item["id"] for item in providers["gemini-paid"]["models"]]
            self.assertEqual(
                free_ids,
                [
                    "gemini/gemini-4-hydrogen",
                    "gemini/gemini-helium",
                    "gemini/gemini-3.8-flash",
                    "gemini/gemini-3.6-flash",
                    "gemini/gemini-3.5-flash-lite",
                ],
            )
            self.assertEqual(providers["gemini-free"]["defaultModel"], "gemini/gemini-4-hydrogen")
            self.assertEqual(
                paid_ids,
                [
                    "gemini/gemini-4-hydrogen",
                    "gemini/gemini-helium",
                    "gemini/gemini-4-neon",
                    "gemini/gemini-4-argon",
                    "gemini/gemini-4-carbon",
                    "gemini/gemini-3.8-flash",
                    "gemini/gemini-3.5-flash-lite",
                ],
            )
            self.assertEqual(providers["gemini-paid"]["defaultModel"], "gemini/gemini-4-hydrogen")
            self.assertFalse(providers["gemini-free"]["models"][0]["supportsNativeSearch"])
            for index in range(5):
                self.assertTrue(providers["gemini-paid"]["models"][index]["supportsAudio"])
                self.assertTrue(providers["gemini-paid"]["models"][index]["supportsVideo"])
                self.assertTrue(providers["gemini-paid"]["models"][index]["supportsNativeSearch"])

            settings.update_keys({"GEMINI_FREE": "gemini-secret"})
            for retired in ("gemini/gemini-4-helium", "gemini/gemini-3.1-flash-lite", "gemini/gemini-2.5-flash", "gemini/gemma-4-31b-it"):
                with self.assertRaisesRegex(ValueError, "not available in gemini-free"):
                    settings.update_keys({
                        "LLM_DEFAULT_PROVIDER": "gemini-free",
                        "LLM_DEFAULT_MODEL": retired,
                    })

        cases = (
            ("gemini-free", "GEMINI_FREE", "gemini/gemini-4-hydrogen", "gemini-free-4-hydrogen", 194_000, False),
            ("gemini-free", "GEMINI_FREE", "gemini/gemini-helium", "gemini-free-4-helium", 194_000, False),
            ("gemini-paid", "GEMINI_PAID", "gemini/gemini-4-hydrogen", "gemini-paid-4-hydrogen", 1_048_576, True),
            ("gemini-paid", "GEMINI_PAID", "gemini/gemini-helium", "gemini-paid-4-helium", 1_048_576, True),
            ("gemini-paid", "GEMINI_PAID", "gemini/gemini-4-neon", "gemini-paid-4-neon", 1_048_576, True),
            ("gemini-paid", "GEMINI_PAID", "gemini/gemini-4-argon", "gemini-paid-4-argon", 1_048_576, True),
            ("gemini-paid", "GEMINI_PAID", "gemini/gemini-4-carbon", "gemini-paid-4-carbon", 1_048_576, True),
        )
        for provider, key_name, model, target_id, max_in, native_search in cases:
            with self.subTest(provider=provider, model=model), tempfile.TemporaryDirectory() as temporary, patch.dict(
                os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
            ):
                settings = FineSubSettings(temporary)
                snapshot = settings.update_keys({
                    key_name: "gemini-secret",
                    "LLM_DEFAULT_PROVIDER": provider,
                    "LLM_DEFAULT_MODEL": model,
                })
                self.assertTrue(snapshot["llmReady"])
                _derive(temporary)
                _reset_engine_caches()
                routes = default_model_routes()
                binding, _ = routes.resolve_binding(routes.active_preset_id, "correction-mm", "quality")
                self.assertEqual(binding.target_ids, (target_id,))
                target = routes.targets[target_id]
                fact = routes.facts[target.fact_id]
                self.assertEqual(target.backend, "gemini_rest")
                self.assertEqual(target.enabled_by, key_name)
                self.assertEqual(fact.api_model_id, model)
                self.assertEqual(fact.max_input_tokens, max_in)
                self.assertTrue(fact.supports_audio)
                self.assertTrue(fact.supports_video)
                self.assertEqual(fact.supports_native_search, native_search)
                plan = ModelRouter().plan(role_config_for("correction-mm", "quality"), native_search=native_search)
                self.assertEqual(plan.candidates[0].endpoint.api_model_id, model)
                self.assertEqual(bool(plan.candidates[0].endpoint.native_search_tool), native_search)
                thinking = llm_runtime._thinking_config(model, None, level="medium")
                self.assertEqual(thinking.get("thinkingLevel"), "medium")

    def test_a_saved_free_helium_route_moves_to_the_id_google_serves(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings.update_keys({"GEMINI_FREE": "gemini-secret"})
            settings._save_model_config({
                "default_provider": "gemini-free",
                "default_model": "gemini/gemini-4-helium",
                "correction_provider": "gemini-free",
                "correction_model": "gemini/gemini-3.6-flash",
            })
            self.assertEqual(
                settings.snapshot()["modelRouting"]["defaultRoute"],
                {"provider": "gemini-free", "model": "gemini/gemini-helium"},
            )
            settings.refresh_model_routes()
            config = settings.model_config()
            self.assertEqual(config["default_model"], "gemini/gemini-helium")
            self.assertEqual(config["correction_model"], "gemini/gemini-3.6-flash")

    def test_llm_is_not_ready_until_a_global_model_is_saved(self) -> None:
        # A key on its own configures nothing: without a saved global model the
        # desktop must not offer 「最终字幕」.
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            snapshot = settings.update_keys({"GEMINI_FREE": "gemini-secret"})
            self.assertTrue(snapshot["llmKeyConfigured"])
            self.assertFalse(snapshot["llmReady"])

            snapshot = settings.update_keys(
                {
                    "LLM_DEFAULT_PROVIDER": "gemini-free",
                    "LLM_DEFAULT_MODEL": "gemini/gemini-3.6-flash",
                }
            )
            self.assertTrue(snapshot["llmReady"])

    def test_llm_is_not_ready_when_the_saved_provider_lost_its_key(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings.update_keys(
                {
                    "GEMINI_FREE": "gemini-secret",
                    "LLM_DEFAULT_PROVIDER": "gemini-free",
                    "LLM_DEFAULT_MODEL": "gemini/gemini-3.6-flash",
                }
            )
            snapshot = settings.update_keys({"GEMINI_FREE": None})
            self.assertFalse(snapshot["llmReady"])

    def test_llm_is_not_ready_when_a_compat_endpoint_has_no_base_url(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            snapshot = settings.update_keys(
                {
                    "OPENAI_COMPAT_API_KEY": "compat-secret",
                    "OPENAI_COMPAT_BASE_URL": "https://vendor.example/v1",
                    "LLM_DEFAULT_PROVIDER": "openai-compat",
                    "LLM_DEFAULT_MODEL": "vendor-model",
                }
            )
            self.assertTrue(snapshot["llmReady"])
            snapshot = settings.update_keys({"OPENAI_COMPAT_BASE_URL": None})
            self.assertFalse(snapshot["llmReady"])

    def test_local_agent_is_only_ready_once_its_route_is_saved_and_the_cli_exists(self) -> None:
        # Having codex on the machine is not a configuration — the route has to
        # be saved — and a saved route to a CLI that is gone is not usable.
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            with patch("nonoka_x.settings.shutil.which", return_value="/usr/local/bin/codex"):
                self.assertFalse(settings.snapshot()["llmReady"])
                snapshot = settings.update_keys(
                    {
                        "LLM_DEFAULT_PROVIDER": "local-codex",
                        "LLM_DEFAULT_MODEL": "gpt-6-luna",
                    }
                )
                self.assertTrue(snapshot["llmReady"])
            with patch("nonoka_x.settings.shutil.which", return_value=None), patch.dict(
                os.environ, {"LOCALAPPDATA": ""}
            ):
                self.assertFalse(settings.snapshot()["llmReady"])

    def test_local_codex_route_binds_the_packaged_agent_target(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            snapshot = settings.update_keys(
                {
                    "LLM_DEFAULT_PROVIDER": "local-codex",
                    "LLM_DEFAULT_MODEL": "gpt-6-luna",
                }
            )
            codex = next(
                item for item in snapshot["modelRouting"]["providers"] if item["id"] == "local-codex"
            )
            self.assertFalse(codex["requiresKey"])
            self.assertEqual(codex["mode"], "select")
            # GPT-6.2 leads, with the packaged GPT-6 Luna row kept behind it.
            self.assertEqual(
                [model["id"] for model in codex["models"]],
                ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-luna"],
            )
            self.assertEqual(codex["defaultModel"], "gpt-6.2-sol")
            self.assertEqual(
                snapshot["modelRouting"]["defaultRoute"],
                {"provider": "local-codex", "model": "gpt-6-luna"},
            )
            config = _derived(temporary, "finesub.toml").read_text(encoding="utf-8")
            self.assertIn('default = "local-codex-gpt-6-luna"', config)

            from finesub.config import clear_config_cache
            from finesub.llm.routing.model_catalog import default_model_catalog
            from finesub.llm.routing.model_routes import default_model_routes

            clear_config_cache()
            default_model_catalog.cache_clear()
            default_model_routes.cache_clear()
            _derive(temporary)
            _reset_engine_caches()
            routes = default_model_routes()
            correction, _ = routes.resolve_binding(
                routes.active_preset_id, "correction-text", "quality"
            )
            # Alone: a selected local CLI runs on the user's own
            # subscription, so the packaged API tail is not a fallback
            # they asked for. A window this CLI cannot serve now fails
            # its capability check naming the CLI, instead of quietly
            # continuing on a Gemini tier that may have no key at all.
            self.assertEqual(
                correction.target_ids, ("local-codex-gpt-6-luna",)
            )

    def test_new_local_models_save_and_resolve_global_and_task_routes(self) -> None:
        from finesub.llm.routing.model_routes import default_model_routes

        cases = (
            ("local-codex", "gpt-6.2-sol", "local-codex-gpt-6_2-sol", False),
            ("local-codex", "gpt-6.3-astra", "local-codex-gpt-6_3-astra", True),
            ("local-codex", "gpt-6.2-astra", "local-codex-gpt-6_2-astra", False),
            ("local-codex", "gpt-6-luna", "local-codex-gpt-6-luna", False),
            ("local-agy", "gemini-helium", "local-agy-gemini-helium", True),
            ("local-agy", "gemini-4-hydrogen", "local-agy-gemini-4-hydrogen", True),
            ("local-agy", "gemini-4-neon", "local-agy-gemini-4-neon", True),
            ("local-agy", "gemini-3.8-flash", "local-agy-gemini-3_8-flash", True),
            ("local-agy", "claude-sonnet-5-5", "local-agy-sonnet-5_5", False),
            ("local-codebuddy", "deepseek-v4.1-flash", "local-codebuddy-deepseek-v4_1-flash", False),
            ("local-codebuddy", "hy4flash-free", "local-codebuddy-hy4flash-free", False),
            ("local-codebuddy", "hy4flash", "local-codebuddy-hy4flash", False),
            ("local-codebuddy", "glm-5.3", "local-codebuddy-glm-5_3", False),
            ("local-codebuddy", "hy4-preview", "local-codebuddy-hy4-preview", False),
            ("local-codebuddy", "kimi-k3", "local-codebuddy-kimi-k3", False),
            ("local-codebuddy", "minimax-m3", "local-codebuddy-minimax-m3", False),
            ("local-opencode", "opencode/muse-ember-1.1-free", "local-opencode-muse-ember-1_1-free", False),
        )
        for provider, model, target_id, media in cases:
            with self.subTest(provider=provider, model=model), tempfile.TemporaryDirectory() as temporary, patch.dict(
                os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
            ):
                settings = FineSubSettings(temporary)
                snapshot = settings.update_keys({
                    "LLM_DEFAULT_PROVIDER": provider,
                    "LLM_DEFAULT_MODEL": model,
                    "LLM_ROUTE_RESEARCH_PROVIDER": provider,
                    "LLM_ROUTE_RESEARCH_MODEL": model,
                })
                self.assertEqual(snapshot["modelRouting"]["defaultRoute"]["model"], model)
                _derive(temporary)
                _reset_engine_caches()
                routes = default_model_routes()
                for group in ("correction-text", "research"):
                    binding, _ = routes.resolve_binding(routes.active_preset_id, group, "quality")
                    self.assertEqual(binding.target_ids, (target_id,))
                target = routes.targets[target_id]
                fact = routes.facts[target.fact_id]
                self.assertEqual(target.backend, "local_agent")
                self.assertEqual(fact.api_model_id, model)
                self.assertEqual(fact.supports_audio, media)
                self.assertEqual(fact.supports_video, media)
                # Reloading the settings must keep the selected model and target.
                restarted = FineSubSettings(temporary)
                restarted.refresh_model_routes()
                self.assertEqual(restarted.snapshot()["modelRouting"]["defaultRoute"]["model"], model)

    def test_changing_model_invalidates_loaded_routes(self) -> None:
        from finesub.llm.routing.model_routes import default_model_routes

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            for model in ("gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"):
                settings.update_keys({"LLM_DEFAULT_PROVIDER": "local-codex", "LLM_DEFAULT_MODEL": model})
                _derive(temporary)
                _reset_engine_caches()
                routes = default_model_routes()
                binding, _ = routes.resolve_binding(routes.active_preset_id, "research", "quality")
                self.assertEqual(binding.target_ids, (f"local-codex-{model.replace('.', '_')}",))

    def test_native_search_runs_on_the_saved_cli_target(self) -> None:
        from finesub.llm.routing.model_routes import default_model_routes, install_runtime_preferred
        from finesub.llm.routing.config import role_config_for
        from finesub.llm.routing.model_router import ModelRouter

        self.addCleanup(install_runtime_preferred, {})
        for provider, model in (
            (provider, model)
            for provider, spec in LOCAL_AGENT_PROVIDERS.items()
            for model in spec["models"]
        ):
            with self.subTest(provider=provider, model=model), tempfile.TemporaryDirectory() as temporary, patch.dict(
                os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
            ):
                install_runtime_preferred({})
                settings = FineSubSettings(temporary)
                snapshot = settings.update_keys({"LLM_DEFAULT_PROVIDER": provider, "LLM_DEFAULT_MODEL": model})
                selected = next(p for p in snapshot["modelRouting"]["providers"] if p["id"] == provider)
                option = next(item for item in selected["models"] if item["id"] == model)
                supported = option["supportsNativeSearch"]
                config_file = Path(_derive(temporary)["FINESUB_CONFIG_FILE"])
                _reset_engine_caches()
                before = config_file.read_bytes()
                install_llm_model_override({"correction": {"retrieval": "native"}})
                routes = default_model_routes()
                for group_id in ("correction-text", "correction-mm", "research"):
                    group, _ = routes.resolve_binding(routes.active_preset_id, group_id, "quality")
                    self.assertEqual(len(group.target_ids), 1)
                    self.assertEqual(routes.target_fact(group.target_ids[0]).api_model_id, model)
                    plan = ModelRouter().plan(role_config_for(group_id, "quality"), native_search=True)
                    self.assertEqual(bool(plan.candidates[0].endpoint.native_search_tool), supported)
                self.assertEqual(config_file.read_bytes(), before)

    def test_local_agy_route_binds_the_packaged_agent_target(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            snapshot = settings.update_keys(
                {
                    "LLM_DEFAULT_PROVIDER": "local-agy",
                    "LLM_DEFAULT_MODEL": "gemini-3.8-flash",
                }
            )
            agy = next(
                item for item in snapshot["modelRouting"]["providers"] if item["id"] == "local-agy"
            )
            self.assertFalse(agy["requiresKey"])
            self.assertEqual(agy["mode"], "select")
            self.assertEqual(
                [model["id"] for model in agy["models"]],
                [
                    "gemini-helium",
                    "gemini-4-hydrogen",
                    "gemini-4-neon",
                    "gemini-3.8-flash",
                    "claude-sonnet-5-5",
                    "claude-opus-5-5",
                ],
            )
            self.assertEqual(agy["defaultModel"], "gemini-helium")
            # All four Gemini rows on agy accept media; the Claude rows are text only.
            for index in range(4):
                self.assertTrue(agy["models"][index]["supportsAudio"])
                self.assertTrue(agy["models"][index]["supportsVideo"])
            for index in (4, 5):
                self.assertFalse(agy["models"][index]["supportsAudio"])
                self.assertFalse(agy["models"][index]["supportsVideo"])
            config = _derived(temporary, "finesub.toml").read_text(encoding="utf-8")
            # The media target, not the search-entitled twin: a pinned target
            # is prepended to the bound group, so `retrieval=native` has to
            # stay free to fall through.
            self.assertIn('default = "local-agy-gemini-3_8-flash"', config)

            from finesub.config import clear_config_cache
            from finesub.llm.routing.model_catalog import default_model_catalog
            from finesub.llm.routing.model_routes import default_model_routes

            clear_config_cache()
            default_model_catalog.cache_clear()
            default_model_routes.cache_clear()
            _derive(temporary)
            _reset_engine_caches()
            routes = default_model_routes()
            correction, _ = routes.resolve_binding(
                routes.active_preset_id, "correction-text", "quality"
            )
            self.assertEqual(
                correction.target_ids, ("local-agy-gemini-3_8-flash",)
            )

    def test_local_agy_claude_route_binds_its_own_target(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings.update_keys(
                {
                    "LLM_ROUTE_CORRECTION_PROVIDER": "local-agy",
                    "LLM_ROUTE_CORRECTION_MODEL": "claude-opus-5-5",
                }
            )
            config = _derived(temporary, "finesub.toml").read_text(encoding="utf-8")
            self.assertIn('correction-mm = "local-agy-opus-5_5"', config)
            self.assertIn('correction-text = "local-agy-opus-5_5"', config)

    def test_local_codebuddy_route_binds_the_packaged_agent_target(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            snapshot = settings.update_keys(
                {
                    "LLM_DEFAULT_PROVIDER": "local-codebuddy",
                    "LLM_DEFAULT_MODEL": "deepseek-v4.1-flash",
                }
            )
            codebuddy = next(
                item
                for item in snapshot["modelRouting"]["providers"]
                if item["id"] == "local-codebuddy"
            )
            self.assertFalse(codebuddy["requiresKey"])
            self.assertEqual(codebuddy["mode"], "select")
            self.assertEqual(
                [model["id"] for model in codebuddy["models"]],
                [
                    "deepseek-v4.1-flash",
                    "hy4flash-free",
                    "hy4flash",
                    "glm-5.3",
                    "hy4-preview",
                    "kimi-k3",
                    "minimax-m3",
                ],
            )
            self.assertEqual(codebuddy["defaultModel"], "deepseek-v4.1-flash")
            # None of the CodeBuddy rows takes a clip: the multimodal correction
            # entry has to stay disabled on this provider rather than fail mid-run.
            self.assertFalse(any(model["supportsAudio"] for model in codebuddy["models"]))
            self.assertFalse(any(model["supportsVideo"] for model in codebuddy["models"]))
            config = _derived(temporary, "finesub.toml").read_text(encoding="utf-8")
            # The plain target, not the search-entitled twin: a pinned target is
            # prepended to the bound group, so `retrieval=native` has to stay
            # free to fall through to one that declares a search tool.
            self.assertIn('default = "local-codebuddy-deepseek-v4_1-flash"', config)

            from finesub.config import clear_config_cache
            from finesub.llm.routing.model_catalog import default_model_catalog
            from finesub.llm.routing.model_routes import default_model_routes

            clear_config_cache()
            default_model_catalog.cache_clear()
            default_model_routes.cache_clear()
            _derive(temporary)
            _reset_engine_caches()
            routes = default_model_routes()
            correction, _ = routes.resolve_binding(
                routes.active_preset_id, "correction-text", "quality"
            )
            self.assertEqual(correction.target_ids, ("local-codebuddy-deepseek-v4_1-flash",))

    def test_codebuddy_says_which_of_its_models_bill_automatically(self) -> None:
        """The one provider whose default behaviour spends money unprompted.

        `hy3` carries a `fallback_model` pointing at its paid twin, so a spent
        daily allowance switches lines and carries on instead of stopping.
        That is the engine's decision and a good one -- a task half-done is
        worse -- but it has to be legible *before* someone picks the provider,
        which is what the snapshot's `note` is for.
        """

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            providers = {
                item["id"]: item
                for item in settings.snapshot()["modelRouting"]["providers"]
            }
            self.assertIn("Hunyuan", providers["local-codebuddy"]["note"])
            self.assertIn("0.177.0", providers["local-codex"]["note"])
            # Every provider carries the field, most of them empty, so a
            # frontend can render it unconditionally.
            self.assertEqual(providers["local-agy"]["note"], "")
            self.assertEqual(providers["openai"]["note"], "")

    def test_unknown_local_codebuddy_model_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            with self.assertRaisesRegex(ValueError, "not available in local-codebuddy"):
                settings.update_keys(
                    {
                        "LLM_DEFAULT_PROVIDER": "local-codebuddy",
                        "LLM_DEFAULT_MODEL": "hy5",
                    }
                )

    def test_retired_route_names_are_not_settings(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            with self.assertRaisesRegex(ValueError, "Unknown FineSub key setting"):
                settings.update_keys({"LLM_ROUTE_PLANNING_PROVIDER": "local-codex"})

    def test_unknown_local_agy_model_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            with self.assertRaisesRegex(ValueError, "not available in local-agy"):
                settings.update_keys(
                    {
                        "LLM_DEFAULT_PROVIDER": "local-agy",
                        "LLM_DEFAULT_MODEL": "gemini-nope",
                    }
                )

    def test_codex_installed_off_path_is_still_found_and_put_back_on_path(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            app = Path(temporary) / "OpenAI" / "Codex" / "bin"
            live = app / "6ca77c4a9caa4eed"
            live.mkdir(parents=True)
            (live / "codex.exe").write_bytes(b"")
            staging = app / ".staging-abcdef"
            staging.mkdir()
            (staging / "codex.exe").write_bytes(b"")
            with _windows_agent_search(temporary):
                from nonoka_x.settings import local_agent_executable, local_agent_path_entries

                self.assertEqual(local_agent_executable("local-codex"), live / "codex.exe")
                self.assertEqual(local_agent_path_entries(), [str(live)])

    def test_agy_installed_off_path_is_still_found_and_put_back_on_path(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            bin_dir = Path(temporary) / "agy" / "bin"
            bin_dir.mkdir(parents=True)
            (bin_dir / "agy.exe").write_bytes(b"")
            with _windows_agent_search(temporary):
                from nonoka_x.settings import local_agent_executable, local_agent_path_entries

                self.assertEqual(local_agent_executable("local-agy"), bin_dir / "agy.exe")
                self.assertEqual(local_agent_path_entries(), [str(bin_dir)])

    def test_antigravity_ide_alone_does_not_count_as_the_agy_cli(self) -> None:
        # The Electron IDE installs under %LOCALAPPDATA%/Programs/antigravity
        # and ships no `agy` at all; reporting it as available would put a
        # provider in the picker that every call then fails on.
        with tempfile.TemporaryDirectory() as temporary:
            ide = Path(temporary) / "Programs" / "antigravity"
            ide.mkdir(parents=True)
            (ide / "Antigravity.exe").write_bytes(b"")
            with _windows_agent_search(temporary):
                from nonoka_x.settings import local_agent_executable

                self.assertIsNone(local_agent_executable("local-agy"))

    def test_local_agent_on_path_is_not_added_to_it_twice(self) -> None:
        with patch("nonoka_x.settings.shutil.which", return_value="/usr/local/bin/codex"):
            from nonoka_x.settings import local_agent_path_entries

            self.assertEqual(local_agent_path_entries(), [])

    def test_codex_models_the_engine_dropped_are_refused_when_saved(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            for model in ("gpt-5.6-terra", "gpt-6-sol", "gpt-6-astra", "gpt-6.1-sol"):
                with self.assertRaisesRegex(ValueError, "not available in local-codex"):
                    settings.update_keys(
                        {
                            "LLM_ROUTE_CORRECTION_PROVIDER": "local-codex",
                            "LLM_ROUTE_CORRECTION_MODEL": model,
                        }
                    )
            for model in ("hy3", "glm-5.3-flash", "deepseek-v4-pro"):
                with self.assertRaisesRegex(ValueError, "not available in local-codebuddy"):
                    settings.update_keys(
                        {
                            "LLM_ROUTE_CORRECTION_PROVIDER": "local-codebuddy",
                            "LLM_ROUTE_CORRECTION_MODEL": model,
                        }
                    )

    def test_a_saved_model_the_engine_no_longer_has_moves_to_the_provider_default(self) -> None:
        from nonoka_x.settings import LOCAL_AGENT_PROVIDERS

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings._save_model_config({
                "default_provider": "local-codebuddy",
                "default_model": "gone-model",
                "correction_provider": "local-codex",
                "correction_model": "gone-model",
            })
            # Read before startup has written anything: already the new meaning.
            routing = settings.snapshot()["modelRouting"]
            routes = {item["id"]: item["route"] for item in routing["taskRoutes"]}
            for provider, route in (("local-codebuddy", routing["defaultRoute"]), ("local-codex", routes["correction"])):
                self.assertEqual(route, {"provider": provider, "model": next(iter(LOCAL_AGENT_PROVIDERS[provider]["models"]))})
            settings.refresh_model_routes()
            self.assertNotIn("gone-model", _derived(temporary, "finesub.toml").read_text(encoding="utf-8"))

    def test_unknown_local_codex_model_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            with self.assertRaisesRegex(ValueError, "not available in local-codex"):
                settings.update_keys(
                    {
                        "LLM_DEFAULT_PROVIDER": "local-codex",
                        "LLM_DEFAULT_MODEL": "gpt-nope",
                    }
                )

    def test_compat_provider_keeps_its_own_endpoint_and_key(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            snapshot = settings.update_keys(
                {
                    "OPENAI_COMPAT_API_KEY": "compat-secret",
                    "OPENAI_COMPAT_BASE_URL": "https://vendor.example/v1/",
                    "LLM_DEFAULT_PROVIDER": "openai-compat",
                    "LLM_DEFAULT_MODEL": "vendor-large",
                }
            )
            provider = next(
                item
                for item in snapshot["modelRouting"]["providers"]
                if item["id"] == "openai-compat"
            )
            self.assertTrue(provider["customEndpoint"])
            self.assertTrue(provider["keyConfigured"])
            self.assertEqual(provider["keyName"], "OPENAI_COMPAT_API_KEY")
            catalog = _derived(temporary, "model_catalog.toml").read_text(encoding="utf-8")
            row = _only_row(catalog)
            self.assertEqual(
                (row["provider_kind"], row["base_url"], row["key_env"]),
                ("openai_compat", "https://vendor.example/v1", "OPENAI_COMPAT_API_KEY"),
            )
            # The official OpenAI address is untouched by the compat endpoint.
            official = next(
                item for item in snapshot["baseUrls"] if item["name"] == "OPENAI_BASE_URL"
            )
            self.assertFalse(official["customized"])

    def test_openai_compat_video_requires_an_explicit_opt_in_and_a_loopback_endpoint(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            settings = FineSubSettings(temporary)
            settings.update_keys({
                "OPENAI_COMPAT_API_KEY": "stub",
                "OPENAI_COMPAT_BASE_URL": "http://127.0.0.1:8000/v1",
                "LLM_DEFAULT_PROVIDER": "openai-compat",
                "LLM_DEFAULT_MODEL": "Qwen/Qwen3.8-Flash-Next:local",
            })

            def check_row(expected_video: bool) -> None:
                endpoint, = FineSubSettings(temporary).llm_context()["endpoints"]
                self.assertEqual(endpoint["provider"], "openai-compat")
                self.assertIs(endpoint["row"]["supports_video"], expected_video)
                self.assertIs(endpoint["row"]["supports_audio"], False)

            check_row(False)
            settings.update_keys({"openaiCompatSupportsVideo": True})
            check_row(True)
            for address, expected in (
                ("https://localhost/v1", True),
                ("http://LOCALHOST:8080/v1/", True),
                ("http://[::1]:8000/v1", True),
                ("https://remote.invalid/v1", False),
                ("http://localhost.invalid/v1", False),
                ("http://127.0.0.2/v1", False),
                ("http://localhost:0/v1", False),
                ("http://localhost:65536/v1", False),
                ("http://localhost:bad/v1", False),
                ("http://127.0.0.1/v1", True),
            ):
                with self.subTest(address=address):
                    snapshot = settings.update_keys({"OPENAI_COMPAT_BASE_URL": address})
                    self.assertIs(snapshot["openaiCompatSupportsVideo"], True)
                    check_row(expected)
            for flag in (False, True, None):
                settings.update_keys({"openaiCompatSupportsVideo": flag})
                check_row(flag is True)
            settings.update_keys({"openaiCompatSupportsVideo": True, "OPENAI_COMPAT_BASE_URL": None})
            self.assertEqual(settings.llm_context()["endpoints"], [])

    def test_openai_compat_video_does_not_authorize_a_rejected_route_or_another_provider(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            settings = FineSubSettings(temporary)
            address = "http://localhost:8000/v1"
            model = "qwen4-35b-a3b"
            settings.update_keys({
                "OPENAI_COMPAT_API_KEY": "stub",
                "OPENAI_COMPAT_BASE_URL": address,
                "LLM_DEFAULT_PROVIDER": "openai-compat",
                "LLM_DEFAULT_MODEL": model,
            })
            with self.assertRaisesRegex(ValueError, "Unknown LLM provider"):
                settings.update_keys({"openaiCompatSupportsVideo": True, "LLM_DEFAULT_PROVIDER": "invalid"})
            self.assertIs(settings.snapshot()["openaiCompatSupportsVideo"], False)
            self.assertIs(settings.llm_context()["endpoints"][0]["row"]["supports_video"], False)
            settings.update_keys({
                "OPENAI_API_KEY": "stub",
                "OPENAI_BASE_URL": address,
                "LLM_ROUTE_RESEARCH_PROVIDER": "openai",
                "LLM_ROUTE_RESEARCH_MODEL": model,
                "openaiCompatSupportsVideo": True,
            })
            self.assertEqual(set(settings.secret_values()), {"OPENAI_API_KEY", "OPENAI_COMPAT_API_KEY"})
            rows = {item["provider"]: item["row"] for item in settings.llm_context()["endpoints"]}
            self.assertIs(rows["openai"]["supports_video"], False)
            self.assertIs(rows["openai-compat"]["supports_video"], True)

    def test_openai_compat_video_reaches_the_correction_catalog_and_can_be_revoked(self) -> None:
        from finesub.llm.routing.model_catalog import default_model_catalog

        with tempfile.TemporaryDirectory() as temporary:
            settings = FineSubSettings(temporary)
            settings.update_keys({
                "OPENAI_COMPAT_API_KEY": "stub",
                "OPENAI_COMPAT_BASE_URL": "http://[::1]:8000/v1",
                "LLM_ROUTE_CORRECTION_PROVIDER": "openai-compat",
                "LLM_ROUTE_CORRECTION_MODEL": "Qwen/Qwen3.8-Flash-Next-Q4:local",
                "openaiCompatSupportsVideo": True,
            })
            for enabled in (True, False):
                if not enabled:
                    settings.update_keys({"openaiCompatSupportsVideo": None})
                _derive(temporary)
                entry = next(item for item in default_model_catalog() if item.provider_tier == "NONOKA_OPENAI_COMPAT")
                self.assertIs(entry.supports_video, enabled)
                self.assertIs(entry.supports_audio, False)
                if enabled:
                    self.assertEqual(entry.display_name, "Qwen3.8-Flash-Next")
                    self.assertEqual(entry.max_input_tokens, 262_144)
                    self.assertEqual(entry.context_window, 262_144)
                else:
                    # With vision disabled, text tasks keep the original Qwen3.8 1M budget.
                    self.assertEqual(entry.display_name, "Qwen3.8")
                    self.assertEqual(entry.max_input_tokens, 1_000_000)
                    self.assertEqual(entry.context_window, 1_065_536)

            # Remote endpoints also keep the original 1M budget even if the opt-in flag is set.
            settings.update_keys({
                "OPENAI_COMPAT_BASE_URL": "https://remote.invalid/v1",
                "openaiCompatSupportsVideo": True,
            })
            _derive(temporary)
            remote_entry = next(item for item in default_model_catalog() if item.provider_tier == "NONOKA_OPENAI_COMPAT")
            self.assertIs(remote_entry.supports_video, False)
            self.assertEqual(remote_entry.display_name, "Qwen3.8")
            self.assertEqual(remote_entry.max_input_tokens, 1_000_000)
            self.assertEqual(remote_entry.context_window, 1_065_536)

    def test_gpt6_http_routes_carry_declared_limits_and_reasoning(self) -> None:
        from finesub.llm.routing.model_catalog import default_model_catalog

        identity = ("high", "medium", "low")
        for model, efforts in (
            ("gpt-6.3-astra", identity), ("gpt-6.3-2026-12-11", identity),
            ("gpt-6.2-astra", identity), ("gpt-6.2-sol", ("high", "high", "low")), ("gpt-6.2-2026-11-17", identity),
            ("gpt-6.1-sol", identity), ("gpt-6.1-terra", ("high", "high", "low")), ("gpt-6-sol", identity),
            ("gpt-6-astra", identity), ("gpt-6-luna", ("xhigh", "high", "medium")),
        ):
            with self.subTest(model=model), tempfile.TemporaryDirectory() as temporary, patch.dict(
                os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
            ):
                settings = FineSubSettings(temporary)
                settings.update_keys({
                    "OPENAI_API_KEY": "test-secret",
                    "LLM_DEFAULT_PROVIDER": "openai",
                    "LLM_DEFAULT_MODEL": model,
                })
                _derive(temporary)
                _reset_engine_caches()
                entry = next(item for item in default_model_catalog()
                             if item.api_model_id == model and item.provider_tier == "NONOKA_OPENAI")
                self.assertEqual(entry.max_input_tokens, 1_050_000)
                self.assertEqual(entry.max_output_tokens, 128_000)
                self.assertEqual(entry.thinking_levels, efforts)

    def test_qwen4_bailian_routes_carry_declared_limits_and_reasoning(self) -> None:
        from finesub.llm.routing.model_catalog import default_model_catalog

        cases = (
            ("qwen4-max", "Qwen4-Max", 1_000_000, 262_144),
            ("qwen4-max-preview", "Qwen4-Max", 1_000_000, 262_144),
            ("qwen4-plus", "Qwen4", 1_000_000, 131_072),
            ("qwen4-flash", "Qwen4", 1_000_000, 131_072),
        )
        for model, display_name, max_in, max_out in cases:
            with self.subTest(model=model), tempfile.TemporaryDirectory() as temporary, patch.dict(
                os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
            ):
                settings = FineSubSettings(temporary)
                settings.update_keys({
                    "DASHSCOPE_API_KEY": "test-secret",
                    "LLM_DEFAULT_PROVIDER": "aliyun-bailian",
                    "LLM_DEFAULT_MODEL": model,
                })
                _derive(temporary)
                _reset_engine_caches()
                entry = next(
                    item
                    for item in default_model_catalog()
                    if item.api_model_id == model and item.provider_tier == "NONOKA_DASHSCOPE"
                )
                self.assertEqual(entry.display_name, display_name)
                self.assertEqual(entry.base_url, "https://dashscope.aliyuncs.com/compatible-mode/v1")
                self.assertEqual(entry.max_input_tokens, max_in)
                self.assertEqual(entry.max_output_tokens, max_out)
                self.assertEqual(entry.thinking_levels, ("xhigh", "high", "low"))
                self.assertAlmostEqual(entry.token_scale, 1.15)

    def test_known_model_row_carries_its_declared_limits(self) -> None:
        """A recognized model is described by its own facts, not a placeholder.

        Windows are planned against `max_output_tokens`, so the row deciding
        that DeepSeek can only answer 16k tokens is what turns every window
        into a split-and-retry ladder. The thinking column matters for the same
        reason: DeepSeek bills its chain of thought inside `completion_tokens`,
        and identity would send it "medium", which it takes as "high".
        """

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings.update_keys(
                {
                    "OPENAI_COMPAT_API_KEY": "compat-secret",
                    "OPENAI_COMPAT_BASE_URL": "https://vendor.example/v1",
                    "LLM_DEFAULT_PROVIDER": "openai-compat",
                    "LLM_DEFAULT_MODEL": "deepseek-v4-pro",
                }
            )
            catalog = _derived(temporary, "model_catalog.toml").read_text(encoding="utf-8")
            self.assertEqual(
                _spec_fields(_only_row(catalog)),
                ("DeepSeek-V4-Pro", "deepseek-v4-pro", 1000000, 256000,
                 False, False, False, ["high", "low", "low"], 1.15, 85),
            )

            from finesub.config import clear_config_cache
            from finesub.llm.routing.model_catalog import default_model_catalog

            clear_config_cache()
            default_model_catalog.cache_clear()
            # By `provider_tier`, not by `api_model_id`: engine 0.5.1 ships a
            # packaged WorkBuddy row serving the same model id, and the row
            # under test is the generated one for this endpoint.
            entry = next(
                item
                for item in default_model_catalog()
                if item.api_model_id == "deepseek-v4-pro"
                and item.provider_tier == "NONOKA_OPENAI_COMPAT"
            )
            self.assertEqual(entry.max_output_tokens, 256_000)
            self.assertEqual(entry.context_window, 1_000_000)
            self.assertEqual(entry.max_input_tokens, 1_000_000)
            self.assertEqual(entry.thinking_levels, ("high", "low", "low"))
            self.assertAlmostEqual(entry.token_scale, 1.15)
            # A remote compat endpoint cannot receive local video frames.
            self.assertFalse(entry.supports_audio)
            self.assertFalse(entry.supports_video)

    def test_anthropic_compat_row_reads_the_same_model_table(self) -> None:
        """The facts are the model's, not the route's.

        Both transports carry an effort word -- `reasoning_effort` on the
        OpenAI dialect, `output_config.effort` on the Anthropic one -- so the
        same table serves every HTTP provider the desktop offers.
        """

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings.update_keys(
                {
                    "ANTHROPIC_COMPAT_API_KEY": "compat-secret",
                    "ANTHROPIC_COMPAT_BASE_URL": "https://relay.example",
                    "LLM_DEFAULT_PROVIDER": "anthropic-compat",
                    "LLM_DEFAULT_MODEL": "claude-sonnet-5",
                }
            )
            catalog = _derived(temporary, "model_catalog.toml").read_text(encoding="utf-8")
            row = _only_row(catalog)
            self.assertEqual((row["provider_kind"], row["base_url"]), ("anthropic", "https://relay.example"))
            self.assertEqual(
                _spec_fields(row),
                ("Claude Sonnet 5", "claude-sonnet-5", 1000000, 128000, False, False, False, True, 1, 90),
            )

            from finesub.config import clear_config_cache
            from finesub.llm.routing.model_catalog import default_model_catalog

            clear_config_cache()
            default_model_catalog.cache_clear()
            entry = next(
                item
                for item in default_model_catalog()
                if item.api_model_id == "claude-sonnet-5" and item.base_url
            )
            self.assertEqual(entry.provider_kind, "anthropic")
            self.assertEqual(entry.max_output_tokens, 128_000)
            self.assertEqual(entry.thinking_levels, ("high", "medium", "low"))

    def test_every_launch_derives_the_catalog_afresh(self) -> None:
        """New model facts reach installs nobody re-saves settings on: nothing derived is kept."""

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings.update_keys(
                {
                    "OPENAI_COMPAT_API_KEY": "compat-secret",
                    "OPENAI_COMPAT_BASE_URL": "https://vendor.example/v1",
                    "LLM_DEFAULT_PROVIDER": "openai-compat",
                    "LLM_DEFAULT_MODEL": "deepseek-v4-pro",
                }
            )
            catalog = _derived(temporary, "model_catalog.toml")
            catalog.write_text(
                catalog.read_text(encoding="utf-8").replace("max_output_tokens = 256000", "max_output_tokens = 16384"),
                encoding="utf-8",
            )

            restarted = FineSubSettings(temporary)
            restarted.refresh_model_routes()
            self.assertIn("max_output_tokens = 256000", _derived(temporary, "model_catalog.toml").read_text(encoding="utf-8"))

    def test_a_correction_on_nonoka_cloud_is_not_proofread(self) -> None:
        from finesub.llm.routing.model_routes import install_runtime_preferred

        self.addCleanup(install_runtime_preferred, {})
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            _derive(temporary)
            _reset_engine_caches()
            self.assertEqual(correction_proofread({"difficulty": "quality"}), "auto")
            settings.set_cloud_account("https://cloud.example", "cloud-secret")
            settings.update_keys({"LLM_DEFAULT_PROVIDER": "nonoka-cloud", "LLM_DEFAULT_MODEL": "gpt-6.1-terra"})
            _derive(temporary)
            _reset_engine_caches()
            self.assertEqual(correction_proofread({"difficulty": "quality"}), "off")

    def test_unknown_model_row_clears_the_engines_refusal_line(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings.update_keys(
                {
                    "OPENAI_COMPAT_API_KEY": "compat-secret",
                    "OPENAI_COMPAT_BASE_URL": "https://vendor.example/v1",
                    "LLM_DEFAULT_PROVIDER": "openai-compat",
                    "LLM_DEFAULT_MODEL": "vendor-large",
                }
            )
            catalog = _derived(temporary, "model_catalog.toml").read_text(encoding="utf-8")
            # No display name to borrow. The effort word is sent: a model that
            # always thinks would otherwise run at its own default, and an
            # endpoint that refuses the field is asked again without it
            # (`tests/test_reasoning_effort_policy.py`). The two
            # window figures sit at FineSub 0.5.0's warning line rather than
            # under it: the engine refuses to start a run whose bound model
            # declares `max_output < 32,000`, and the old 16,384 placeholder
            # would have stopped every task pinned to an endpoint this table
            # does not recognise.
            self.assertEqual(
                _spec_fields(_only_row(catalog)),
                ("vendor-large", "vendor-large", 194000, 64000, False, False, False, True, 1, 70),
            )
            from finesub.llm.routing.capabilities import (
                WINDOW_REFUSE_INPUT,
                WINDOW_REFUSE_OUTPUT,
            )
            from nonoka_x.model_specs import UNKNOWN_MODEL_SPEC

            self.assertGreater(UNKNOWN_MODEL_SPEC.max_input_tokens, WINDOW_REFUSE_INPUT)
            self.assertGreater(
                UNKNOWN_MODEL_SPEC.max_output_tokens, WINDOW_REFUSE_OUTPUT
            )

    def test_muse_ember_is_sent_an_effort_under_every_spelling(self) -> None:
        from nonoka_x.model_specs import is_known_model, spec_for

        for model in ("muse-ember-1.1", "meta/muse-ember-1.1", "muse-ember-1-1"):
            with self.subTest(model):
                self.assertTrue(is_known_model(model))
                self.assertEqual(spec_for(model).thinking, "true")
                self.assertEqual(spec_for(model).max_output_tokens, 131_072)

    def test_models_finesub_also_packages_follow_its_rows(self) -> None:
        """A FineSub update that changes one of these rows is to be followed here, or the difference explained."""

        from finesub.llm.routing.model_catalog import default_model_catalog, parse_capability, parse_thinking

        from nonoka_x.model_specs import spec_for
        from nonoka_x.settings import _catalog_thinking

        _reset_engine_caches()
        packaged = {entry.fact_id: entry for entry in default_model_catalog()}
        for model, fact_id, checked in (
            # Codex's own window is smaller than the API's: effort and tier only.
            ("gpt-6-luna", "local-codex-gpt-6-luna", ()),
            ("gpt-6.1-terra", "local-codex-gpt-6_1-terra", ()),
            ("gpt-6.2-sol", "local-codex-gpt-6_2-sol", ()),
            ("claude-opus-5-5", "local-claude-opus", ("max_input_tokens", "max_output_tokens", "context_window")),
            ("claude-sonnet-5-5", "local-claude-sonnet", ("max_input_tokens", "max_output_tokens", "context_window")),
            ("claude-haiku-5-5", "local-claude-haiku", ("max_input_tokens", "max_output_tokens", "context_window")),
            ("deepseek-flash", "local-dsh-deepseek-v4_1-flash", ("max_input_tokens", "max_output_tokens", "context_window")),
            ("deepseek-v4-pro", "local-dsh-deepseek-v4-pro", ("max_input_tokens", "max_output_tokens", "context_window")),
        ):
            with self.subTest(model):
                spec, entry = spec_for(model), packaged[fact_id]
                self.assertEqual(parse_thinking(_catalog_thinking(spec.thinking), owner=model), entry.thinking_levels)
                self.assertEqual(parse_capability(spec.quality_score, owner=model), entry.capability)
                for field in checked:
                    self.assertEqual(getattr(spec, field), getattr(entry, field), field)

    def test_claude_5_models_are_not_taken_for_the_old_family(self) -> None:
        from nonoka_x.model_specs import spec_for

        for model, name, thinking in (
            # FineSub's advice for Sonnet 5.5 on the direct API (`docs/llm_harness_routing.md`), not its CLI row.
            ("claude-sonnet-5-5", "Claude Sonnet 5.5", "high,high,medium"),
            ("anthropic/claude-sonnet-5.5", "Claude Sonnet 5.5", "high,high,medium"),
            ("claude-haiku-5-5", "Claude Haiku 5.5", "xhigh,high,medium"),
            ("claude-fable-5-2", "Claude Fable 5", "true"),
        ):
            with self.subTest(model):
                spec = spec_for(model)
                self.assertEqual((spec.display_name, spec.thinking), (name, thinking))
                self.assertEqual((spec.max_input_tokens, spec.max_output_tokens), (1_000_000, 128_000))

    def test_models_declared_without_an_effort_still_get_none(self) -> None:
        from nonoka_x.model_specs import spec_for

        for model in ("gpt-4o", "qwen3-max", "kimi-k2", "claude-3-5-sonnet"):
            with self.subTest(model):
                self.assertEqual(spec_for(model).thinking, "false")

    def test_a_pinned_provider_is_the_whole_chain(self) -> None:
        """Upstream 0.5.0: a pin replaces the chain, it does not lead it.

        `0003-desktop-model-routing.patch` used to keep the packaged
        candidates behind an API provider's selection, so an audio or video
        window stayed routable when the user had pinned a text-only endpoint.
        Upstream took the overlay and ruled the other way
        (`_preferred_bindings`, owner decision 2026-08-28): a call the pinned
        model cannot serve fails loudly instead of being served by a provider
        nobody chose. Nonoka X follows it, and moves the moment of truth
        forward instead -- `route_media_warnings` refuses the combination in
        the settings panel rather than mid-run.
        """

        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            settings.update_keys(
                {
                    "OPENAI_COMPAT_API_KEY": "compat-secret",
                    "OPENAI_COMPAT_BASE_URL": "https://vendor.example/v1",
                    "LLM_DEFAULT_PROVIDER": "openai-compat",
                    "LLM_DEFAULT_MODEL": "vendor-large",
                }
            )

            from finesub.config import clear_config_cache
            from finesub.llm.routing.model_catalog import default_model_catalog
            from finesub.llm.routing.model_routes import default_model_routes

            clear_config_cache()
            default_model_catalog.cache_clear()
            default_model_routes.cache_clear()
            _derive(temporary)
            _reset_engine_caches()
            routes = default_model_routes()
            correction, _ = routes.resolve_binding(
                routes.active_preset_id, "correction-text", "quality"
            )
            self.assertEqual(len(correction.target_ids), 1)

    def test_compat_provider_without_a_base_url_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            with self.assertRaisesRegex(ValueError, "base URL is required"):
                settings.update_keys(
                    {
                        "ANTHROPIC_COMPAT_API_KEY": "compat-secret",
                        "LLM_DEFAULT_PROVIDER": "anthropic-compat",
                        "LLM_DEFAULT_MODEL": "vendor-sonnet",
                    }
                )

    def test_provider_without_a_key_cannot_be_routed_to(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
            os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
        ):
            settings = FineSubSettings(temporary)
            with self.assertRaisesRegex(ValueError, "API key is required"):
                settings.update_keys(
                    {"LLM_DEFAULT_PROVIDER": "openai", "LLM_DEFAULT_MODEL": "gpt-custom"}
                )

    def test_http_providers_with_native_search_wire_search_tool_and_pass_capability_check(self) -> None:
        from finesub.llm.routing.capabilities import validate_profile_capabilities
        from finesub.llm.routing.config import role_config_for
        from finesub.llm.routing.model_catalog import default_model_catalog
        from finesub.llm.routing.model_router import ModelRouter
        from finesub.llm.routing.model_routes import default_model_routes
        from finesub.llm.routing.profiles import resolve_profile

        cases = (
            ("deepseek", "DEEPSEEK_API_KEY", "deepseek-flash", "search_request", {"tools": [{"type": "deepseek_web_search"}]}),
            ("deepseek", "DEEPSEEK_API_KEY", "deepseek-v4-pro", "search_request", {"tools": [{"type": "deepseek_web_search"}]}),
            ("aliyun-bailian", "DASHSCOPE_API_KEY", "qwen4-max", "search_request", {"enable_search": True}),
            ("anthropic", "ANTHROPIC_API_KEY", "claude-sonnet-5", "web_search", {}),
        )
        for provider, key_name, model, expected_tool, expected_body in cases:
            with self.subTest(provider=provider, model=model), tempfile.TemporaryDirectory() as temporary, patch.dict(
                os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
            ):
                settings = FineSubSettings(temporary)
                snapshot = settings.update_keys({
                    key_name: f"{provider}-secret",
                    "LLM_DEFAULT_PROVIDER": provider,
                    "LLM_DEFAULT_MODEL": model,
                })
                provider_state = next(
                    item for item in snapshot["modelRouting"]["providers"] if item["id"] == provider
                )
                self.assertTrue(provider_state["supportsNativeSearch"])
                _derive(temporary)
                _reset_engine_caches()
                target_id = custom_target(provider, model)
                entry = next(item for item in default_model_catalog() if item.fact_id == target_id)
                self.assertTrue(entry.supports_native_search)
                self.assertEqual(entry.search_request_body, expected_body)
                routes = default_model_routes()
                self.assertEqual(routes.targets[target_id].native_search_tool, expected_tool)
                for group_id in ("correction-text", "research"):
                    plan = ModelRouter().plan(role_config_for(group_id, "quality"), native_search=True)
                    self.assertEqual(plan.candidates[0].endpoint.native_search_tool, expected_tool)
                validate_profile_capabilities(resolve_profile("text", "native", "quality", "parallel"))

        for provider, key_name, model, extra in (
            ("openai", "OPENAI_API_KEY", "gpt-6.2-sol", {}),
            ("kimi", "KIMI_API_KEY", "kimi-k3", {}),
            ("openai-compat", "OPENAI_COMPAT_API_KEY", "deepseek-flash", {"OPENAI_COMPAT_BASE_URL": "https://relay.example/v1"}),
            ("anthropic-compat", "ANTHROPIC_COMPAT_API_KEY", "claude-sonnet-5", {"ANTHROPIC_COMPAT_BASE_URL": "https://relay.example"}),
        ):
            with self.subTest(unsupported=provider), tempfile.TemporaryDirectory() as temporary, patch.dict(
                os.environ, {"FINESUB_ENV_PROTECT": "0"}, clear=False
            ):
                settings = FineSubSettings(temporary)
                snapshot = settings.update_keys({
                    key_name: f"{provider}-secret",
                    **extra,
                    "LLM_DEFAULT_PROVIDER": provider,
                    "LLM_DEFAULT_MODEL": model,
                })
                provider_state = next(
                    item for item in snapshot["modelRouting"]["providers"] if item["id"] == provider
                )
                self.assertFalse(provider_state["supportsNativeSearch"])
                _derive(temporary)
                _reset_engine_caches()
                target_id = custom_target(provider, model)
                entry = next(item for item in default_model_catalog() if item.fact_id == target_id)
                self.assertFalse(entry.supports_native_search)
                self.assertEqual(entry.search_request_body, {})


if __name__ == "__main__":
    unittest.main()
