"""The subtitle engine's own Codex login: where the correction package keeps it, and the sidecar signing in."""

from __future__ import annotations

import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from finesub_correct import codex_login as package
from nonoka_x.codex_login import CodexLogin


@pytest.fixture
def home(monkeypatch, tmp_path: Path) -> Path:
    from finesub import paths
    from finesub.llm.agent import codex_login

    monkeypatch.setattr(paths, "resolve_codex_login_home", paths.resolve_codex_login_home)
    monkeypatch.setattr(codex_login, "login_command", codex_login.login_command)
    package.install_codex_login_policy({"paths": {"package_data": str(tmp_path)}})
    return tmp_path / paths.CODEX_LOGIN_HOME_DIRNAME


def installed(monkeypatch, *, command=("codex",), credentials_from_env=False):
    connection = SimpleNamespace(credentials_from_env=credentials_from_env, provider="relay", overrides=('a="b"',))
    monkeypatch.setattr(package, "_installed", lambda: (connection, list(command) if command else None, {"PATH": "p"}))


def test_the_login_lives_in_the_package_s_data_and_messages_name_the_settings_page(home: Path) -> None:
    from finesub import paths
    from finesub.llm.agent import codex_login, local_agent

    assert paths.resolve_codex_login_home() == home
    assert codex_login.login_command() == package.WHERE
    assert local_agent.codex_login.login_command() == package.WHERE  # what a refused audio call says


@pytest.mark.parametrize("answered, logged_in, state", [
    (True, True, "logged-in"), (True, False, "logged-out"), (False, False, "unknown")])
def test_the_status_says_whether_there_is_a_login(home, monkeypatch, answered, logged_in, state) -> None:
    from finesub.llm.agent import codex_login

    installed(monkeypatch)
    asked = []
    monkeypatch.setattr(codex_login, "status", lambda command, where, *_: asked.append((command, where)) or (
        codex_login.LoginStatus(logged_in, "said", answered)))
    assert package.status() == {"state": state, "detail": "said"} and asked == [(["codex"], home)]


def test_no_codex_and_a_provider_with_its_key_in_the_environment_need_no_login(home, monkeypatch) -> None:
    installed(monkeypatch, command=None)
    assert package.status()["state"] == "missing"
    with pytest.raises(RuntimeError, match="没有安装 Codex"):
        package.command("login")
    installed(monkeypatch, credentials_from_env=True)
    assert package.status()["state"] == "unneeded"


def test_the_command_signs_in_to_that_home_with_the_user_s_connection(home, monkeypatch) -> None:
    installed(monkeypatch)
    told = package.command("login")
    assert told["command"] == ["codex", "--config", 'a="b"', "login"]
    assert told["environment"] == {"PATH": "p", "CODEX_HOME": str(home)} and home.is_dir()
    assert package.command("logout")["command"][-1] == "logout"
    with pytest.raises(ValueError):
        package.command("status")


def wait(condition) -> None:
    until = time.monotonic() + 20
    while not condition():
        assert time.monotonic() < until
        time.sleep(0.02)


def test_the_sidecar_runs_one_sign_in_at_a_time_and_can_end_it() -> None:
    code = ("import sys, time\nprint('If your browser did not open, go to https://auth.example/x?y=1.', flush=True)\n"
            "time.sleep(60)")
    asked = []

    def ask(op, payload):
        asked.append(op)
        if op == "codex.status":
            return {"state": "logged-out", "detail": ""}
        return {"command": [sys.executable, "-c", code], "environment": {}}

    login = CodexLogin(ask)
    assert login.act("login")["running"]
    wait(lambda: login.status()["url"])
    assert login.status()["url"] == "https://auth.example/x?y=1"
    login.act("login")
    assert asked.count("codex.command") == 1
    assert login.act("cancel") == {"state": "logged-out", "detail": "", "running": False, "url": ""}
    with pytest.raises(ValueError):
        login.act("dance")
