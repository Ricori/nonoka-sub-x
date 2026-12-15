"""How often an agy project is checked (`finesub_correct.agy_checks`)."""

from __future__ import annotations

import json
import os
import subprocess
import uuid

import pytest

from finesub.llm.agent import local_agent
from finesub_correct import agy_checks

Driver = local_agent.AgyLocalAgentDriver


@pytest.fixture
def agy(monkeypatch, tmp_path):
    """`agy.driver()` builds a driver on a fake agy; `agy.runs` lists its launches."""

    monkeypatch.setattr(Driver, "_check_project", Driver._check_project)
    monkeypatch.setattr(Driver, "_nonzero_exit", Driver._nonzero_exit)
    monkeypatch.setattr(agy_checks, "_PASSED", {})
    agy_checks.install_agy_check_policy()

    class Agy:
        root = tmp_path / "agent-capsules"
        config = tmp_path / "config"
        executable = tmp_path / "agy.exe"
        runs: list[str] = []
        agent_found = True

        def driver(self):
            driver = object.__new__(Driver)
            driver._resolved_command = (str(self.executable),)
            driver._hooks_command = self.command
            driver._verify_hook_output = lambda stdout, expected: None
            driver.agy_project_records_dir = lambda: self.config / "projects"
            driver._dropped_agent_projects = set()
            return driver

        def command(self, project_root, *, project_id="", create=False, log_path=None, agent_name=""):
            self.runs.append("register" if create else "check")
            lines = ["Language server version: 1.5.31"]
            if create:
                project_id = str(uuid.uuid4())
                (self.config / "projects" / f"{project_id}.json").write_text("{}", encoding="utf-8")
                lines.append(f'project: created project "x" (id={project_id}) at C:\\x.json')
            elif not self.agent_found:
                lines.append(f'Agent "{agent_name}" not found')
            log_path.write_text("\n".join(lines), encoding="utf-8")
            return subprocess.CompletedProcess([], 0, "", "")

        def ensure(self, driver=None, **kwargs):
            self.runs.clear()
            (driver or self.driver())._ensure_project(self.root, **kwargs)
            return list(self.runs)

    fake = Agy()
    (fake.config / "projects").mkdir(parents=True)
    fake.executable.write_bytes(b"agy")
    Agy.runs = []
    return fake


def test_a_passed_check_serves_later_calls_and_other_drivers(agy):
    assert agy.ensure() == ["register", "check"]
    assert agy.ensure() == []
    assert agy.ensure(agy.driver()) == []


@pytest.mark.parametrize("change", ["executable", "settings", "plugin", "protocol", "age", "failed call"])
def test_a_change_is_checked_again(agy, monkeypatch, change):
    agy.ensure(tool=True)
    kwargs = {}
    if change == "executable":
        agy.executable.write_bytes(b"agy, updated")
    elif change == "settings":
        (agy.config / "hooks.json").write_text("{}", encoding="utf-8")
    elif change == "plugin":
        (agy.config / "plugins" / "p").mkdir(parents=True)
        (agy.config / "plugins" / "p" / "hooks.json").write_text("{}", encoding="utf-8")
    elif change == "protocol":
        kwargs["protocol"] = "another task"
    elif change == "age":
        monkeypatch.setattr(agy_checks, "CHECK_LIFETIME_SECONDS", 0)
    else:
        capsule = type("Capsule", (), {"stderr_path": agy.root / "none", "episode_id": "e"})()
        agy.driver()._nonzero_exit(capsule, 3)
    assert agy.ensure(tool=True, **kwargs) == ["check"]


def test_a_lost_project_is_registered_without_a_check_first(agy):
    agy.ensure()
    for record in (agy.config / "projects").iterdir():
        os.remove(record)
    assert agy.ensure() == ["register", "check"]
    state = json.loads((agy.root / ".agents" / "finesub-project.json").read_text(encoding="utf-8"))
    assert (agy.config / "projects" / f"{state['project_id']}.json").is_file()


def test_a_failed_or_doubtful_check_is_not_reused(agy, monkeypatch):
    monkeypatch.setattr(local_agent, "_warn_readiness_once", lambda *args, **kwargs: None)
    agy.agent_found = False
    agy.ensure()
    assert agy.ensure() == ["check"]
    with pytest.raises(local_agent.LocalAgentPolicyViolationError):
        agy.ensure(tool=True)
    agy.agent_found = True
    assert "check" in agy.ensure(tool=True)
