"""Ask an endpoint that refuses the reasoning effort again without it, without modifying locked FineSub files.

`nonoka_x.model_specs` sends the effort word to models it does not know: one
that always thinks would otherwise run at its own default, which may be its
highest and leave no room for the answer. Some endpoints (a self-hosted vLLM or
Ollama, a model that does not reason) answer the field, or that one word, with
a 400 or 422 instead.

The refusal is not read: every server words it differently, and some do not
name the field. The same request is sent once more without the effort, and only
that one succeeding shows the effort was the cause; the (endpoint, model, word)
is then remembered for the rest of the process. A request that was wrong for
another reason fails again and surfaces as it is, at the cost of one more
rejected, unbilled request.
"""

from __future__ import annotations

import functools
import sys
import threading
from typing import Any, Callable

_INSTALLED_ATTRIBUTE = "_nonoka_reasoning_effort_policy"
_REFUSAL_STATUSES = (400, 422)

_LOCK = threading.Lock()
_REFUSED: set[tuple[str, str, str]] = set()


def reset_refused_efforts() -> None:
    """Forget every remembered refusal (for tests)."""

    with _LOCK:
        _REFUSED.clear()


def _with_fallback(generate: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(generate)
    def wrapped(**kwargs: Any) -> Any:
        level = str(kwargs.get("thinking_level") or "").strip()
        if not level:
            return generate(**kwargs)
        key = (str(kwargs.get("base_url") or ""), str(kwargs.get("model") or ""), level)
        without = {**kwargs, "thinking_level": ""}
        with _LOCK:
            refused = key in _REFUSED
        if refused:
            return generate(**without)
        try:
            return generate(**kwargs)
        except Exception as exc:
            if getattr(exc, "status_code", None) not in _REFUSAL_STATUSES:
                raise
        result = generate(**without)
        with _LOCK:
            first = key not in _REFUSED
            _REFUSED.add(key)
        if first:
            print(
                f"Warning: {key[1]} refused reasoning effort {level!r}; "
                "its calls go without it, at the model's own default.",
                file=sys.stderr,
            )
        return result

    setattr(wrapped, _INSTALLED_ATTRIBUTE, True)
    return wrapped


def install_reasoning_effort_policy() -> None:
    """Wrap both HTTP transports; `llm_runtime` looks them up on the module at each call."""

    try:
        from finesub.llm import provider_transports
    except ImportError:
        return
    for name in ("openai_compat_generate", "anthropic_generate"):
        original = getattr(provider_transports, name)
        if not getattr(original, _INSTALLED_ATTRIBUTE, False):
            setattr(provider_transports, name, _with_fallback(original))
