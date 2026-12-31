"""Declared facts for the models the desktop routes to over HTTP.

``FineSubSettings.llm_context`` gives the engine's model catalog one table per
user-selected model, and the engine plans against what that table claims. The two
numbers that matter are not cosmetic:

* ``max_output_tokens`` is the output envelope. Windows are cut so that the
  expected output fits ``0.9 x limit - 5000`` tokens, and a call whose reported
  output + thinking tokens reaches the limit is declared truncated, thrown away
  whole, and re-run as two half windows.
* ``max_input_tokens`` is the context window the prompt budget is derived from.

A row that understates the limit therefore does not merely waste capacity -- it
manufactures a split-and-retry ladder. The placeholder row every custom model
used to get (128000/16384, thinking=true) did exactly that to DeepSeek V4, whose
chain of thought is billed inside ``completion_tokens``: every window spent its
whole 16k budget on reasoning, failed validation with a half-written
``<translated>`` block, was split in half and re-run -- 5 planned windows became
13, each attempt a full multi-minute generation discarded.

Sources (retrieved 2026-09-04), one per family:

* OpenAI    https://developers.openai.com/api/docs/models/gpt-5.6
            1,050,000 context / 128,000 output; effort
            none|low|medium|high|xhigh|max.
* Anthropic Claude 5 and later (retrieved 2026-12-14): 1M context / 128K output,
            effort low|medium|high|xhigh|max.
* DeepSeek  https://api-docs.deepseek.com/guides/thinking_mode/
            v4 family 1M context; reasoning_effort low|high|max, medium taken
            as high;
            reasoning_tokens are a breakdown *inside* completion_tokens.
* Qwen      https://www.qwencloud.com/models/qwen3.8-max
            1M context / 131,072 output; reasoning_effort low|medium|xhigh.
* Kimi      https://platform.kimi.ai/docs/guide/use-reasoning-effort
            kimi-k3 1M context, 131,072 default completion cap;
            reasoning_effort low|high|max.
* Meta      https://research.meta.ai/blog/muse-ember-1.1 (retrieved 2026-12-14)
            1M context / 512K output. Effort words, the "max" default and
            "cannot be disabled" are from a gateway's page, not Meta's own:
            https://docs.empiriolabs.ai/models/muse-ember-1-1

Where FineSub's packaged catalog has the same model (0.9.0, as a local CLI's
row), the effort mapping, output cap, shared context and capability tier here
follow it; a FineSub update is the time to compare them again.

The table is keyed by *model id*, not by provider, so it serves all four HTTP
providers the desktop offers -- ``openai``, ``anthropic``, ``openai-compat`` and
``anthropic-compat``. That is deliberate: the same model is reached through
whichever dialect its endpoint speaks (Claude through an OpenAI-compatible
relay, DeepSeek through its own Anthropic-format endpoint), and it is the model,
not the route, that decides how much it can read and write. The ``thinking``
column follows the same rule -- both transports carry an effort word, only under
different names (``reasoning_effort`` vs ``output_config.effort``).

Media capabilities belong to the route. Only an explicit setting on a local
OpenAI-compatible endpoint permits video frames. A model id alone never does.
Rate limits are per account, so the catalog defaults apply.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ModelSpec:
    """One model's declared facts, in ``model_catalog.toml`` terms."""

    display_name: str
    max_input_tokens: int
    max_output_tokens: int
    # The ``thinking`` column: "true" (identity -- the harness's abstract
    # high/medium/low go out verbatim), "false" (send no reasoning parameter at
    # all), or three provider values mapping high, medium, low in that order.
    # "false" is not a preference, it is a fact about the model: one that does
    # not take the parameter may 400 on it, and one whose thinking is a
    # model-level mode ignores it. It does not turn thinking off either: a model
    # that always thinks is left at its own default, which may be its highest.
    thinking: str = "true"
    # Local-estimate correction (the engine's counter speaks Gemini's
    # vocabulary). >1 makes planning more conservative for a model whose
    # tokenizer splits the same text into more pieces. The CJK-first families
    # carry a modest margin: it is a deliberate cushion, not a measurement, and
    # it can only shrink a window.
    token_scale: float = 1.0
    # Advisory only (task-group floor warnings and artifacts); never routing.
    # Engine 0.5.1 also accepts a blank cell, meaning "nobody has judged this
    # model": it clears every floor and says so once as a debug note. This
    # default stays a number because the table's rows *are* judged -- the
    # blank is for a row nobody measured, which is not what these are.
    quality_score: int = 70
    # The one budget input and output share. None leaves the catalog's default,
    # which treats the two limits as separate allowances.
    context_window: int | None = None


# What an endpoint the table does not recognize is assumed to be. The effort
# word is sent, as FineSub does for a row that does not say. Until 2026-12-14
# it was not, because a self-hosted vLLM/Ollama endpoint may reject a field it
# does not know; but leaving it out is not harmless: Muse Ember, unlisted then,
# fell back to its own default of "max", spent the whole output budget on
# reasoning and answered nothing. A refusal is recoverable instead: the
# correction package sends the request again without the word
# (`finesub_correct.reasoning_effort`).
#
# The two numbers sit at or above FineSub's own warning line, not below it, and
# that is deliberate as of engine 0.5.0. (They were exactly on it when written;
# 0.5.1 lowered the input line to 192,000 for a real model that declares that
# number, so 194,000 is now a hair above it. Unchanged on purpose -- the
# argument below is for guessing high, and being above the line is the safe
# side of it.) The engine checks every bound model before recognition starts
# (`llm.routing.capabilities.WINDOW_WARN_*` / `WINDOW_REFUSE_*`) and **stops
# the run** at `max_output < 32,000`. The old placeholder claimed 16,384, so a
# user who pinned any endpoint this table does not know would have had the task
# refused at startup with a number nobody chose -- a guess, blocking work.
#
# Guessing high is the safer direction here, because an overstatement is a
# situation the engine already handles: a window whose answer runs into the
# real ceiling is detected, split in half and re-run. An understatement is not
# symmetric -- below the refusal line it does not degrade, it stops. Users who
# know their endpoint's real limits should still say so; the settings panel
# takes them.
UNKNOWN_MODEL_SPEC = ModelSpec(
    display_name="",
    max_input_tokens=194_000,
    max_output_tokens=64_000,
    thinking="true",
    token_scale=1.0,
    quality_score=70,
)

# Prefix -> spec. Matching is longest-prefix-first over the normalized id, so a
# dated or sized snapshot (``gpt-5.5-2026-04-23``, ``qwen3.8-max-0902``,
# ``deepseek-v4-pro-0813``) resolves to its family without an entry of
# its own, and a more specific family member wins over the generic rule.
_MODEL_SPECS: tuple[tuple[str, ModelSpec], ...] = (
    # -- OpenAI -----------------------------------------------------------
    # GPT-6.2 (2026-11-17) and GPT-6 model pages declare the same context/output
    # envelope. All accept the harness's high/medium/low effort words.
    # https://developers.openai.com/api/docs/models/gpt-6.1-sol
    # https://developers.openai.com/api/docs/models/gpt-6-sol
    # https://developers.openai.com/api/docs/models/gpt-6-astra
    # https://developers.openai.com/api/docs/models/gpt-6-luna
    # GPT-6.3 is Astra only so far (2026-12-11); same envelope and effort words.
    # https://developers.openai.com/api/docs/models/gpt-6.3-astra
    ("gpt-6.3-astra", ModelSpec("GPT-6.3 Astra", 1_050_000, 128_000, "true", 1.0, 90, 1_050_000)),
    ("gpt-6.3", ModelSpec("GPT-6.3", 1_050_000, 128_000, context_window=1_050_000)),
    ("gpt-6.2-astra", ModelSpec("GPT-6.2 Astra", 1_050_000, 128_000)),
    ("gpt-6.2-sol", ModelSpec("GPT-6.2 Sol", 1_050_000, 128_000, "high,high,low", 1.0, 90, 1_050_000)),
    ("gpt-6.2", ModelSpec("GPT-6.2", 1_050_000, 128_000)),
    ("gpt-6.1-sol", ModelSpec("GPT-6.1 Sol", 1_050_000, 128_000)),
    # Not on the 2026-09-30 check: Terra is the Nonoka Cloud relay's default
    # since 2026-11-07 and is given its Sol sibling's envelope.
    ("gpt-6.1-terra", ModelSpec("GPT-6.1 Terra", 1_050_000, 128_000, "high,high,low", 1.0, 70, 1_050_000)),
    ("gpt-6-sol", ModelSpec("GPT-6 Sol", 1_050_000, 128_000)),
    ("gpt-6-astra", ModelSpec("GPT-6 Astra", 1_050_000, 128_000)),
    # Raised one step throughout: a weaker model makes up for it by thinking more.
    ("gpt-6-luna", ModelSpec("GPT-6 Luna", 1_050_000, 128_000, "xhigh,high,medium", 1.0, 70, 1_050_000)),
    # The 5.6 trio shares one envelope and differs only in price/quality.
    ("gpt-5.6-sol", ModelSpec("GPT-5.6 Sol", 1_050_000, 128_000, "true", 1.0, 90)),
    ("gpt-5.6-terra", ModelSpec("GPT-5.6 Terra", 1_050_000, 128_000, "true", 1.0, 80)),
    ("gpt-5.6-luna", ModelSpec("GPT-5.6 Luna", 1_050_000, 128_000, "true", 1.0, 70)),
    ("gpt-5.6", ModelSpec("GPT-5.6", 1_050_000, 128_000, "true", 1.0, 80)),
    ("gpt-5.5", ModelSpec("GPT-5.5", 1_050_000, 128_000, "true", 1.0, 85)),
    ("gpt-5", ModelSpec("GPT-5", 400_000, 128_000, "true", 1.0, 80)),
    ("gpt-4.1", ModelSpec("GPT-4.1", 1_047_576, 32_768, "false", 1.0, 60)),
    ("gpt-4o", ModelSpec("GPT-4o", 128_000, 16_384, "false", 1.0, 55)),
    # -- Anthropic (also reached through anthropic-compat) ----------------
    # Fable has no FineSub row to follow: its own limits, effort as asked.
    ("claude-fable-5", ModelSpec("Claude Fable 5", 1_000_000, 128_000, "true", 1.0, 90, 1_000_000)),
    ("claude-opus-5", ModelSpec("Claude Opus 5", 1_000_000, 128_000, "xhigh,high,low", 1.0, 90, 1_000_000)),
    # Sonnet 5.5 at "medium" answers without thinking at all on the direct API
    # (FineSub measured it 2026-11: zero thinking tokens, and speaker accuracy
    # on merged windows around 60%, against 95% at "high").
    ("claude-sonnet-5-5", ModelSpec("Claude Sonnet 5.5", 1_000_000, 128_000, "high,high,medium", 1.0, 90, 1_000_000)),
    ("claude-sonnet-5.5", ModelSpec("Claude Sonnet 5.5", 1_000_000, 128_000, "high,high,medium", 1.0, 90, 1_000_000)),
    ("claude-sonnet-5", ModelSpec("Claude Sonnet 5", 1_000_000, 128_000, "true", 1.0, 90, 1_000_000)),
    ("claude-haiku-5", ModelSpec("Claude Haiku 5.5", 1_000_000, 128_000, "xhigh,high,medium", 1.0, 70, 1_000_000)),
    ("claude-haiku-4-5", ModelSpec("Claude Haiku 4.5", 194_000, 65_536, "true", 1.0, 70)),
    ("claude-opus-4", ModelSpec("Claude Opus 4", 200_000, 32_000, "true", 1.0, 80)),
    ("claude-sonnet-4", ModelSpec("Claude Sonnet 4", 200_000, 64_000, "true", 1.0, 72)),
    # Anything older than the 4 series: 200k context, and no effort parameter,
    # because extended thinking only exists from Claude 4 on.
    ("claude-", ModelSpec("Claude", 200_000, 32_000, "false", 1.0, 70)),
    # -- DeepSeek ---------------------------------------------------------
    # V4 thinks by default, at "high" when nothing is sent. "medium" is not a
    # level of its own (it is taken as "high"), so the middle step asks for
    # "low", and "max" is never asked for.
    ("deepseek-v4-pro", ModelSpec("DeepSeek-V4-Pro", 1_000_000, 256_000, "high,low,low", 1.15, 85, 1_000_000)),
    # `deepseek-flash` is the official API's unversioned name for V4.1 Flash;
    # Nonoka Cloud's relay serves the same model under the versioned one.
    ("deepseek-flash", ModelSpec("DeepSeek-V4.1-Flash", 1_000_000, 256_000, "high,low,low", 1.15, 70, 1_000_000)),
    ("deepseek-v4.1-flash", ModelSpec("DeepSeek-V4.1-Flash", 1_000_000, 256_000, "high,low,low", 1.15, 70, 1_000_000)),
    # -- Qwen -------------------------------------------------------------
    # Qwen4 (DashScope / Bailian): 1M context, 262,144 combined reasoning +
    # answer ceiling in thinking mode (131,072 non-thinking). Official
    # reasoning_effort levels are low / high / xhigh (medium maps to high
    # server-side), so high -> xhigh, medium -> high, low -> low sends native
    # levels directly.
    ("qwen4-max", ModelSpec("Qwen4-Max", 1_000_000, 262_144, "xhigh,high,low", 1.15, 85)),
    ("qwen4", ModelSpec("Qwen4", 1_000_000, 131_072, "xhigh,high,low", 1.15, 75)),
    # DashScope spells the Qwen3.x effort levels low/medium/xhigh -- "high" is
    # not one of them, so identity would send a value the endpoint does not know.
    ("qwen3.8-max", ModelSpec("Qwen3.8-Max", 1_000_000, 131_072, "xhigh,medium,low", 1.15, 80)),
    ("qwen3.8", ModelSpec("Qwen3.8", 1_000_000, 65_536, "xhigh,medium,low", 1.15, 68)),
    ("qwen3.7-max", ModelSpec("Qwen3.7-Max", 1_000_000, 65_536, "xhigh,medium,low", 1.15, 78)),
    ("qwen3.7", ModelSpec("Qwen3.7", 1_000_000, 65_536, "xhigh,medium,low", 1.15, 66)),
    ("qwen3.6", ModelSpec("Qwen3.6", 1_000_000, 65_536, "xhigh,medium,low", 1.15, 70)),
    # The 2025 flagship gates thinking behind ``enable_thinking``, not
    # reasoning_effort, so the parameter is left off.
    ("qwen3-max", ModelSpec("Qwen3-Max", 262_144, 65_536, "false", 1.15, 70)),
    ("qwen", ModelSpec("Qwen", 131_072, 16_384, "false", 1.15, 60)),
    # -- Moonshot / Kimi --------------------------------------------------
    ("kimi-k3-256k", ModelSpec("Kimi K3 256k", 256_000, 131_072, "max,high,low", 1.15, 78)),
    ("k3-256k", ModelSpec("Kimi K3 256k", 256_000, 131_072, "max,high,low", 1.15, 78)),
    ("kimi-k3", ModelSpec("Kimi K3", 1_000_000, 131_072, "max,high,low", 1.15, 80)),
    ("kimi-k2.7", ModelSpec("Kimi K2.7", 256_000, 65_536, "max,high,low", 1.15, 75)),
    ("kimi-k2.6", ModelSpec("Kimi K2.6", 256_000, 65_536, "max,high,low", 1.15, 72)),
    ("kimi-k2", ModelSpec("Kimi K2", 256_000, 32_768, "false", 1.15, 68)),
    ("kimi-latest", ModelSpec("Kimi", 256_000, 32_768, "false", 1.15, 68)),
    ("moonshot-v1", ModelSpec("Moonshot v1", 128_000, 16_384, "false", 1.15, 55)),
    # -- Meta -------------------------------------------------------------
    # Always thinks, and without an effort word at "max", inside max_tokens.
    # The real output cap is 524,288. The row claims less because the engine
    # sizes a call's hard timeout from this number (180 s + cap / 25 tok/s):
    # the full cap would let one stuck call hold its window for almost 6 hours.
    ("muse-ember", ModelSpec("Muse Ember", 1_048_576, 131_072, context_window=1_048_576)),
    # -- Gemini through an OpenAI-compatible gateway ----------------------
    # The packaged Gemini providers have their own catalog rows. These rows
    # cover Gemini models reached through third-party compat endpoints.
    ("gemini-4", ModelSpec("Gemini 4", 1_000_000, 65_536, "true", 1.0, 80)),
    ("gemini-3", ModelSpec("Gemini 3", 1_000_000, 65_536, "true", 1.0, 75)),
    ("gemini-", ModelSpec("Gemini", 1_000_000, 65_536, "true", 1.0, 70)),
)

_SPECS_BY_LENGTH: tuple[tuple[str, ModelSpec], ...] = tuple(
    sorted(_MODEL_SPECS, key=lambda item: len(item[0]), reverse=True)
)

# Local open-weight VLM checkpoints served over a loopback openai-compat
# endpoint with video vision enabled. Kept separate from ``_MODEL_SPECS`` so
# remote APIs and text-only routes keep their original family budgets (e.g.
# remote ``qwen3.8-flash-next`` stays on ``qwen3.8``'s 1M context).
# Native windows from Qwen's config.json on huggingface.co/Qwen (2026-12-29).
_LOCAL_VIDEO_MODEL_SPECS: tuple[tuple[str, ModelSpec], ...] = (
    ("qwen4-35b-a3b", ModelSpec("Qwen4-35B-A3B", 1_048_576, 131_072, "xhigh,high,low", 1.15, 75, 1_048_576)),
    ("qwen3.8-flash-next", ModelSpec("Qwen3.8-Flash-Next", 262_144, 65_536, "xhigh,medium,low", 1.15, 68, 262_144)),
    ("qwen3.5-vl", ModelSpec("Qwen3.5-VL", 262_144, 32_768, "false", 1.15, 60, 262_144)),
    ("qwen2.5-vl", ModelSpec("Qwen2.5-VL", 128_000, 32_768, "false", 1.15, 60, 128_000)),
)

_LOCAL_VIDEO_SPECS_BY_LENGTH: tuple[tuple[str, ModelSpec], ...] = tuple(
    sorted(_LOCAL_VIDEO_MODEL_SPECS, key=lambda item: len(item[0]), reverse=True)
)


def normalize_model_id(model: str) -> str:
    """The id reduced to what the table matches on.

    Gateways decorate the same model three ways: a vendor path prefix
    (``deepseek-ai/DeepSeek-V4-Pro``, ``openai/gpt-5.6-sol``), an OpenRouter
    variant suffix (``:free``, ``:nitro``), and case. None of them change which
    model is being called.
    """

    cleaned = (model or "").strip().lower()
    if ":" in cleaned:
        cleaned = cleaned.split(":", 1)[0]
    if "/" in cleaned:
        cleaned = cleaned.rsplit("/", 1)[-1]
    return cleaned.strip()


def spec_for(model: str, *, local_video: bool = False) -> ModelSpec:
    """The declared facts for ``model``, or the conservative unknown default.

    When ``local_video`` is True (an opt-in loopback ``openai-compat`` route
    with video vision enabled), local open-weight checkpoint specs are checked
    before the global table so remote and text-only routes keep their original
    family budgets.
    """

    normalized = normalize_model_id(model)
    if not normalized:
        return UNKNOWN_MODEL_SPEC
    if local_video:
        for prefix, spec in _LOCAL_VIDEO_SPECS_BY_LENGTH:
            if normalized.startswith(prefix):
                return spec
    for prefix, spec in _SPECS_BY_LENGTH:
        if normalized.startswith(prefix):
            return spec
    return UNKNOWN_MODEL_SPEC


def is_known_model(model: str) -> bool:
    """Whether the table recognizes ``model`` (i.e. the row is not a guess)."""

    return spec_for(model) is not UNKNOWN_MODEL_SPEC
