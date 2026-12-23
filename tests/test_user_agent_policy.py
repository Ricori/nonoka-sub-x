"""The `User-Agent` of the correction engine's API requests (`finesub_correct.user_agent`)."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import threading

import httpx
import pytest

from finesub import api_http
from finesub.llm import http as llm_http
from finesub.llm import provider_transports
from finesub_correct.net_diagnostics import install_network_diagnostics, reset_diagnostics
from finesub_correct.user_agent import USER_AGENT, install_user_agent_policy


@pytest.fixture(autouse=True)
def restore_clients(monkeypatch):
    # Other tests install the policies in this process: start from an unpatched client.
    def plain_client(timeout=None, **kwargs):
        return httpx.Client(timeout=timeout, **{**api_http.client_kwargs(), **kwargs})

    monkeypatch.setattr(api_http, "api_http_client", plain_client)
    monkeypatch.setattr(llm_http, "api_http_client", plain_client)
    monkeypatch.setattr(api_http, "configured_proxy", lambda: api_http.DIRECT)
    reset_diagnostics()
    yield
    reset_diagnostics()


@pytest.fixture
def picky_server():
    """Refuses Python HTTP libraries by name, as Bilibili's public translation API does."""

    seen: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            agent = self.headers.get("User-Agent", "")
            seen.append(agent)
            refused = agent.startswith(("python-httpx", "OpenAI/Python"))
            chunk = {"choices": [{"index": 0, "delta": {"content": "你好"}, "finish_reason": "stop"}]}
            body = b"<!DOCTYPE html>" if refused else f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode()
            self.send_response(412 if refused else 200)
            self.send_header("Content-Type", "text/html" if refused else "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}/v1", seen
    server.shutdown()
    server.server_close()


def _generate(base_url: str) -> dict:
    return provider_transports.openai_compat_generate(
        base_url=base_url,
        api_key="test",
        model="Index-Translate-35B-A3B",
        messages=[{"role": "user", "content": "hello"}],
        max_tokens=16,
        thinking_level=None,
        timeout=10.0,
        progress=llm_http.StreamProgress(),
    )


def test_a_server_that_refuses_python_libraries_is_reached(picky_server):
    base_url, seen = picky_server
    with pytest.raises(provider_transports.ProviderHTTPError, match="HTTP 412"):
        _generate(base_url)
    assert seen[-1].startswith("python-httpx/")

    install_user_agent_policy()
    assert "你好" in json.dumps(_generate(base_url), ensure_ascii=False)
    assert seen[-1] == USER_AGENT


@pytest.mark.parametrize("diagnostics_first", [True, False])
def test_it_composes_with_the_network_diagnostics(diagnostics_first):
    installers = [install_network_diagnostics, install_user_agent_policy]
    for install in installers if diagnostics_first else reversed(installers):
        install()
    with llm_http.llm_http_client(timeout=5.0) as client:
        assert client.headers["User-Agent"] == USER_AGENT
        assert any(hook.__name__ == "attach_trace" for hook in client.event_hooks["request"])


def test_a_name_the_caller_gave_is_kept():
    install_user_agent_policy()
    with llm_http.llm_http_client(timeout=5.0, headers={"User-Agent": "other"}) as client:
        assert client.headers["User-Agent"] == "other"
