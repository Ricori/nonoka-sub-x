"""Read a preparation reply that holds the request and the delivery at once, without modifying locked FineSub files.

Both reply templates have a `<keep_entries>`. A smaller model writes both into one reply; FineSub 0.9.0 then looks
for the delivery's blocks in the whole reply, finds two, and every retry fails the same way (#27). FineSub 0.10.0
reads them from the delivery on (caca2331/finesub#29); this does the same for such replies.
"""

from __future__ import annotations

from dataclasses import replace
import functools
from typing import Any

_INSTALLED_ATTRIBUTE = "_nonoka_prepare_reply_policy"


def delivery_of(text: str) -> str:
    """The delivery of a reply with several `<keep_entries>`, with only its first one; any other reply as it is."""

    from finesub.llm.output_tags import find_top_level_tag_spans, last_complete_answer

    if (
        len(find_top_level_tag_spans(text, "keep_entries")) < 2
        or len(find_top_level_tag_spans(text, "context_pack")) != 1
    ):
        return text
    delivery = text[last_complete_answer(text, ("context_pack",)) or 0 :]
    # Requests written after the delivery bring a later one.
    for start, end, _, _ in reversed(find_top_level_tag_spans(delivery, "keep_entries")[1:]):
        delivery = delivery[:start] + delivery[end:]
    return delivery


def install_prepare_reply_policy() -> None:
    """Wrap `parse_prepare_reply`, which the preparation task looks up on its module at each run."""

    from finesub.llm.stages import prepare_task

    original = prepare_task.parse_prepare_reply
    if getattr(original, _INSTALLED_ATTRIBUTE, False):
        return

    @functools.wraps(original)
    def parse_prepare_reply(text: str, **options: Any) -> Any:
        delivery = delivery_of(text)
        reply = original(delivery, **options)
        return reply if delivery == text else replace(reply, raw=text)

    setattr(parse_prepare_reply, _INSTALLED_ATTRIBUTE, True)
    prepare_task.parse_prepare_reply = parse_prepare_reply
