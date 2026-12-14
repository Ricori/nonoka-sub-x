"""An endpoint that refuses the reasoning effort is asked again without it (`finesub_correct.reasoning_effort`)."""

from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading

import pytest

from finesub.llm import provider_transports
from finesub.llm.http import StreamProgress
from finesub_correct.reasoning_effort import install_reasoning_effort_policy, reset_refused_efforts

OPENAI_ANSWER = (
    'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
    'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n'
    "data: [DONE]\n\n"
)
ANTHROPIC_ANSWER = "".join(
    f"event: {event['type']}\ndata: {json.dumps(event)}\n\n"
    for event in (
        {"type": "message_start", "message": {"id": "m", "model": "m", "usage": {"input_tokens": 1}}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ok"}},
        {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 1}},
        {"type": "message_stop"},
    )
)


@pytest.fixture(autouse=True)
def installed(monkeypatch):
    for name in ("openai_compat_generate", "anthropic_generate"):
        monkeypatch.setattr(provider_transports, name, getattr(provider_transports, name))
    monkeypatch.setattr(provider_transports.prompt_cache, "_rejecting_endpoints", set())
    reset_refused_efforts()
    install_reasoning_effort_policy()
    yield
    reset_refused_efforts()


@contextmanager
def endpoint(refuse):
    """A local provider: `refuse(body)` gives `(status, text)` to reject a request, or None to answer it."""

    seen: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append(body)
            status, text = refuse(body) or (200, None)
            if text is None:
                text = ANTHROPIC_ANSWER if self.path.endswith("/messages") else OPENAI_ANSWER
            payload = text.encode()
            self.send_response(status)
            self.send_header("Content-Type", "text/event-stream" if status == 200 else "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", seen
    finally:
        server.shutdown()
        server.server_close()


def ask(base_url, *, dialect="openai_compat", model="vendor-large", level="medium", system=False):
    messages = [{"role": "system", "content": "s"}] if system else []
    data = getattr(provider_transports, f"{dialect}_generate")(
        base_url=base_url,
        api_key="fake",
        model=model,
        messages=[*messages, {"role": "user", "content": "hi"}],
        max_tokens=100,
        thinking_level=level,
        timeout=10.0,
        progress=StreamProgress(),
    )
    return data["choices"][0]["message"]["content"]


def efforts(seen):
    return [body.get("reasoning_effort") or (body.get("output_config") or {}).get("effort") for body in seen]


@pytest.mark.parametrize("dialect", ["openai_compat", "anthropic"])
def test_an_endpoint_that_takes_the_effort_is_asked_once(dialect):
    with endpoint(lambda body: None) as (url, seen):
        assert ask(url, dialect=dialect) == "ok"
    assert efforts(seen) == ["medium"]


@pytest.mark.parametrize("dialect", ["openai_compat", "anthropic"])
@pytest.mark.parametrize(
    "refusal",
    [
        (400, '{"error":{"message":"Unsupported parameter: reasoning_effort"}}'),
        (422, '{"detail":[{"type":"extra_forbidden","loc":["body","reasoning_effort"]}]}'),
        (400, '{"error":"this model does not support thinking"}'),
        (400, "Bad Request"),
    ],
)
def test_a_refused_effort_is_dropped_and_remembered(dialect, refusal, capsys):
    def refuse(body):
        return refusal if "reasoning_effort" in body or "output_config" in body else None

    with endpoint(refuse) as (url, seen):
        assert ask(url, dialect=dialect) == "ok"
        assert ask(url, dialect=dialect) == "ok"
    assert efforts(seen) == ["medium", None, None]
    assert capsys.readouterr().err.count("refused reasoning effort") == 1


def test_a_refusal_is_remembered_for_that_model_and_word_only():
    def refuse(body):
        return (400, "no") if body.get("model") == "plain" and body.get("reasoning_effort") == "high" else None

    with endpoint(refuse) as (url, seen):
        ask(url, model="plain", level="high")
        ask(url, model="plain", level="low")
        ask(url, model="thinker", level="high")
    assert efforts(seen) == ["high", None, "low", "high"]


def test_a_request_wrong_for_another_reason_surfaces_and_is_not_remembered():
    broken = True

    def refuse(body):
        return (400, "context too long") if broken else None

    with endpoint(refuse) as (url, seen):
        with pytest.raises(provider_transports.ProviderHTTPError, match="context too long"):
            ask(url)
        broken = False
        ask(url)
    assert efforts(seen) == ["medium", None, "medium"]


@pytest.mark.parametrize("status", [401, 429, 500])
def test_other_failures_are_not_asked_again(status):
    with endpoint(lambda body: (status, "no")) as (url, seen):
        with pytest.raises(provider_transports.ProviderHTTPError):
            ask(url)
    assert efforts(seen) == ["medium"]


def test_a_call_without_an_effort_is_left_alone():
    with endpoint(lambda body: (400, "no")) as (url, seen):
        with pytest.raises(provider_transports.ProviderHTTPError):
            ask(url, level="")
    assert efforts(seen) == [None]


def test_an_endpoint_that_refuses_the_cache_key_too_still_answers():
    def refuse(body):
        for field in ("prompt_cache_key", "reasoning_effort"):
            if field in body:
                return 400, f"unknown field {field}"
        return None

    with endpoint(refuse) as (url, seen):
        assert ask(url, system=True) == "ok"
        assert ask(url, system=True) == "ok"
    assert "prompt_cache_key" not in seen[-1] and efforts(seen)[-1] is None
    assert len(seen) == 4  # both, without the key, without either; then learnt


def test_installing_twice_wraps_once():
    wrapped = provider_transports.openai_compat_generate
    install_reasoning_effort_policy()
    assert provider_transports.openai_compat_generate is wrapped
