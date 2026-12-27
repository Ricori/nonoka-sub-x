"""A preparation reply that holds the request and the delivery at once (`finesub_correct.prepare_reply`)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from finesub.llm import correction_translation
from finesub.llm.stages import prepare_task
from finesub_correct.engine import run_source_text
from finesub_correct.prepare_reply import install_prepare_reply_policy

NOTES = "<analysis_notes>\n先看一遍\n</analysis_notes>\n"
REQUEST = "<requested_entries>\n</requested_entries>\n"
PACK = '<context_pack>\n{"general_context": {"global_summary": "杂谈"}, "window_contexts": []}\n</context_pack>\n'
FEEDBACK = '<task_update_feedback>\n{"a": 1}\n</task_update_feedback>\n'


def keep(*names: str) -> str:
    return "<keep_entries>\n" + "".join(f"{name}\n" for name in names) + "</keep_entries>\n"


MIXED = NOTES + REQUEST + keep("请求") + PACK + keep("交付") + FEEDBACK


@pytest.fixture(autouse=True)
def unpatched(monkeypatch):
    # Another test may have installed the policy in this process: start from FineSub's own function.
    current = prepare_task.parse_prepare_reply
    monkeypatch.setattr(prepare_task, "parse_prepare_reply", getattr(current, "__wrapped__", current))


def parse(text: str, **options):
    return prepare_task.parse_prepare_reply(
        text, **{"allow_requests": True, "expect_queries": False, "expect_entries": True, **options}
    )


@pytest.mark.parametrize("allow_requests", [True, False])
@pytest.mark.parametrize("text", [MIXED, PACK + keep("交付") + FEEDBACK + REQUEST + keep("请求")],
                         ids=["request first", "delivery first"])
def test_the_deliverys_own_block_is_read(text, allow_requests):
    with pytest.raises(ValueError, match="exactly one <keep_entries> block, found 2"):
        parse(text, allow_requests=allow_requests)

    install_prepare_reply_policy()
    reply = parse(text, allow_requests=allow_requests, collect_task_feedback=True)
    assert reply.delivered
    assert reply.keep_entries_raw == ("交付",)
    assert reply.context_pack.general_context
    assert '"a": 1' in reply.task_update_feedback
    assert reply.raw == text


@pytest.mark.parametrize("text", [PACK + keep("甲", "乙"), PACK, REQUEST + keep("甲") + PACK, REQUEST + keep("甲")],
                         ids=["delivery", "no keep", "keep only before", "request"])
def test_other_replies_parse_as_before(text):
    before = parse(text)
    install_prepare_reply_policy()
    assert parse(text) == before


@pytest.mark.parametrize("text", [PACK + PACK + keep("甲") + keep("乙"), REQUEST + keep("甲") + keep("乙")],
                         ids=["two deliveries", "two requests"])
def test_a_reply_that_stays_ambiguous_is_still_refused(text):
    install_prepare_reply_policy()
    with pytest.raises(ValueError):
        parse(text)


def test_the_preparation_task_uses_it(monkeypatch):
    def answer(_client, _messages, *, parser, **_options):
        return parser(MIXED)

    monkeypatch.setattr(prepare_task, "_call_and_parse", answer)
    task = {"transcript": "[0001] こんにちは", "client": SimpleNamespace(), "knowledge_enabled": False}
    with pytest.raises(ValueError, match="found 2"):
        prepare_task.run_prepare_task(**task)

    install_prepare_reply_policy()
    assert prepare_task.run_prepare_task(**task)["context_pack"]


def test_it_is_installed_before_the_correction_runs(monkeypatch, tmp_path):
    seen = []

    def run(_request):
        seen.append(parse(MIXED).keep_entries_raw)
        return SimpleNamespace(result=tmp_path / "out.srt")

    monkeypatch.setattr(correction_translation, "run_correction_task", run)
    run_source_text(
        [{"t0": 0.0, "t1": 1.0, "ja": "こんにちは"}],
        output_path=tmp_path / "out.srt", task_id="t", task_artifact_dir=tmp_path, options={},
    )
    assert seen == [("交付",)]
