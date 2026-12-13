"""The editor's and plugins' single LLM calls (`finesub_correct.llm`, formerly `nonoka_x.llm_worker`).

The resident correction process answers each `llm.complete` with what
`Session.complete` returns, or `failure(exc)` (`finesub_correct.__main__`);
`run` below is that loop. The process itself is driven in
`tests/test_local_provider.py` (`LLMCallTests`).
"""

from __future__ import annotations

import contextlib
import io
import json
import sys
import types
import unittest
from enum import Enum
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

from finesub_correct import llm as llm_worker


class Role(str, Enum):
    LIGHTWEIGHT = "lightweight"
    GENERAL_CAPABLE = "general_capable"


class FakeClient:
    """Counts its own construction: one client is the point of the worker."""

    built = 0
    calls: list[tuple] = []
    instances: list["FakeClient"] = []

    def __init__(self, rate_limiter=None, max_retries=None) -> None:
        type(self).built += 1
        type(self).instances.append(self)
        self.rate_limiter = rate_limiter
        self.max_retries = max_retries
        self.closed = False
        self.answered = 0
        self.heuristic_seen: list[bool] = []

    def complete(self, role, messages, **kwargs):
        from finesub_correct import token_counter

        type(self).calls.append((role, messages, kwargs))
        self.answered += 1
        self.heuristic_seen.append(getattr(token_counter._STATE, "heuristic_depth", 0) > 0)
        if messages[-1]["content"] == "boom":
            raise RuntimeError("the endpoint refused: daily quota spent")
        return types.SimpleNamespace(
            content="answer",
            model="fixture-model",
            backend="fixture",
            fallback_used=False,
        )

    def close(self) -> None:
        self.closed = True


@contextlib.contextmanager
def engine():
    """The two engine modules the worker imports, and nothing else.

    The real ones sit behind `finesub.llm`, which drags in httpx and the whole
    routing package; the worker only ever touches `RoleClient`, `LLMRole` and
    the quota classifier, so those are what stand in here.
    """

    client_module = types.ModuleType("finesub.llm.client")
    client_module.RoleClient = FakeClient
    client_module.is_quota_or_rate_limit_error = lambda exc: "quota" in str(exc)
    config = types.ModuleType("finesub.llm.routing.config")
    config.LLMRole = Role
    limiter_module = types.ModuleType("finesub.llm.rate_limit")
    limiter_module.ModelRateLimiter = lambda enabled: types.SimpleNamespace(enabled=enabled)
    modules = {
        "finesub": types.ModuleType("finesub"),
        "finesub.llm": types.ModuleType("finesub.llm"),
        "finesub.llm.client": client_module,
        "finesub.llm.rate_limit": limiter_module,
        "finesub.llm.routing": types.ModuleType("finesub.llm.routing"),
        "finesub.llm.routing.config": config,
    }
    for name in ("finesub", "finesub.llm", "finesub.llm.routing"):
        modules[name].__path__ = []
    previous = {name: sys.modules.get(name) for name in modules}
    sys.modules.update(modules)
    FakeClient.built = 0
    FakeClient.calls = []
    FakeClient.instances = []
    try:
        yield
    finally:
        for name, value in previous.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


def run(requests: list[dict]) -> list[dict]:
    """The resident process's `llm.complete` loop: one answer per request, a failure being one too."""

    session = llm_worker.Session()
    answers = []
    old_stderr = sys.stderr
    try:
        sys.stderr = io.StringIO()
        for request in requests:
            try:
                answers.append(session.complete(json.loads(json.dumps(request))))
            except Exception as exc:  # noqa: BLE001 - as the process answers it
                answers.append(llm_worker.failure(exc))
    finally:
        sys.stderr = old_stderr
        session.close()
    return answers


def call(prompt: str, role: str = "lightweight") -> dict:
    return {"role": role, "messages": [{"role": "user", "content": prompt}], "max_tokens": 128}


class NoEligibleTargetError(RuntimeError):
    """Named as the engine's, carrying the route decision it attaches."""

    def __init__(self, *candidates: dict) -> None:
        super().__init__("No eligible target for role general_capable (provider_disabledx1).")
        self._harness_route_decision = {"candidates": list(candidates)}


class LLMWorkerTests(unittest.TestCase):
    def test_a_refused_cli_says_why_and_is_looked_at_again(self) -> None:
        refused = {"reason": "provider_disabled", "detail": "broken: agy hook"}
        error = NoEligibleTargetError(refused, dict(refused), {"reason": "daily_exhausted"})
        session = llm_worker.Session()
        with engine():
            first = session.client()
            first.complete = lambda *args, **kwargs: (_ for _ in ()).throw(error)
            with self.assertRaises(NoEligibleTargetError):
                session.complete(call("one"))
            message = llm_worker.failure(error)["error"]["message"]
            self.assertTrue(session.complete(call("two"))["ok"])
        self.assertTrue(first.closed)
        self.assertEqual(FakeClient.built, 2)
        self.assertTrue(message.startswith("broken: agy hook (No eligible target"), message)

    def test_repeated_calls_share_one_client(self) -> None:
        with engine():
            replies = run([call("one"), call("two")])
        self.assertEqual([reply["content"] for reply in replies], ["answer", "answer"])
        self.assertEqual(FakeClient.built, 1)

    def test_a_failed_call_is_a_reply_and_the_next_one_still_runs(self) -> None:
        """A spent key must not cost the caller the worker.

        Building the client is the expensive part, and the failure says nothing
        about the requests queued behind it -- so the exception becomes this
        call's answer and the loop carries on.
        """

        with engine():
            replies = run([call("boom"), call("after")])
        self.assertFalse(replies[0]["ok"])
        self.assertEqual(replies[0]["error"]["code"], "quota_exceeded")
        self.assertIn("daily quota spent", replies[0]["error"]["message"])
        self.assertTrue(replies[1]["ok"])

    def test_a_cooldown_free_call_gets_its_own_unlimited_client(self) -> None:
        with engine():
            replies = run([call("plain"), {**call("check"), "ignore_cooldown": True}, call("plain again")])
            normal, cooldown_free = FakeClient.instances
        self.assertTrue(all(reply["ok"] for reply in replies))
        self.assertIsNone(normal.rate_limiter)
        self.assertIsNone(normal.max_retries)
        self.assertEqual(normal.answered, 2)
        self.assertEqual(normal.heuristic_seen, [False, False])
        self.assertFalse(cooldown_free.rate_limiter.enabled)
        self.assertEqual(cooldown_free.max_retries, 0)
        self.assertEqual(cooldown_free.answered, 1)
        self.assertEqual(cooldown_free.heuristic_seen, [True])
        self.assertTrue(normal.closed and cooldown_free.closed)

    def test_an_unlisted_role_is_refused_without_reaching_the_engine(self) -> None:
        with engine():
            replies = run([call("one", role="audio_multimodal")])
        self.assertFalse(replies[0]["ok"])
        self.assertIn("role must be one of", replies[0]["error"]["message"])
        self.assertEqual(FakeClient.built, 0)

    def test_call_arguments_reach_the_client_unchanged(self) -> None:
        with engine():
            run([{**call("one", role="general_capable"), "temperature": 0.25}])
            role, messages, kwargs = FakeClient.calls[0]
        self.assertEqual(role, Role.GENERAL_CAPABLE)
        self.assertEqual(messages, [{"role": "user", "content": "one"}])
        self.assertEqual(kwargs, {"max_tokens": 128, "temperature": 0.25})


if __name__ == "__main__":
    unittest.main()
