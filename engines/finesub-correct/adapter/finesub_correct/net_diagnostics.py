"""Detailed network and LLM failure diagnostics, without modifying locked FineSub files.

Captures httpcore connection-phase traces (TCP connect, TLS handshake, proxy
CONNECT, response headers, resolved peer IP and timing) for outbound API calls,
emits lightweight phase breadcrumbs over the wire during `llm.complete` so even
a sidecar timeout reports the exact phase it stalled in, and formats a compact
diagnostic suffix for both task failures and settings-page model tests.
"""

from __future__ import annotations

from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
import importlib.util
from pathlib import Path
import re
import sys
import threading
import time
from typing import Any, Iterator, Mapping
from urllib.parse import urlsplit

_INSTALLED_ATTRIBUTE = "_nonoka_net_diagnostics"
_HOOK_ATTRIBUTE = "_nonoka_net_trace_attached"
_STATE = threading.local()

_TRACE_LOCK = threading.Lock()
_ACTIVE_WIRE: Any = None
_LAUNCH_PROXY: dict[str, Any] = {}
_LAST_GLOBAL_TRACE: "_RequestTrace | None" = None

#: Key httpcore trace steps worth forwarding as live breadcrumbs during `llm.complete`.
_BREADCRUMB_EVENTS = frozenset({
    "connection.connect_tcp.started",
    "connection.connect_tcp.complete",
    "connection.connect_tcp.failed",
    "connection.start_tls.started",
    "connection.start_tls.complete",
    "connection.start_tls.failed",
    "proxy.connect_tcp.started",
    "proxy.connect_tcp.complete",
    "proxy.connect_tcp.failed",
    "proxy.start_tls.started",
    "proxy.start_tls.complete",
    "proxy.start_tls.failed",
    "http11.send_request_headers.started",
    "http11.receive_response_headers.started",
    "http11.receive_response_headers.complete",
    "http11.receive_response_headers.failed",
})

_PEER_EVENTS = frozenset({
    "connection.connect_tcp.complete",
    "proxy.connect_tcp.complete",
})

_SECRET_PATTERNS = (
    re.compile(r"(Bearer\s+)[A-Za-z0-9._~-]+", re.IGNORECASE),
    re.compile(r"\b(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9._-]{10,})"),
    re.compile(r"(://)([^/\s:@]+:[^/\s@]+)(@)"),
)

_CONFIG_TOML_HINT = "在 config.toml 设 [api] proxy"
_DESKTOP_PROXY_HINT = "在软件「设置 → 网络代理」配置 HTTP 代理"


@dataclass
class _RequestTrace:
    url: str
    route: str
    started_at: float
    last_event: str = "request.prepared"
    last_event_at: float = 0.0
    peer: str = ""
    status_code: int | None = None
    trace_error: str = ""

    def elapsed(self, now: float | None = None) -> float:
        return max(0.0, (time.monotonic() if now is None else now) - self.started_at)

    def summary(self, now: float | None = None) -> str:
        parts = [f"{self.last_event} (+{self.elapsed(now):.1f}s)", f"url={self.url}", f"route={self.route}"]
        if self.peer:
            parts.append(f"peer={self.peer}")
        if self.status_code is not None:
            parts.append(f"status={self.status_code}")
        if self.trace_error:
            parts.append(f"err={self.trace_error}")
        return ", ".join(parts)


def _redact(text: str) -> str:
    cleaned = " ".join(str(text or "").split())
    for pattern in _SECRET_PATTERNS:
        if pattern.groups == 1:
            cleaned = pattern.sub(r"\1[redacted]", cleaned)
        elif pattern.groups == 3:
            cleaned = pattern.sub(r"\1***\3", cleaned)
        else:
            cleaned = pattern.sub("[redacted]", cleaned)
    return cleaned


def _safe_url(raw: Any) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    try:
        parsed = urlsplit(text)
    except ValueError:
        return _redact(text)[:120]
    host = parsed.hostname or ""
    if not host:
        return _redact(text)[:120]
    if ":" in host:
        host = f"[{host}]"
    port = f":{parsed.port}" if parsed.port else ""
    path = parsed.path or ""
    return f"{parsed.scheme}://{host}{port}{path}"


def _short_python() -> str:
    parts = Path(sys.executable).parts
    tail = parts[-3:] if len(parts) >= 3 else parts
    return "/".join(tail)


def _describe_launch_proxy() -> str:
    if not _LAUNCH_PROXY:
        return ""
    policy = bool(_LAUNCH_PROXY.get("policy"))
    url = str(_LAUNCH_PROXY.get("url") or "").strip()
    if not policy:
        return "app_proxy=off"
    if not url:
        return "app_proxy=direct"
    shown = _redact(url)
    if url.lower().startswith("socks"):
        return f"app_proxy={shown}(SOCKS已回退直连)"
    return f"app_proxy={shown}"


def _extract_peer(info: Mapping[str, Any]) -> str:
    stream = info.get("return_value")
    if stream is None:
        return ""
    try:
        sock = stream.get_extra_info("socket")
        if sock is None:
            return ""
        peer = sock.getpeername()
        if isinstance(peer, tuple) and len(peer) >= 2:
            host = f"[{peer[0]}]" if ":" in str(peer[0]) else str(peer[0])
            return f"{host}:{peer[1]}"
    except Exception:  # noqa: BLE001 - best-effort diagnostic
        return ""
    return ""


def _record_trace(trace: _RequestTrace) -> None:
    global _LAST_GLOBAL_TRACE
    _STATE.last_trace = trace
    with _TRACE_LOCK:
        _LAST_GLOBAL_TRACE = trace


def _latest_trace() -> _RequestTrace | None:
    local = getattr(_STATE, "last_trace", None)
    if local is not None:
        return local
    with _TRACE_LOCK:
        return _LAST_GLOBAL_TRACE


def reset_diagnostics() -> None:
    """Clear recorded traces and launch proxy context (for tests)."""

    global _LAST_GLOBAL_TRACE, _ACTIVE_WIRE
    _STATE.last_trace = None
    _STATE.wire_trace_depth = 0
    with _TRACE_LOCK:
        _LAST_GLOBAL_TRACE = None
        _ACTIVE_WIRE = None
        _LAUNCH_PROXY.clear()


def _emit_breadcrumb(text: str) -> None:
    if getattr(_STATE, "wire_trace_depth", 0) <= 0:
        return
    with _TRACE_LOCK:
        wire = _ACTIVE_WIRE
    if wire is None:
        return
    try:
        wire.event("llm_trace", {"text": text})
    except Exception:  # noqa: BLE001 - diagnostics must never break requests
        pass


@contextmanager
def trace_to_wire() -> Iterator[None]:
    """Emit compact connection-phase breadcrumbs on the protocol wire during a call."""

    depth = getattr(_STATE, "wire_trace_depth", 0)
    _STATE.wire_trace_depth = depth + 1
    _STATE.last_trace = None
    try:
        yield
    finally:
        _STATE.wire_trace_depth = depth


def rewrite_desktop_hint(message: str) -> str:
    """Replace FineSub CLI's `config.toml` proxy hint with the desktop's settings path."""

    return message.replace(_CONFIG_TOML_HINT, _DESKTOP_PROXY_HINT)


def _cause_chain(exc: BaseException) -> str:
    items: list[str] = []
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen and len(items) < 5:
        seen.add(id(current))
        name = type(current).__name__
        errno = getattr(current, "errno", None)
        winerror = getattr(current, "winerror", None)
        text = _redact(str(current))
        if len(text) > 120:
            text = text[:120] + "…"
        extra = ""
        if winerror is not None:
            extra = f"[winerror={winerror}]"
        elif errno is not None:
            extra = f"[errno={errno}]"
        entry = f"{name}{extra}" + (f": {text}" if text else "")
        items.append(entry)
        current = current.__cause__ or current.__context__
    # Only report chain when there is a nested cause beyond the top exception,
    # or when an OS error code adds information not already in str(exc).
    if len(items) <= 1 and "[winerror=" not in (items[0] if items else "") and "[errno=" not in (items[0] if items else ""):
        return ""
    return " <- ".join(items[1:] if len(items) > 1 else items)


def _attempts_summary(exc: BaseException) -> str:
    attempts = getattr(exc, "_harness_api_attempts", None)
    if not isinstance(attempts, list) or not attempts:
        return ""
    shown: list[str] = []
    for item in attempts[-3:]:
        if not isinstance(item, Mapping):
            continue
        model = str(item.get("model") or "")
        status = item.get("status_code")
        elapsed = item.get("elapsed_sec")
        err_type = str(item.get("error_type") or "")
        piece = model or "call"
        if status not in (None, ""):
            piece += f":{status}"
        elif err_type:
            piece += f":{err_type}"
        if isinstance(elapsed, (int, float)):
            piece += f"({elapsed:.1f}s)"
        shown.append(piece)
    if not shown:
        return ""
    prefix = f"attempts={len(attempts)}"
    return f"{prefix}[{', '.join(shown)}]"


def _request_url_from_exc(exc: BaseException) -> str:
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        request = getattr(current, "request", None) or getattr(current, "_request", None)
        if request is not None and getattr(request, "url", None) is not None:
            return _safe_url(request.url)
        current = current.__cause__ or current.__context__
    return ""


def format_exception_diagnostics(exc: BaseException) -> str:
    """Compact, secret-free network/environment diagnostic line for a failed LLM call."""

    parts: list[str] = []
    trace = _latest_trace()
    exc_url = _request_url_from_exc(exc)
    if trace is not None and (not exc_url or exc_url == trace.url):
        parts.append(f"phase={trace.last_event}(+{trace.elapsed():.1f}s)")
        parts.append(f"url={trace.url}")
        if trace.peer:
            parts.append(f"peer={trace.peer}")
        parts.append(f"route={trace.route}")
    else:
        if exc_url:
            parts.append(f"url={exc_url}")
        try:
            from finesub.api_http import current_route

            parts.append(f"route={current_route().label}")
        except Exception:  # noqa: BLE001 - optional outside FineSub
            pass

    app_proxy = _describe_launch_proxy()
    if app_proxy:
        parts.append(app_proxy)

    attempts = _attempts_summary(exc)
    if attempts:
        parts.append(attempts)

    cause = _cause_chain(exc)
    if cause:
        parts.append(f"cause={cause}")

    if parts:
        parts.append(f"py={_short_python()}")
    return "; ".join(parts)


def install_tqdm_policy() -> None:
    """Without tqdm, FineSub's guard yields inside its `except`, so Python blames tqdm for every later failure."""

    if importlib.util.find_spec("tqdm") is not None:
        return
    try:
        from finesub import reporting
    except ImportError:
        return
    reporting._disabled_tqdm = nullcontext


def install_network_diagnostics(wire: Any = None, proxy: Mapping[str, Any] | None = None) -> None:
    """Attach httpcore phase tracing to FineSub's `api_http_client`."""

    global _ACTIVE_WIRE
    with _TRACE_LOCK:
        if wire is not None:
            _ACTIVE_WIRE = wire
        if proxy is not None:
            _LAUNCH_PROXY.clear()
            _LAUNCH_PROXY.update(dict(proxy))

    try:
        from finesub import api_http
    except ImportError:
        return

    original_client = api_http.api_http_client
    if getattr(original_client, _INSTALLED_ATTRIBUTE, False):
        return

    def attach_trace(request: Any) -> None:
        if request.extensions.get(_HOOK_ATTRIBUTE):
            return
        request.extensions[_HOOK_ATTRIBUTE] = True
        now = time.monotonic()
        trace = _RequestTrace(
            url=_safe_url(request.url),
            route=api_http.current_route().label,
            started_at=now,
            last_event_at=now,
        )
        _record_trace(trace)
        previous = request.extensions.get("trace")

        def observe(name: str, info: dict[str, Any]) -> None:
            event_now = time.monotonic()
            trace.last_event = name
            trace.last_event_at = event_now
            if name in _PEER_EVENTS:
                peer = _extract_peer(info)
                if peer:
                    trace.peer = peer
            elif name == "http11.receive_response_headers.complete":
                returned = info.get("return_value")
                if isinstance(returned, tuple) and len(returned) >= 2 and isinstance(returned[1], int):
                    trace.status_code = returned[1]
            elif name.endswith(".failed"):
                exc = info.get("exception")
                if exc is not None:
                    trace.trace_error = f"{type(exc).__name__}: {_redact(str(exc))[:80]}"
            _record_trace(trace)
            if name in _BREADCRUMB_EVENTS:
                _emit_breadcrumb(trace.summary(event_now))
            if previous is not None:
                previous(name, info)

        request.extensions["trace"] = observe

    def api_http_client(timeout: Any = None, **kwargs: Any) -> Any:
        client = original_client(timeout, **kwargs)
        client.event_hooks["request"].append(attach_trace)
        return client

    setattr(api_http_client, _INSTALLED_ATTRIBUTE, True)
    api_http.api_http_client = api_http_client
    try:
        from finesub.llm import http as llm_http

        llm_http.api_http_client = api_http_client
    except ImportError:
        pass
