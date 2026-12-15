"""The editor's and plugins' single LLM calls, in the correction package's resident process.

Moved from the core (`nonoka_x.llm_worker`) into the correction package
(WP-P1): one routed client, many calls. The sidecar keeps this process around
because building the client is the expensive part and a caller that corrects
fifty lines makes fifty calls. Errors are replies too -- a spent key or a
refused prompt is an answer about that call, not a reason to lose the client
every other call is about to reuse.
"""

from __future__ import annotations

from contextlib import nullcontext
from typing import Any, Mapping

from .failures import extract_execution_failure_detail
from .net_diagnostics import format_exception_diagnostics, rewrite_desktop_hint, trace_to_wire
from .token_counter import heuristic_token_counting

# The text-only roles plugins may ask for. `nonoka_x.local_provider.LLM_ROLES`
# states the same list for callers that cannot import the engine.
ROLES = ("lightweight", "general_capable")

# The engine role each plugin role is routed through, checked against
# `finesub.llm.routing.config.LLMRole` in tests/test_vendor_contract.py.
# FineSub 0.6.0 dropped its own lightweight role (and the model group behind
# it); the name stays in the plugin API so existing plugins keep working.
ENGINE_ROLES = {"lightweight": "general_capable", "general_capable": "general_capable"}


class Session:
    """The routed client, built once on first use."""

    def __init__(self) -> None:
        self._client: Any = None
        self._cooldown_free_client: Any = None

    def client(self) -> Any:
        if self._client is None:
            from finesub.llm.client import RoleClient

            self._client = RoleClient()
        return self._client

    def cooldown_free_client(self) -> Any:
        """A client that neither honours a key's cooldown nor starts one.

        For a person asking whether a model works right now: the answer has to
        come from the provider each time, and a failed check must not cost the
        next pipeline run its only key.
        """

        if self._cooldown_free_client is None:
            from finesub.llm.client import RoleClient
            from finesub.llm.rate_limit import ModelRateLimiter

            self._cooldown_free_client = RoleClient(
                rate_limiter=ModelRateLimiter(enabled=False),
                max_retries=0,
            )
        return self._cooldown_free_client

    def close(self) -> None:
        for client in (self._client, self._cooldown_free_client):
            if client is None:
                continue
            try:
                client.close()
            except Exception:  # noqa: BLE001 - shutdown must not raise
                pass
        self._client = self._cooldown_free_client = None

    def complete(self, request: Mapping[str, Any]) -> dict[str, Any]:
        from finesub.llm.routing.config import LLMRole

        role = str(request.get("role") or "")
        if role not in ROLES:
            raise ValueError("role must be one of: " + ", ".join(ROLES))
        messages = [
            {"role": str(item["role"]), "content": str(item["content"])}
            for item in request["messages"]
        ]
        is_probe = bool(request.get("ignore_cooldown"))
        client = self.cooldown_free_client() if is_probe else self.client()
        token_counting = heuristic_token_counting() if is_probe else nullcontext()
        try:
            with trace_to_wire(), token_counting:
                result = client.complete(
                    LLMRole(ENGINE_ROLES[role]),
                    messages,
                    max_tokens=int(request.get("max_tokens", 8192)),
                    temperature=float(request.get("temperature", 1.0)),
                )
        except Exception as exc:
            # A client remembers that a CLI was unusable; the next call must look again.
            if refusal_details(exc):
                self.close()
            raise
        return {
            "ok": True,
            "content": result.content,
            "model": result.model,
            "backend": result.backend,
            "fallback_used": bool(result.fallback_used),
        }


def refusal_details(exc: BaseException) -> str:
    """Why local CLIs were skipped, when that left no model to call: "No eligible target" only counts them."""

    if type(exc).__name__ != "NoEligibleTargetError":
        return ""
    decision = getattr(exc, "_harness_route_decision", None)
    candidates = decision.get("candidates") if isinstance(decision, Mapping) else None
    details = [str(item["detail"]) for item in candidates or ()
               if isinstance(item, Mapping) and item.get("reason") == "provider_disabled" and item.get("detail")]
    return "; ".join(dict.fromkeys(details))


def failure(exc: BaseException) -> dict[str, Any]:
    """Turn an exception into a reply.

    The message is the vendor's own words where there are any: what separates a
    rate limit from a spent key from a CLI that is not signed in is exactly
    what the endpoint said, and the caller has no other way to learn it.
    """

    message = rewrite_desktop_hint(str(exc).strip() or type(exc).__name__)
    # First, because the settings page shows one line of it.
    if details := refusal_details(exc):
        message = f"{details} ({message})"
    # A local CLI's own error message only points at a log file.
    elif type(exc).__name__.startswith("LocalAgent") and (said := extract_execution_failure_detail(exc)):
        if said not in message:
            quota = type(exc).__name__ == "LocalAgentQuotaError"
            message = f"{message} ({said})" if quota else f"{said} ({message})"
    if diagnostics := format_exception_diagnostics(exc):
        message = f"{message} [诊断: {diagnostics}]"
    code = "llm_failed"
    try:
        from finesub.llm.client import is_quota_or_rate_limit_error

        if is_quota_or_rate_limit_error(exc):
            code = "quota_exceeded"
    except Exception:  # noqa: BLE001 - classification is a nicety, not the answer
        pass
    return {"ok": False, "error": {"code": code, "message": message}}
