"""Which GPU tier a task request asks the engine for.

FineSub 0.5.0 replaced `--gpu-budget-gb 4|8|12|16` with `--gpu-tier`, whose
names say what a machine *is* rather than how many gigabytes to spend:
`cpu`, `entry`, `standard`, `standard_large_vram`, `high`, and `auto`, which
detects. The engine owns that list, so this module never restates it: the
transcription package declares it in its `PACKAGE.json` (`gpu_tiers`, checked
against the engine by `tests/test_engine_packages.py`), the caller hands it
over (`known`), and a request is validated against it and falls back to
`auto`, which is also the engine's own default.
"""

from __future__ import annotations

from typing import Any, Callable, Iterable, Mapping


AUTO = "auto"


def resolve_request_gpu_tier(
    request: Mapping[str, Any],
    *,
    warn: Callable[[str], None] | None = None,
    known: Iterable[str] | None = None,
) -> str:
    """The `gpu_tier` to hand the engine, `auto` when the request names none.

    `known` is the engine's own list of tier names; None when there is no
    engine to ask (no transcription package installed, a test that stubs
    it), and then validation is skipped rather than guessed at: an unknown
    name travels on to the engine, whose error names the choices it does know.
    `warn` is called at most once, with a message meant for the task log, when
    the request names a tier the engine does not have.
    """

    tier = str(request.get("gpu_tier") or "").strip()
    known = frozenset(known) if known is not None else None
    if not tier:
        return AUTO
    if known is None or tier in known:
        return tier
    if warn is not None:
        warn(
            f"未知的显卡档位 {tier!r}，改用 {AUTO}；"
            f"可选：{'、'.join(sorted(known))}"
        )
    return AUTO
