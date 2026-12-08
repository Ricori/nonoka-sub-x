"""Which fast-mode switch a task request hands the engine.

FineSub's `--fast` takes `auto`, `on` and `off`, and `on` differs from `auto`
in exactly one way: when the fused single window does not fit its budgets,
`auto` falls back to the normal multi-window flow while `on` raises. Whether it
fits depends on the recognized subtitle length, which nobody knows until ASR
has run -- so to a user `on` could only ever mean "fail the task, after paying
for recognition, whenever the video is long". It is not offered here.
"""

from __future__ import annotations

from typing import Any, Callable, Mapping


AUTO = "auto"
MODES = frozenset({AUTO, "off"})


def resolve_request_fast(
    correction: Mapping[str, Any] | None,
    *,
    warn: Callable[[str], None] | None = None,
) -> str:
    """The `fast` value to hand the engine for a request's `correction` block.

    `warn` is called at most once, with a message meant for the task log, when
    the request asks for something other than `auto` or `off`.
    """

    mode = str((correction or {}).get("fast") or AUTO).strip().lower()
    if mode in MODES:
        return mode
    if warn is not None:
        warn(f"未知的快速模式 {mode!r}，改用 {AUTO}")
    return AUTO
