"""Check an agy project less often, without modifying locked FineSub files.

FineSub runs `agy /hooks` before every call to see that its tool guard is in
force. Each run signs in again and takes 4-5 seconds.
"""

from __future__ import annotations

import functools
import hashlib
from pathlib import Path
import time
from typing import Any, Mapping

_INSTALLED_ATTRIBUTE = "_nonoka_agy_check_policy"

#: The engine process can live for days, and not every file agy reads hooks from is known here.
CHECK_LIFETIME_SECONDS = 600

#: (project root, agent document) -> what the passed check rested on, and when it ran.
_PASSED: dict[tuple[str, str], tuple[Any, float]] = {}


def _stat(path: Path) -> tuple[int, int] | None:
    try:
        status = path.stat()
    except OSError:
        return None
    return status.st_mtime_ns, status.st_size


def agy_config_dir() -> Path:
    """Where agy keeps the user's settings, global hooks and plugins."""

    return Path.home() / ".gemini" / "config"


def _basis(driver: Any, paths: Mapping[str, Path]) -> Any:
    """The guard's own files, the agy executable and the user's agy settings; None when it cannot be told."""

    command = getattr(driver, "_resolved_command", None)
    if not command or (executable := _stat(Path(command[0]))) is None:
        return None
    try:
        own = tuple(hashlib.sha256(paths[name].read_bytes()).digest() for name in ("hooks", "guard", "agent"))
    except OSError:
        return None
    config = agy_config_dir()
    settings = [config / "config.json", config / "hooks.json", *sorted(config.glob("plugins/**/hooks.json"))]
    return own, command, executable, tuple((str(path), _stat(path)) for path in settings)


def install_agy_check_policy() -> None:
    """Reuse a passed check while nothing it rests on changed, and skip one that cannot pass."""

    try:
        from finesub.llm.agent import local_agent
    except ImportError:
        return
    driver = local_agent.AgyLocalAgentDriver
    check_project = driver._check_project
    nonzero_exit = driver._nonzero_exit
    if getattr(check_project, _INSTALLED_ATTRIBUTE, False):
        return

    @functools.wraps(check_project)
    def _check_project(
        self: Any, project_root: Path, paths: Mapping[str, Path], *, tool: bool = False
    ) -> None:
        root = str(project_root.resolve())
        key = (root, str(paths["agent"]))
        basis = _basis(self, paths)
        passed = _PASSED.get(key)
        if basis is not None and passed is not None and passed[0] == basis:
            if time.monotonic() - passed[1] < CHECK_LIFETIME_SECONDS:
                self._dropped_agent_projects.discard(root)
                return
        _PASSED.pop(key, None)
        started = time.monotonic()
        check_project(self, project_root, paths, tool=tool)
        # A project whose agent document agy dropped passes with a warning: look again each time.
        if basis is not None and root not in self._dropped_agent_projects:
            _PASSED[key] = (basis, started)

    @functools.wraps(nonzero_exit)
    def _nonzero_exit(self: Any, *args: Any, **kwargs: Any) -> Any:
        _PASSED.clear()
        return nonzero_exit(self, *args, **kwargs)

    setattr(_check_project, _INSTALLED_ATTRIBUTE, True)
    driver._check_project = _check_project
    driver._nonzero_exit = _nonzero_exit
