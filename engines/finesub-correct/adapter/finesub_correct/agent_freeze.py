"""Say when a local agent CLI is set aside, and let a model test look past it, without modifying locked FineSub files.

FineSub sets a subscription aside for two hours once its CLI keeps failing
(`agent_quota`), on disk and across tasks. Routing then skips its models with
only the reason `provider_disabled`: no warning, no detail.
"""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime
import functools
import threading
from typing import Any, Callable, Iterator

from .net_diagnostics import _redact

_INSTALLED_ATTRIBUTE = "_nonoka_agent_freeze_policy"
_NOTES_ATTRIBUTE = "_nonoka_agent_freezes"
_STATE = threading.local()


@contextmanager
def ignoring_freezes() -> Iterator[None]:
    """On this thread, call a CLI that is set aside, and set none aside when it fails.

    A call that succeeds lifts the freeze: FineSub does that itself.
    """

    previous = getattr(_STATE, "ignoring", False)
    _STATE.ignoring = True
    try:
        yield
    finally:
        _STATE.ignoring = previous


def freeze_notes(exc: BaseException) -> tuple[str, ...]:
    """The models skipped because their CLI was set aside, when that left `exc` with no model to call."""

    return tuple(getattr(exc, _NOTES_ATTRIBUTE, ()))


def _note(candidate: Any) -> str:
    from finesub import key_freeze
    from finesub.llm.agent import agent_quota
    from finesub.llm.routing import model_router

    held = [
        freeze
        for pool, _model in model_router.candidate_quota_sources(candidate)
        if (freeze := key_freeze.frozen(agent_quota.freeze_row(pool))) is not None
    ]
    if not held:
        return ""
    # One allowance back is enough for the model to be usable again.
    first = min(held, key=lambda freeze: freeze.until)
    until = first.until.astimezone()
    when = until.strftime("%H:%M" if until.date() == datetime.now().date() else "%m-%d %H:%M")
    name = getattr(candidate.fact, "display_name", "") or candidate.endpoint.api_model_id
    reason = _redact(first.reason)[:120]
    return (
        f"{name} 额度用完或连续调用失败，已暂停到 {when}"
        + (f"（上次错误：{reason}）" if reason else "")
        + "。可换一个模型，或把它设为全局模型后点「测试」，成功即恢复"
    )


def _noting(method: Callable[..., Any], refusal: type[BaseException]) -> Callable[..., Any]:
    """`method`, whose `refusal` carries the notes of the candidates skipped on the way to it."""

    @functools.wraps(method)
    def wrapped(*args: Any, **kwargs: Any) -> Any:
        previous = getattr(_STATE, "notes", None)
        _STATE.notes = notes = []
        try:
            return method(*args, **kwargs)
        except refusal as exc:
            setattr(exc, _NOTES_ATTRIBUTE, tuple(dict.fromkeys(notes)))
            raise
        finally:
            _STATE.notes = previous

    return wrapped


def install_agent_freeze_policy() -> None:
    """Wrap the freeze check, the failure bookkeeping, and the two client calls that can run out of models."""

    try:
        from finesub.llm import client
        from finesub.llm.agent import agent_quota
        from finesub.llm.routing import model_router
    except ImportError:
        return
    out_of_quota = model_router.candidate_out_of_quota
    evaluate_failure = agent_quota.evaluate_agent_failure
    if getattr(out_of_quota, _INSTALLED_ATTRIBUTE, False):
        return

    @functools.wraps(out_of_quota)
    def candidate_out_of_quota(candidate: Any, ledger: Any | None = None) -> bool:
        if getattr(_STATE, "ignoring", False):
            return False
        refused = out_of_quota(candidate, ledger)
        notes = getattr(_STATE, "notes", None)
        if refused and notes is not None and (note := _note(candidate)):
            notes.append(note)
        return refused

    @functools.wraps(evaluate_failure)
    def evaluate_agent_failure(*, exc: BaseException, **kwargs: Any) -> BaseException:
        if getattr(_STATE, "ignoring", False):
            return exc
        return evaluate_failure(exc=exc, **kwargs)

    setattr(candidate_out_of_quota, _INSTALLED_ATTRIBUTE, True)
    model_router.candidate_out_of_quota = candidate_out_of_quota
    agent_quota.evaluate_agent_failure = evaluate_agent_failure
    role_client = client.RoleClient
    role_client.complete = _noting(role_client.complete, client.NoEligibleTargetError)
    role_client.ensure_eligible_target = _noting(role_client.ensure_eligible_target, RuntimeError)
