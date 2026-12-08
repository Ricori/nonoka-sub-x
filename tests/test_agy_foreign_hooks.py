"""The user's own agy hooks beside FineSub's (`finesub_correct.agy_hooks`, GitHub issue 13)."""

from __future__ import annotations

import json
import subprocess
import uuid
from pathlib import Path

import pytest

from finesub.llm.agent import local_agent
from finesub_correct.agy_hooks import install_agy_hook_policy

Driver = local_agent.AgyLocalAgentDriver


@pytest.fixture(autouse=True)
def policy(monkeypatch):
    monkeypatch.setattr(Driver, "_hooks_command", Driver._hooks_command)
    monkeypatch.setattr(Driver, "_verify_hook_output", staticmethod(Driver._verify_hook_output))
    warnings: list[str] = []
    monkeypatch.setattr(local_agent, "_warn_readiness_once",
                        lambda driver, kind, message, *, impact: warnings.append(f"{kind}: {message}"))
    return warnings


def own(source: Path, **changes) -> dict:
    action = {"event": "PreToolUse", "matcher": "*", "type": "command",
              "command": local_agent.AGY_HOOK_COMMAND, "timeout_seconds": 10}
    return {"name": local_agent.AGY_HOOK_NAME, "enabled": True, "source": str(source), "actions": [action], **changes}


def foreign(tmp_path: Path, event: str, **changes) -> dict:
    return {"name": "mine", "enabled": True, "source": str(tmp_path / "plugins" / "hooks.json"),
            "actions": [{"event": event, "type": "command", "command": "x", "timeout_seconds": 10}], **changes}


def output(*hooks: dict) -> str:
    return "\n".join((
        json.dumps({"event": "init"}),
        json.dumps({"event": "command_result", "command": {"name": "hooks", "data": {"hooks": list(hooks)}}}),
    )) + "\n"


@pytest.mark.parametrize("event", ["SessionStart", "PostToolUse", "PreInvocation", "PostInvocation", "Stop"])
def test_hooks_that_do_not_gate_tools_are_accepted_in_any_order(tmp_path, policy, event):
    install_agy_hook_policy()
    source = tmp_path / "hooks.json"
    Driver._verify_hook_output(output(foreign(tmp_path, event), own(source)), source)
    Driver._verify_hook_output(output(own(source), foreign(tmp_path, event)), source)
    assert policy and all("mine" in warning for warning in policy)


@pytest.mark.parametrize("changes", [{}, {"name": local_agent.AGY_HOOK_NAME}, {"actions": None}])
def test_a_foreign_hook_that_could_gate_tools_is_refused_by_name(tmp_path, changes):
    install_agy_hook_policy()
    source = tmp_path / "hooks.json"
    hook = foreign(tmp_path, "PreToolUse", **changes)
    with pytest.raises(local_agent.LocalAgentPolicyViolationError, match=hook["name"]):
        Driver._verify_hook_output(output(own(source), hook), source)


def test_an_unknown_event_is_refused_and_a_disabled_hook_ignored(tmp_path, policy):
    install_agy_hook_policy()
    source = tmp_path / "hooks.json"
    with pytest.raises(local_agent.LocalAgentPolicyViolationError):
        Driver._verify_hook_output(output(own(source), foreign(tmp_path, "BrandNew")), source)
    Driver._verify_hook_output(output(own(source), foreign(tmp_path, "PreToolUse", enabled=False)), source)
    assert policy == []


def test_the_own_hook_is_checked_as_strictly_as_before(tmp_path):
    install_agy_hook_policy()
    source = tmp_path / "hooks.json"
    other = foreign(tmp_path, "Stop")
    for hooks in ((other,), (own(source), own(source), other), (own(source, enabled=False), other),
                  (own(source, actions=[]), other), (own(source), {**other, "source": ""})):
        with pytest.raises(local_agent.LocalAgentPolicyViolationError):
            Driver._verify_hook_output(output(*hooks), source)


def test_a_refused_project_is_kept_and_used_once_the_hook_is_gone(tmp_path, monkeypatch):
    records = tmp_path / "projects"
    records.mkdir()
    root = tmp_path / "agent-capsules"
    hooks = [own(root / ".agents" / "hooks.json"), foreign(tmp_path, "PreToolUse")]

    def command(self, project_root, *, project_id="", create=False, log_path=None, agent_name=""):
        lines = ["Language server version: 1.5.16"]
        if create:
            project_id = str(uuid.uuid4())
            (records / f"{project_id}.json").write_text("{}", encoding="utf-8")
            lines.append(f'project: created project "x" (id={project_id}) at x.json')
        log_path.write_text("\n".join(lines), encoding="utf-8")
        return subprocess.CompletedProcess([], 0, output(*hooks), "")

    monkeypatch.setattr(Driver, "_hooks_command", command)
    monkeypatch.setattr(Driver, "agy_project_records_dir", staticmethod(lambda: records))
    install_agy_hook_policy()
    install_agy_hook_policy()
    driver = object.__new__(Driver)
    driver._dropped_agent_projects = set()

    for _ in range(3):
        with pytest.raises(local_agent.LocalAgentPolicyViolationError, match="mine"):
            driver._ensure_project(root)
    assert len(list(records.iterdir())) == 1

    hooks.pop()
    project_id, _digest = driver._ensure_project(root)
    assert [path.stem for path in records.iterdir()] == [project_id]
