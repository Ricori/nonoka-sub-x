"""A local CLI is never set aside (`finesub_correct.agent_freeze`), through the real client and router."""

from __future__ import annotations

from datetime import datetime, timedelta
import importlib.util
import json
import os
import sys
from types import SimpleNamespace

import pytest

from finesub import reporting
from finesub.llm import client as client_module
from finesub.llm.agent import agent_paths, agent_quota
from finesub.llm.agent.local_agent import LocalAgentQuotaError, LocalAgentTransientError
from finesub.llm.routing import model_router
from finesub.llm.routing.config import LLMRole
from finesub_correct import bridge, llm as llm_worker
from finesub_correct.agent_freeze import install_agent_freeze_policy
from finesub_correct.failures import describe_failure
from finesub_correct.net_diagnostics import format_exception_diagnostics, install_tqdm_policy

POOL = "LOCAL_CODEX"
MESSAGES = [{"role": "user", "content": "hi"}]


class Driver:
    driver_id = "codex"
    display_name = "Codex"
    config = SimpleNamespace(model="", min_version="")

    def probe(self, refresh: bool = False):
        return SimpleNamespace(available=True)

    def meets_requirements(self, probe, *, native_search: bool = False) -> bool:
        return True


@pytest.fixture
def cli(monkeypatch, tmp_path):
    """The global model on a local Codex; `cli.answer` is what its CLI does when called."""

    for name in [name for name in os.environ if name.startswith("FINESUB_")]:
        monkeypatch.delenv(name)
    for name, value in bridge.file_variables(tmp_path).items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("FINESUB_STATE_FILE", str(tmp_path / "state"))
    monkeypatch.setattr(agent_quota, "_LEDGER", None)
    bridge.forget_read_configuration()
    from finesub.llm.routing.model_routes import load_model_routes

    target = next(
        item.id for item in load_model_routes(user_config={}).targets.values()
        if item.backend == "local_agent" and "codex" in item.id
    )
    (tmp_path / bridge.CONFIG_NAME).write_text(
        f'[llm.preferred_targets]\nresearch = "{target}"\ncorrection-text = "{target}"\n', encoding="utf-8"
    )
    bridge.forget_read_configuration()

    state = SimpleNamespace(calls=0, answer=None)
    role_client = client_module.RoleClient

    def run(self, *args, **kwargs):
        state.calls += 1
        if isinstance(state.answer, Exception):
            raise state.answer
        result = SimpleNamespace(content="OK", reported_model=kwargs["model"], usage={}, execution_attempt={},
                                 episode_id="e", normalized_events=(), prior_attempts=())
        return result, [], False

    monkeypatch.setattr(role_client, "_run_local_agent", run)
    monkeypatch.setattr(role_client, "_local_driver_for_model", lambda self, model, tier="": Driver())
    # Put back what the policy replaces.
    ledger = agent_quota.AgentQuotaLedger
    monkeypatch.setattr(ledger, "frozen_until", ledger.frozen_until)
    monkeypatch.setattr(agent_quota, "evaluate_agent_failure", agent_quota.evaluate_agent_failure)
    monkeypatch.setattr(agent_quota, "evaluate_fallback_switch", agent_quota.evaluate_fallback_switch)
    install_agent_freeze_policy()
    yield state
    bridge.forget_read_configuration()


SPENT = "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade. Resets in 164h45m24s."


def request(**changes) -> dict:
    return {"role": "general_capable", "messages": MESSAGES, "max_tokens": 16, **changes}


def exited(**attempt) -> LocalAgentTransientError:
    error = LocalAgentTransientError("Codex CLI exited with status 3 (capsule c; inspect events/stderr.log)")
    error._harness_execution_attempts = [attempt]
    return error


def test_a_freeze_left_on_disk_is_ignored(cli):
    agent_quota.default_ledger().freeze(POOL, seconds=7200, reason="usage limit")
    session = llm_worker.Session()
    assert session.complete(request())["content"] == "OK"
    session.close()
    assert cli.calls == 1


@pytest.mark.parametrize("probe", [False, True])
@pytest.mark.parametrize("error", [LocalAgentQuotaError("spent"), LocalAgentTransientError("no answer")])
def test_failures_never_set_a_cli_aside(cli, error, probe):
    session = llm_worker.Session()
    cli.answer = error
    for _ in range(3):
        with pytest.raises(type(error)):
            session.complete(request(ignore_cooldown=probe))
    # One call each: no quota probe either.
    assert cli.calls == 3
    cli.answer = None
    assert session.complete(request())["content"] == "OK"
    session.close()


def test_a_spent_allowance_is_a_quota_error_with_its_reset_time(cli):
    cli.answer = exited(vendor_error=SPENT)
    with pytest.raises(LocalAgentQuotaError) as caught:
        client_module.RoleClient().complete(LLMRole.GENERAL_CAPABLE, MESSAGES)
    resets = (datetime.now() + timedelta(hours=164, minutes=45, seconds=24)).strftime("%m-%d")
    assert str(caught.value).startswith(f"Codex 额度已用完，约 {resets} ")
    assert model_router.classify_failure(caught.value) is model_router.FailureKind.QUOTA

    reply = llm_worker.failure(caught.value)["error"]
    assert reply["code"] == "quota_exceeded"
    assert reply["message"].startswith("Codex 额度已用完") and "Individual quota reached" in reply["message"]
    task = describe_failure(caught.value)["formatted"]
    assert "额度已用完" in task and "Individual quota reached" in task


def test_agys_error_is_read_from_stderr_when_the_events_have_none(cli, monkeypatch, tmp_path):
    (tmp_path / "events").mkdir()
    (tmp_path / "events" / "stderr.log").write_text(
        "error: Individual quota reached.\nAGY_ERROR: " + json.dumps({"short_error": SPENT, "status": "X"}) + "\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(agent_paths, "resolve_evidence_locator", lambda locator: tmp_path)
    cli.answer = exited(evidence_locator={"episode_id": "c"})
    with pytest.raises(LocalAgentQuotaError) as caught:
        client_module.RoleClient().complete(LLMRole.GENERAL_CAPABLE, MESSAGES)
    assert "Individual quota reached" in llm_worker.failure(caught.value)["error"]["message"]


def test_another_cli_error_is_quoted_and_stays_transient(cli):
    cli.answer = exited(vendor_error="Eligibility check failed: EOF")
    with pytest.raises(LocalAgentTransientError) as caught:
        client_module.RoleClient().complete(LLMRole.GENERAL_CAPABLE, MESSAGES)
    reply = llm_worker.failure(caught.value)["error"]
    assert reply["code"] == "llm_failed"
    assert reply["message"].startswith("Eligibility check failed: EOF (Codex CLI exited")


def test_a_paid_twin_that_answered_costs_no_probe(cli):
    assert agent_quota.evaluate_fallback_switch(pool=POOL, ping=lambda: pytest.fail("probed")) is None


def test_a_missing_tqdm_is_not_the_cause_of_a_failure(monkeypatch):
    monkeypatch.setattr(reporting, "_disabled_tqdm", reporting._disabled_tqdm)
    real = importlib.util.find_spec
    monkeypatch.setattr(importlib.util, "find_spec", lambda name, *rest: None if name == "tqdm" else real(name, *rest))
    for name in ("tqdm", "tqdm.std"):
        monkeypatch.setitem(sys.modules, name, None)

    def failure() -> str:
        with pytest.raises(RuntimeError) as caught, reporting.quieted_libraries("normal"):
            raise RuntimeError("the real failure")
        return format_exception_diagnostics(caught.value)

    assert "tqdm" in failure()
    install_tqdm_policy()
    assert "tqdm" not in failure()
