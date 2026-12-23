"""Name the app in the engine's API requests, without modifying locked FineSub files.

FineSub sets no `User-Agent`, so its requests went out as `python-httpx/<version>`.
Some services refuse the default names of Python HTTP libraries before looking at
the request: Bilibili's public Index-Translate API answers them with an HTML page
and HTTP 412, also through a user's own relay, which passes the header on (#25).
"""

from __future__ import annotations

from typing import Any

USER_AGENT = "nonoka-sub-x"

_INSTALLED_ATTRIBUTE = "_nonoka_user_agent_policy"
_LIBRARY_DEFAULT = "python-httpx/"


def install_user_agent_policy() -> None:
    """Clients from FineSub's `api_http_client` send `USER_AGENT` unless the caller named another."""

    try:
        from finesub import api_http
        from finesub.llm import http as llm_http
    except ImportError:
        return

    original_client = api_http.api_http_client
    if getattr(original_client, _INSTALLED_ATTRIBUTE, False):
        return

    def api_http_client(timeout: Any = None, **kwargs: Any) -> Any:
        client = original_client(timeout, **kwargs)
        if client.headers.get("User-Agent", "").startswith(_LIBRARY_DEFAULT):
            client.headers["User-Agent"] = USER_AGENT
        return client

    setattr(api_http_client, _INSTALLED_ATTRIBUTE, True)
    api_http.api_http_client = api_http_client
    # `llm.http` holds its own reference, taken when it was imported.
    llm_http.api_http_client = api_http_client
