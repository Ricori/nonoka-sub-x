"""A local CLI FineSub has set aside (`finesub_correct.agent_freeze`), through the real client and router."""

from __future__ import annotations

import importlib.util
import os
import sys
from types import SimpleNamespace

import pytest

from finesub import reporting
from finesub.llm import client as client_module
from finesub.llm.agent import agent_quota
from finesub.llm.agent.local_agent import LocalAgentQuotaError, LocalAgentTransientError
from finesub.llm.routing import model_router
from finesub.llm.routing.config import LLMRole
from finesub_correct import __main__ as process, bridge, llm as llm_worker
from finesub_correct.agent_freeze import install_agent_freeze_policy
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
    monkeypatch.setattr(role_client, "complete", role_client.complete)
    monkeypatch.setattr(role_client, "ensure_eligible_target", role_client.ensure_eligible_target)
    monkeypatch.setattr(model_router, "candidate_out_of_quota", model_router.candidate_out_of_quota)
    monkeypatch.setattr(agent_quota, "evaluate_agent_failure", agent_quota.evaluate_agent_failure)
    install_agent_freeze_policy()
    yield state
    bridge.forget_read_configuration()


def freeze() -> None:
    agent_quota.default_ledger().freeze(POOL, seconds=7200, reason="usage limit, token sk-topsecret1234567890")


def frozen() -> bool:
    return agent_quota.default_ledger().is_frozen(POOL)


def request(**changes) -> dict:
    return {"role": "general_capable", "messages": MESSAGES, "max_tokens": 16, **changes}


def test_a_set_aside_cli_is_named_with_when_it_returns_and_why(cli):
    freeze()
    with pytest.raises(client_module.NoEligibleTargetError) as caught:
        client_module.RoleClient().complete(LLMRole.GENERAL_CAPABLE, MESSAGES)
    details = llm_worker.refusal_details(caught.value)
    assert "Codex" in details and "已暂停到" in details and "usage limit" in details
    assert "sk-topsecret" not in details
    assert cli.calls == 0


def test_a_failed_task_leads_with_the_reason(cli, monkeypatch):
    served = {}
    monkeypatch.setattr(process, "serve", lambda handlers, **kwargs: served.update(kwargs) or 0)
    process.main([])
    freeze()
    with pytest.raises(client_module.NoEligibleTargetError) as caught:
        client_module.RoleClient().complete(LLMRole.GENERAL_CAPABLE, MESSAGES)
    message = served["describe_error"](caught.value)["formatted"]
    assert message.startswith("本地模型不可用：") and "已暂停到" in message
    assert "NoEligibleTargetError" in message


def test_the_check_before_auxiliary_work_says_it_too(cli):
    freeze()
    with pytest.raises(RuntimeError) as caught:
        client_module.RoleClient().ensure_eligible_target(LLMRole.GENERAL_CAPABLE)
    assert "已暂停到" in llm_worker.refusal_details(caught.value)


def test_a_model_test_calls_a_set_aside_cli_and_success_lifts_the_freeze(cli):
    freeze()
    session = llm_worker.Session()
    with pytest.raises(client_module.NoEligibleTargetError):
        session.complete(request())
    assert session.complete(request(ignore_cooldown=True))["content"] == "OK"
    assert not frozen()
    assert session.complete(request())["content"] == "OK"
    session.close()


@pytest.mark.parametrize("error", [LocalAgentQuotaError("spent"), LocalAgentTransientError("no answer")])
def test_failed_model_tests_set_no_cli_aside(cli, error):
    cli.answer = error
    session = llm_worker.Session()
    for _ in range(3):
        with pytest.raises(type(error)):
            session.complete(request(ignore_cooldown=True))
    session.close()
    assert not frozen()
    assert cli.calls == 3


def test_a_failed_task_still_sets_the_cli_aside(cli):
    cli.answer = LocalAgentQuotaError("spent")
    with pytest.raises(LocalAgentQuotaError):
        client_module.RoleClient().complete(LLMRole.GENERAL_CAPABLE, MESSAGES)
    assert frozen()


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
