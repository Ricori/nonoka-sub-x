"""Whether a failure is one the task can go on past (`--accept-flawed`): the retries of one window, or of the
preparation, ran out on answers that never passed, or the content filter blocked it. Then the task card offers to
go on with that stretch as it is; anything else -- a key, a quota, the network -- would stop the task again."""

from __future__ import annotations

#: Where FineSub gives a window up (`llm/stages/correction/attempts.py`): the function that accepts it flawed instead.
GIVEN_UP = "out_of_tries"


def can_accept_flawed(exc: BaseException) -> bool:
    from finesub.llm.content_filter import ContentFilterExhaustedError
    from finesub.llm.research import ResearchReplyError

    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, (ContentFilterExhaustedError, ResearchReplyError)):
            return True
        frame = current.__traceback__
        while frame is not None:
            if frame.tb_frame.f_code.co_name == GIVEN_UP:
                return True
            frame = frame.tb_next
        current = current.__cause__ or current.__context__
    return False
