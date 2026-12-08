"""Let Antigravity (agy) run beside the user's own hooks, without modifying locked FineSub files.

`agy /hooks` lists global, plugin and project hooks together, but FineSub
accepts only a list of exactly its own one (GitHub issue 13).

Remove this when syncing a FineSub that fixes caca2331/finesub#23: it would hide upstream's own rules.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any, Mapping

_INSTALLED_ATTRIBUTE = "_nonoka_agy_hook_policy"

#: Events that cannot allow a tool call or rewrite its arguments. Anything else, also one agy adds later, is refused.
HARMLESS_EVENTS = frozenset({"SessionStart", "PostToolUse", "PreInvocation", "PostInvocation", "Stop"})


class _RegistrationOutput(str):
    """`/hooks` output of the run that registered a project."""


def _is_foreign(hook: Any, expected_source: Path) -> bool:
    source = hook.get("source") if isinstance(hook, Mapping) else None
    if not isinstance(source, str) or not source:
        return False
    return os.path.normcase(str(Path(source).expanduser().resolve())) != os.path.normcase(
        str(expected_source.resolve())
    )


def _is_harmless(hook: Mapping[str, Any]) -> bool:
    if hook.get("enabled") is False:
        return True
    actions = hook.get("actions")
    return isinstance(actions, list) and all(
        isinstance(action, Mapping) and action.get("event") in HARMLESS_EVENTS for action in actions
    )


def split_hooks(stdout: str, expected_source: Path) -> tuple[str, list[Mapping[str, Any]]]:
    """`/hooks` output without the hooks from other files, and those hooks.

    Output that does not have the expected shape comes back as it is, for FineSub's own check to refuse.
    """

    lines: list[str] = []
    foreign: list[Mapping[str, Any]] = []
    for line in stdout.split("\n"):
        try:
            event = json.loads(line)
            hooks = event["command"]["data"]["hooks"] if event["event"] == "command_result" else None
        except (ValueError, KeyError, TypeError):
            hooks = None
        if isinstance(hooks, list):
            others = [hook for hook in hooks if _is_foreign(hook, expected_source)]
            if others:
                foreign.extend(others)
                event["command"]["data"]["hooks"] = [hook for hook in hooks if hook not in others]
                line = json.dumps(event, ensure_ascii=False)
        lines.append(line)
    return "\n".join(lines), foreign


def install_agy_hook_policy() -> None:
    """Check FineSub's own hook as strictly as before, and other hooks by what they can do."""

    try:
        from finesub.llm.agent import local_agent
    except ImportError:
        return
    driver = local_agent.AgyLocalAgentDriver
    original_verify = driver._verify_hook_output
    original_command = driver._hooks_command
    if getattr(original_verify, _INSTALLED_ATTRIBUTE, False):
        return

    def _hooks_command(self: Any, project_root: Path, **kwargs: Any) -> subprocess.CompletedProcess[str]:
        result = original_command(self, project_root, **kwargs)
        if kwargs.get("create"):
            result.stdout = _RegistrationOutput(result.stdout)
        return result

    def _verify_hook_output(stdout: str, expected_source: Path) -> None:
        # `_ensure_project` saves the new id only after this check, then checks the project again.
        # Leaving it to that second check keeps the id, so a retry does not register another project.
        if isinstance(stdout, _RegistrationOutput):
            return
        own, foreign = split_hooks(stdout, expected_source)
        original_verify(own, expected_source)
        for hook in foreign:
            if not _is_harmless(hook):
                raise local_agent.LocalAgentPolicyViolationError(
                    f"Antigravity 的 hook「{hook.get('name')}」会介入工具调用，请先停用它：{hook.get('source')}"
                )
        active = [str(hook.get("name")) for hook in foreign if hook.get("enabled") is not False]
        if active:
            local_agent._warn_readiness_once(
                driver,
                "foreign-hooks",
                f"本机还启用了其他 hook：{'、'.join(active)}",
                impact="它们可能往对话里加内容，影响结果",
            )

    setattr(_verify_hook_output, _INSTALLED_ATTRIBUTE, True)
    driver._hooks_command = _hooks_command
    driver._verify_hook_output = staticmethod(_verify_hook_output)
