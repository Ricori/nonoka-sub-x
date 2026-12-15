"""Never set a local agent CLI aside, and say when its allowance is spent, without modifying locked FineSub files.

FineSub sets a subscription aside for two hours once its CLI keeps failing
(`agent_quota`), on disk and across tasks, so routing moves on to the next
model. The desktop pins one model with none behind it: a freeze only fails
tasks, also after the user switched account or the allowance came back.
"""

from __future__ import annotations

from datetime import datetime, timedelta
import json
import re
from typing import Any, Mapping

from .failures import extract_execution_failure_detail
from .net_diagnostics import _redact

_INSTALLED_ATTRIBUTE = "_nonoka_agent_freeze_policy"
_POOL_NAMES = {
    "AGY_GEMINI": "Antigravity 的 Gemini",
    "AGY_ANTHROPIC": "Antigravity 的 Claude",
    "LOCAL_CODEX": "Codex",
}
_SPENT = re.compile(r"quota|resource_exhausted|resource has been exhausted|usage limit", re.IGNORECASE)
_RESETS_IN = re.compile(r"resets in ((?:\d+[dhms]\s*)+)", re.IGNORECASE)
_UNITS = {"d": "days", "h": "hours", "m": "minutes", "s": "seconds"}


def _stderr_error(attempt: Mapping[str, Any]) -> str:
    """The error agy prints on stderr (`AGY_ERROR: {...}`), for a run whose event stream carries none."""

    from finesub.llm.agent.agent_paths import resolve_evidence_locator

    try:
        path = resolve_evidence_locator(attempt["evidence_locator"]) / "events" / "stderr.log"
        lines = path.read_bytes()[-65_536:].decode("utf-8", errors="replace").splitlines()
    except (KeyError, TypeError, OSError, ValueError, RuntimeError):
        return ""
    for line in reversed(lines):
        if line.startswith("AGY_ERROR:"):
            try:
                return _redact(json.loads(line.removeprefix("AGY_ERROR:"))["short_error"])[:300]
            except (ValueError, KeyError, TypeError):
                return ""
    return ""


def _resets_at(said: str) -> str:
    match = _RESETS_IN.search(said)
    if match is None:
        return ""
    parts = {_UNITS[unit.lower()]: int(count) for count, unit in re.findall(r"(\d+)([dhms])", match[1], re.IGNORECASE)}
    try:
        moment = datetime.now() + timedelta(**parts)
    except OverflowError:
        return ""
    return moment.strftime("%H:%M" if moment.date() == datetime.now().date() else "%m-%d %H:%M")


def _evaluate_agent_failure(*, pool: str, exc: BaseException, **_: Any) -> BaseException:
    """`exc`, or a quota error when the CLI said so: stages stop on one instead of trying again."""

    from finesub.llm.agent.local_agent import LocalAgentQuotaError, LocalAgentTransientError

    if not isinstance(exc, LocalAgentTransientError):
        return exc
    if not extract_execution_failure_detail(exc):
        for attempt in getattr(exc, "_harness_execution_attempts", None) or ():
            if isinstance(attempt, dict) and (said := _stderr_error(attempt)):
                attempt["vendor_error"] = said
    said = extract_execution_failure_detail(exc)
    if not _SPENT.search(said):
        return exc
    name = _POOL_NAMES.get(pool, "本地模型 CLI")
    resets_at = _resets_at(said)
    error = LocalAgentQuotaError(
        f"{name} 额度已用完，约 {resets_at} 重置" if resets_at else f"{name} 额度已用完或请求太频繁"
    )
    error.__cause__ = exc
    setattr(error, "_harness_execution_attempts", getattr(exc, "_harness_execution_attempts", None) or [])
    return error


def install_agent_freeze_policy() -> None:
    """Make every allowance read as usable, and replace the bookkeeping that would freeze one."""

    try:
        from finesub.llm.agent import agent_quota
    except ImportError:
        return
    ledger = agent_quota.AgentQuotaLedger
    if getattr(ledger.frozen_until, _INSTALLED_ATTRIBUTE, False):
        return

    def frozen_until(self: Any, pool: str, *, now: datetime | None = None) -> None:
        # Freezes an older version left on disk are ignored too.
        return None

    setattr(frozen_until, _INSTALLED_ATTRIBUTE, True)
    ledger.frozen_until = frozen_until
    agent_quota.evaluate_agent_failure = _evaluate_agent_failure
    # It would probe the free line after every answer from its paid twin; the CLI already warns of the switch.
    agent_quota.evaluate_fallback_switch = lambda **_: None
