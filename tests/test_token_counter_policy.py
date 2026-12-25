"""Token counting policy in the correction adapter (`finesub_correct.token_counter`)."""

from __future__ import annotations

import threading
import time
import types
from contextlib import contextmanager

import httpx
import pytest

from finesub import api_http
from finesub.llm import token_budget
from finesub_correct.token_counter import (
    API_COUNTER_RETRY_SECONDS,
    LOCAL_COUNTER_TIMEOUT_SECONDS,
    _INSTALLED_ATTRIBUTE,
    heuristic_token_counting,
    install_token_counter_policy,
    reset_api_counter_rest,
)


@pytest.fixture(autouse=True)
def restore_token_budget(monkeypatch):
    monkeypatch.setattr(token_budget, "default_token_counter", token_budget.default_token_counter)
    # An earlier test may have installed the policy already; without this mark the install below is not skipped.
    monkeypatch.delattr(token_budget.default_token_counter, _INSTALLED_ATTRIBUTE, raising=False)
    monkeypatch.setattr(
        token_budget.GeminiCountTokensCounter,
        "_count_parts_api",
        token_budget.GeminiCountTokensCounter._count_parts_api,
    )
    reset_api_counter_rest()
    yield
    reset_api_counter_rest()


def test_heuristic_token_counting_bypasses_local_and_api_counters(monkeypatch):
    install_token_counter_policy()
    monkeypatch.setattr(
        token_budget.LocalGeminiTokenCounter,
        "count_text",
        lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("local tokcount must not run")),
    )
    monkeypatch.setattr(
        token_budget.GeminiCountTokensCounter,
        "count_text",
        lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("remote countTokens must not run")),
    )

    with heuristic_token_counting():
        counter = token_budget.default_token_counter()
        assert len(counter.counters) == 1
        assert isinstance(counter.counters[0], token_budget.HeuristicTokenCounter)
        assert counter.count_text("Reply with the single word: OK") > 0

    normal = token_budget.default_token_counter()
    assert any(isinstance(item, token_budget.LocalGeminiTokenCounter) for item in normal.counters)
    for item in normal.counters:
        if isinstance(item, token_budget.LocalGeminiTokenCounter):
            assert item.timeout_seconds <= LOCAL_COUNTER_TIMEOUT_SECONDS


def test_count_tokens_api_enforces_hard_deadline_and_rests_per_route(monkeypatch):
    now = [100.0]
    breaker = api_http.HostBreaker(clock=lambda: now[0])
    route = [api_http.Route(key="direct", label="直连")]
    monkeypatch.setattr(api_http, "current_route", lambda: route[0])
    install_token_counter_policy(deadline_seconds=0.25)

    release = threading.Event()
    calls = 0

    class HangingClient:
        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def post(self, *_args, **_kwargs):
            nonlocal calls
            calls += 1
            release.wait(timeout=5.0)
            return types.SimpleNamespace(status_code=200, json=lambda: {"totalTokens": 42}, text="")

    counter = token_budget.GeminiCountTokensCounter(
        api_key="AIza-test",
        client_factory=lambda **_kwargs: HangingClient(),
        breaker=breaker,
    )

    started = time.monotonic()
    try:
        with pytest.raises(httpx.ConnectTimeout, match="timed out after 0.25s"):
            counter.count_text("first")
        elapsed = time.monotonic() - started
        assert elapsed < 1.2
        assert calls == 1

        # Second call on the same route fails immediately without starting another HTTP request.
        started2 = time.monotonic()
        with pytest.raises(httpx.ConnectTimeout, match="resting"):
            counter.count_text("second")
        assert time.monotonic() - started2 < 0.1
        assert calls == 1

        # Switching to a different route (e.g. turning on a proxy) tries immediately.
        route[0] = api_http.Route(key="proxy:http://127.0.0.1:7890", label="经代理 http://127.0.0.1:7890")
        release.set()
        assert counter.count_text("third") == 42
        assert calls == 2

        # Back on direct after the rest interval expires, it tries again and clears rest on success.
        route[0] = api_http.Route(key="direct", label="直连")
        now[0] += API_COUNTER_RETRY_SECONDS + 1.0
        assert counter.count_text("fourth") == 42
        assert calls == 3
    finally:
        release.set()


def test_count_tokens_api_keeps_key_error_and_redacts_http_errors(monkeypatch):
    breaker = api_http.HostBreaker()
    monkeypatch.setattr(api_http, "current_route", lambda: api_http.Route(key="direct", label="直连"))
    install_token_counter_policy(deadline_seconds=1.0)

    # Missing key error still fires before any network or route logic.
    missing = token_budget.GeminiCountTokensCounter(breaker=breaker)
    monkeypatch.setattr(missing, "_api_key", lambda: (_ for _ in ()).throw(RuntimeError("No enabled Gemini provider")))
    with pytest.raises(RuntimeError, match="No enabled Gemini provider"):
        missing.count_text("hello")

    # Non-2xx response redacts the key and does not trigger connect-failure rest.
    calls = 0

    class ErrorClient:
        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def post(self, *_args, **_kwargs):
            nonlocal calls
            calls += 1
            return types.SimpleNamespace(status_code=403, text="bad key AIza-secret-value")

    failing = token_budget.GeminiCountTokensCounter(
        api_key="AIza-secret-value",
        client_factory=lambda **_kwargs: ErrorClient(),
        breaker=breaker,
    )
    with pytest.raises(RuntimeError, match=r"HTTP 403.*\[redacted\]") as caught:
        failing.count_text("a")
    assert "AIza-secret-value" not in str(caught.value)
    with pytest.raises(RuntimeError, match="HTTP 403"):
        failing.count_text("b")
    assert calls == 2


def test_fallback_counter_degrades_quickly_when_tokcount_missing_and_google_blocked(monkeypatch):
    breaker = api_http.HostBreaker()
    monkeypatch.setattr(api_http, "current_route", lambda: api_http.Route(key="direct", label="直连"))
    monkeypatch.setattr(token_budget, "_warn_heuristic_once", lambda _errors: None)
    install_token_counter_policy(deadline_seconds=0.2)

    release = threading.Event()
    api_calls = 0

    @contextmanager
    def hanging_client(**_kwargs):
        nonlocal api_calls
        api_calls += 1

        class Client:
            def post(self, *_a, **_k):
                release.wait(timeout=5.0)
                raise AssertionError("should have timed out")

        yield Client()

    fallback = token_budget.FallbackTokenCounter(
        counters=(
            token_budget.LocalGeminiTokenCounter(exe_path=""),
            token_budget.GeminiCountTokensCounter(api_key="AIza-test", client_factory=hanging_client, breaker=breaker),
            token_budget.HeuristicTokenCounter(),
        )
    )
    try:
        t0 = time.monotonic()
        assert fallback.count_text("hello world") > 0
        assert fallback.last_source == "heuristic"
        assert time.monotonic() - t0 < 1.0
        assert api_calls == 1

        t1 = time.monotonic()
        assert fallback.count_text("another prompt") > 0
        assert time.monotonic() - t1 < 0.1
        assert api_calls == 1
    finally:
        release.set()
