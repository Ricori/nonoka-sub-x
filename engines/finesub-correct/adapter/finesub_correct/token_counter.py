"""Keep token counting from stalling LLM calls, without modifying locked FineSub files.

Two failure modes on machines without direct Google access (or without a
runnable `tokcount` binary):

1. Settings-page model tests (`ignore_cooldown=True`) only send a tiny probe
   prompt, yet `RoleClient.complete` still ran `default_token_counter()`, which
   fell through to `GeminiCountTokensCounter` whenever `GEMINI_FREE` was saved
   -- even when testing Nonoka Cloud or another non-Gemini provider.
2. `GeminiCountTokensCounter._count_parts_api` relied on httpx's per-address
   `connect=5s` timeout plus a retry, with no wall-clock deadline. Against a
   blocked `generativelanguage.googleapis.com` resolving to multiple IPs, one
   count could sit for 20-40+ seconds -- long enough to trip the sidecar's 35s
   model-test timeout before the real provider was ever contacted.

This policy:
- lets callers (model tests) enter `heuristic_token_counting()` so
  `default_token_counter()` returns `HeuristicTokenCounter` directly;
- bounds every `GeminiCountTokensCounter._count_parts_api` call by a hard
  wall-clock deadline (using FineSub's socket teardown) and rests per
  `(breaker, route)` on connect/timeout failure so repeated calls fall back to
  the heuristic immediately;
- caps `LocalGeminiTokenCounter.timeout_seconds` so a hung `tokcount` binary
  cannot stall a call for 60 seconds either.
"""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import os
import threading
import time
from typing import Any, Iterator, Mapping
from weakref import WeakKeyDictionary

_INSTALLED_ATTRIBUTE = "_nonoka_token_counter_policy"
_STATE = threading.local()

#: Hard wall-clock deadline for one optional Gemini `countTokens` API call,
#: covering DNS, every resolved IP, TLS and the response body together.
COUNT_TOKENS_DEADLINE_SECONDS = 8.0
#: Local `tokcount` answers in milliseconds; waiting 30s x 2 on a hung binary
#: would stall the caller before falling back.
LOCAL_COUNTER_TIMEOUT_SECONDS = 8.0
#: After a connect/timeout failure on a route, rest before trying `countTokens`
#: again (matching `_LocalTokenCounterService`), doubling up to the cap.
API_COUNTER_RETRY_SECONDS = 30.0
API_COUNTER_RETRY_MAX_SECONDS = 600.0
_JOIN_SLICE_SECONDS = 0.2


@dataclass
class _ApiRestState:
    resting_until: float = 0.0
    rest_seconds: float = API_COUNTER_RETRY_SECONDS


_REST_LOCK = threading.Lock()
_REST_BY_BREAKER: WeakKeyDictionary[Any, dict[tuple[int, str], _ApiRestState]] = WeakKeyDictionary()


def reset_api_counter_rest() -> None:
    """Forget all per-route `countTokens` rest windows (for tests)."""

    with _REST_LOCK:
        _REST_BY_BREAKER.clear()


@contextmanager
def heuristic_token_counting() -> Iterator[None]:
    """Use `HeuristicTokenCounter` directly on this thread without `tokcount` or network calls."""

    depth = getattr(_STATE, "heuristic_depth", 0)
    _STATE.heuristic_depth = depth + 1
    try:
        yield
    finally:
        _STATE.heuristic_depth = depth


def _rest_state(breaker: Any, route_key: str) -> _ApiRestState:
    table = _REST_BY_BREAKER.setdefault(breaker, {})
    return table.setdefault((os.getpid(), route_key), _ApiRestState())


def _remaining_rest(breaker: Any, route_key: str, now: float) -> float:
    with _REST_LOCK:
        state = _REST_BY_BREAKER.get(breaker, {}).get((os.getpid(), route_key))
        if state is None or now >= state.resting_until:
            return 0.0
        return state.resting_until - now


def _note_api_failure(breaker: Any, route_key: str, now: float) -> None:
    with _REST_LOCK:
        state = _rest_state(breaker, route_key)
        state.resting_until = now + state.rest_seconds
        state.rest_seconds = min(state.rest_seconds * 2, API_COUNTER_RETRY_MAX_SECONDS)


def _note_api_success(breaker: Any, route_key: str) -> None:
    with _REST_LOCK:
        state = _REST_BY_BREAKER.get(breaker, {}).get((os.getpid(), route_key))
        if state is not None:
            state.resting_until = 0.0
            state.rest_seconds = API_COUNTER_RETRY_SECONDS


def _effective_deadline(timeout: Any, cap: float, timeout_type: type[Any]) -> float:
    if isinstance(timeout, (int, float)) and timeout > 0:
        return min(float(timeout), cap)
    if isinstance(timeout, timeout_type):
        read = timeout.read
        if isinstance(read, (int, float)) and read > 0:
            return min(float(read), cap)
        candidates = [
            float(value)
            for value in (timeout.connect, timeout.write, timeout.pool)
            if isinstance(value, (int, float)) and value > 0
        ]
        if candidates:
            return min(max(candidates), cap)
    return cap


def install_token_counter_policy(
    *,
    deadline_seconds: float = COUNT_TOKENS_DEADLINE_SECONDS,
    local_timeout_seconds: float = LOCAL_COUNTER_TIMEOUT_SECONDS,
) -> None:
    """Bound optional token counting and allow model tests to bypass external counters."""

    try:
        import httpx
        from finesub.api_http import (
            Gate,
            HostUnreachableError,
            current_route,
            is_connect_failure,
            start_reach,
        )
        from finesub.llm import http as llm_http
        from finesub.llm import token_budget
    except ImportError:
        return

    original_default = token_budget.default_token_counter
    if getattr(original_default, _INSTALLED_ATTRIBUTE, False):
        return

    def default_token_counter(*args: Any, **kwargs: Any) -> Any:
        if getattr(_STATE, "heuristic_depth", 0) > 0:
            return token_budget.FallbackTokenCounter(
                counters=(token_budget.HeuristicTokenCounter(),),
                chain_source="heuristic",
            )
        fallback = original_default(*args, **kwargs)
        for counter in getattr(fallback, "counters", ()):
            if isinstance(counter, token_budget.LocalGeminiTokenCounter):
                counter.timeout_seconds = min(counter.timeout_seconds, local_timeout_seconds)
        return fallback

    def _count_parts_api(self: Any, parts: list[Mapping[str, str]]) -> int:
        # Must stay first so "no Gemini API key" errors match upstream verbatim.
        api_key = self._api_key()
        url = (
            f"https://generativelanguage.googleapis.com/{self.api_version}/models/"
            f"{self.model_name}:countTokens"
        )
        payload = {"contents": [{"role": "user", "parts": list(parts)}]}
        route = current_route()
        gate = self.breaker.gate_optional(token_budget.COUNT_TOKENS_HOST, route)
        if gate is Gate.SKIP:
            raise HostUnreachableError(token_budget.COUNT_TOKENS_HOST, route)

        now = self.breaker.now()
        if gate is Gate.ALLOW:
            remaining_rest = _remaining_rest(self.breaker, route.key, now)
            if remaining_rest > 0:
                raise httpx.ConnectTimeout(
                    f"Gemini countTokens resting for another {remaining_rest:.0f}s ({route.label})"
                )

        deadline = _effective_deadline(self.timeout, deadline_seconds, httpx.Timeout)
        request_timeout = httpx.Timeout(deadline, connect=min(5.0, deadline))
        teardown = llm_http._Teardown(deadline)
        outcome: dict[str, Any] = {}

        def attempt() -> None:
            try:
                with self.client_factory(timeout=request_timeout) as client:
                    if isinstance(client, httpx.Client):
                        teardown.adopt_client(client)
                        response = client.post(
                            url,
                            json=payload,
                            headers={"x-goog-api-key": api_key},
                            extensions={"trace": teardown.trace},
                        )
                    else:
                        response = client.post(
                            url,
                            json=payload,
                            headers={"x-goog-api-key": api_key},
                        )
                outcome["response"] = response
            except BaseException as exc:  # handed back to caller thread
                outcome["error"] = exc

        with self.breaker.probing(token_budget.COUNT_TOKENS_HOST, route, gate):
            reach = start_reach(url, breaker=self.breaker, route=route)
            worker = threading.Thread(target=attempt, name="nonoka-count-tokens", daemon=True)
            worker.start()
            try:
                while worker.is_alive():
                    remaining = teardown.deadline_at - time.monotonic()
                    if remaining <= 0:
                        break
                    worker.join(min(remaining, _JOIN_SLICE_SECONDS))
            except BaseException:
                teardown.cut()
                raise

            if worker.is_alive():
                teardown.cut()
                exc = httpx.ConnectTimeout(
                    f"Gemini countTokens timed out after {deadline:g}s ({route.label})"
                )
                reach.failed(exc)
                _note_api_failure(self.breaker, route.key, self.breaker.now())
                raise exc

            error = outcome.get("error")
            if error is not None:
                if isinstance(error, llm_http.DeadlineExceeded) or teardown.expired():
                    error = httpx.ConnectTimeout(
                        f"Gemini countTokens timed out after {deadline:g}s ({route.label})"
                    )
                if isinstance(error, httpx.HTTPStatusError):
                    reach.reached()
                    _note_api_success(self.breaker, route.key)
                else:
                    reach.failed(error)
                    if is_connect_failure(error) or isinstance(error, httpx.TimeoutException):
                        _note_api_failure(self.breaker, route.key, self.breaker.now())
                raise error

            response = outcome["response"]
            reach.reached()
            _note_api_success(self.breaker, route.key)
            if response.status_code >= 400:
                body = response.text.replace(api_key, "[redacted]")[:500]
                raise RuntimeError(f"Gemini countTokens failed with HTTP {response.status_code}: {body}")
            return int(response.json()["totalTokens"])

    setattr(default_token_counter, _INSTALLED_ATTRIBUTE, True)
    setattr(_count_parts_api, _INSTALLED_ATTRIBUTE, True)
    token_budget.default_token_counter = default_token_counter
    token_budget.GeminiCountTokensCounter._count_parts_api = _count_parts_api
