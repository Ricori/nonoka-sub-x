"""Network and LLM failure diagnostics (`finesub_correct.net_diagnostics`)."""

from __future__ import annotations

import types

import httpx
import pytest

from finesub import api_http
from finesub.llm import http as llm_http
from finesub_correct import llm as llm_worker
from finesub_correct.net_diagnostics import (
    format_exception_diagnostics,
    install_network_diagnostics,
    reset_diagnostics,
    rewrite_desktop_hint,
    trace_to_wire,
)


@pytest.fixture(autouse=True)
def clean_diagnostics(monkeypatch):
    monkeypatch.setattr(api_http, "api_http_client", api_http.api_http_client)
    monkeypatch.setattr(llm_http, "api_http_client", llm_http.api_http_client)
    reset_diagnostics()
    yield
    reset_diagnostics()


def test_httpcore_trace_captures_phase_peer_redacts_secrets_and_emits_breadcrumbs(monkeypatch):
    events: list[tuple[str, dict]] = []

    class FakeWire:
        def event(self, event_type: str, payload: dict) -> None:
            events.append((event_type, dict(payload)))

    monkeypatch.setattr(api_http, "current_route", lambda: api_http.Route(key="direct", label="直连"))
    install_network_diagnostics(wire=FakeWire(), proxy={"policy": True, "url": "socks5://user:secret@127.0.0.1:1080"})

    with api_http.api_http_client(timeout=5.0) as client:
        req = client.build_request("POST", "https://cloud-jp.nonoka.online/v1/llm/chat/completions?key=AIzaSecret123456")
        for hook in client.event_hooks["request"]:
            hook(req)

        class FakeSock:
            def getpeername(self):
                return ("54.64.252.248", 443)

        class FakeStream:
            def get_extra_info(self, key: str):
                return FakeSock() if key == "socket" else None

        trace = req.extensions["trace"]
        with trace_to_wire():
            trace("connection.connect_tcp.started", {})
            trace("connection.connect_tcp.complete", {"return_value": FakeStream()})
            trace("connection.start_tls.started", {})
            trace("connection.start_tls.failed", {"exception": TimeoutError("timed out")})

    assert any(kind == "llm_trace" and "connection.start_tls.started" in payload["text"] for kind, payload in events)

    root = OSError("timed out with Bearer sk-topsecret1234567890")
    root.errno = 10060
    exc = httpx.ConnectTimeout("timed out", request=req)
    exc.__cause__ = root
    exc._harness_api_attempts = [
        {"model": "deepseek-v4.1-flash", "status_code": "NO_RESPONSE_TIMEOUT", "elapsed_sec": 15.0},
    ]

    summary = format_exception_diagnostics(exc)
    assert "phase=connection.start_tls.failed(" in summary
    assert "url=https://cloud-jp.nonoka.online/v1/llm/chat/completions" in summary
    assert "AIzaSecret" not in summary
    assert "sk-topsecret" not in summary
    assert "user:secret" not in summary
    assert "peer=54.64.252.248:443" in summary
    assert "route=直连" in summary
    assert "SOCKS已回退直连" in summary
    assert "attempts=1[deepseek-v4.1-flash:NO_RESPONSE_TIMEOUT(15.0s)]" in summary
    assert "OSError[errno=10060]" in summary
    assert "py=" in summary


def test_desktop_proxy_hint_rewrites_config_toml_wording():
    raw = "cannot reach cloud-jp.nonoka.online (直连): ConnectTimeout. 若这台机器需要代理才能访问它，在 config.toml 设 [api] proxy；若已开代理，检查它是否在运行"
    rewritten = rewrite_desktop_hint(raw)
    assert "config.toml" not in rewritten
    assert "设置 → 网络代理" in rewritten


def test_llm_failure_attaches_diagnostics_and_rewrites_hint(monkeypatch):
    monkeypatch.setattr(api_http, "current_route", lambda: api_http.Route(key="direct", label="直连"))
    install_network_diagnostics(proxy={"policy": True, "url": None})
    cause = TimeoutError("timed out")
    err = api_http.HostUnreachableError("cloud-jp.nonoka.online", api_http.Route("direct", "直连"), cause)
    err.__cause__ = cause
    reply = llm_worker.failure(err)
    assert reply["ok"] is False
    message = reply["error"]["message"]
    assert "config.toml" not in message
    assert "设置 → 网络代理" in message
    assert "[诊断:" in message
    assert "app_proxy=direct" in message
    assert "TimeoutError: timed out" in message
