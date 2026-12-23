"""The engine's own Codex login, kept in this package's data directory and offered by the settings page.

Codex reads the `AGENTS.md` in its home into every request, so FineSub runs its
calls from a home that holds only a login (`finesub.llm.agent.codex_login`),
and the calls that carry audio or video need that login. FineSub keeps the home
in its data root, which a package process has none of (`FINESUB_CHECKOUT_DATA`
is 0): `install_codex_login_policy` gives it one. Its messages name FineSub's
command line; here they name the settings page.

The core starts and stops the login itself (`command`), since it is a program
the user signs in through; this package only knows where and with what.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Mapping

#: What FineSub's messages tell the user to run.
WHERE = "设置 → 模型 → 本地 Codex → 登录"


def install_codex_login_policy(context: Mapping[str, Any]) -> None:
    from finesub import paths
    from finesub.llm.agent import codex_login

    data = (context.get("paths") or {}).get("package_data")
    if not data:
        return
    home = Path(data) / paths.CODEX_LOGIN_HOME_DIRNAME
    paths.resolve_codex_login_home = lambda: home
    codex_login.login_command = lambda: WHERE


def _installed() -> tuple[Any, list[str] | None, dict[str, str]]:
    """(the user's connection settings, the Codex command or None, the environment a call starts from)."""

    from finesub.llm.agent import codex_connection
    from finesub.llm.agent.local_agent import CodexDriverConfig, _resolve_shell_free_command, _sanitized_environment

    command = _resolve_shell_free_command(CodexDriverConfig().command)
    return codex_connection.read_connection(), list(command) if command else None, dict(_sanitized_environment())


def status() -> dict[str, Any]:
    """`{state, detail}`: `logged-in`, `logged-out`, `unneeded` (the user's own provider reads its key from the
    environment), `unknown` (Codex did not answer) or `missing` (no Codex)."""

    from finesub import paths
    from finesub.llm.agent import codex_login
    from finesub.llm.agent.codex_connection import CodexConnectionError

    try:
        connection, command, base = _installed()
    except CodexConnectionError as error:
        return {"state": "unknown", "detail": f"读不了你的 Codex 连接设置：{error}"}
    if command is None:
        return {"state": "missing", "detail": "没有安装 Codex"}
    if connection.credentials_from_env:
        return {"state": "unneeded", "detail": f"你的 Codex 提供商（{connection.provider}）从环境变量读密钥，不用单独登录"}
    home = paths.resolve_codex_login_home()
    if home is None:
        return {"state": "unknown", "detail": "没有数据目录"}
    found = codex_login.status(command, home, connection, base)
    state = "logged-in" if found.logged_in else "logged-out" if found.answered else "unknown"
    return {"state": state, "detail": found.detail}


def command(action: str) -> dict[str, Any]:
    """The command that logs the engine's Codex in or out, and the environment it runs in; the home is made and
    checked the way a call checks it."""

    from finesub import paths
    from finesub.llm.agent import codex_login
    from finesub.llm.agent.local_agent import _codex_login_home

    if action not in ("login", "logout"):
        raise ValueError(f"unknown Codex login action {action!r}")
    connection, found, base = _installed()
    if found is None:
        raise RuntimeError("没有安装 Codex，或者找不到它")
    home = _codex_login_home() if action == "login" else paths.resolve_codex_login_home()
    return {
        "command": [*found, *codex_login.connection_arguments(connection), action],
        "environment": codex_login.environment(home, base),
    }
