"""Signing the subtitle engine's own Codex in and out, from the settings page.

The correction package says where that login lives and with which command it is
made (`codex.status`, `codex.command`); Codex itself opens the browser and
waits for it. That is a program of minutes, so it runs here beside the sidecar's
other work, one at a time, and the page asks how it stands.
"""

from __future__ import annotations

from collections import deque
import re
import subprocess
import threading
from typing import Any, Callable, Mapping

from .runtime.fsops import no_window

#: A sign-in nobody finishes is ended after this long.
LOGIN_SECONDS = 600.0
LOGOUT_SECONDS = 60.0
_URL = re.compile(r"https://\S+")


class CodexLogin:
    """`ask` puts one operation to the correction package's resident process."""

    def __init__(self, ask: Callable[[str, Mapping[str, Any]], Any]) -> None:
        self._ask = ask
        self._lock = threading.Lock()
        self._process: subprocess.Popen[str] | None = None
        self._lines: deque[str] = deque(maxlen=20)
        self._url = ""

    def status(self) -> dict[str, Any]:
        """`{state, detail, running, url}`; `url` is the sign-in page of a login under way, for a browser that did
        not open."""

        found = dict(self._ask("codex.status", {}) or {})
        with self._lock:
            running = self._process is not None and self._process.poll() is None
            return {**found, "running": running, "url": self._url if running else ""}

    def act(self, action: str) -> dict[str, Any]:
        """`login` (a second one while it runs changes nothing), `cancel` or `logout`; the status after it."""

        if action == "cancel":
            self.stop()
        elif action == "login":
            with self._lock:
                idle = self._process is None or self._process.poll() is not None
            if idle:
                told = self._ask("codex.command", {"action": "login"})
                self._start(told)
        elif action == "logout":
            self.stop()
            told = self._ask("codex.command", {"action": "logout"})
            subprocess.run(told["command"], env=dict(told["environment"]), stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=LOGOUT_SECONDS, check=False, creationflags=no_window())
        else:
            raise ValueError(f"unknown action {action!r}")
        return self.status()

    def stop(self) -> None:
        with self._lock:
            process = self._process
        if process is not None and process.poll() is None:
            process.kill()
            process.wait()

    def _start(self, told: Mapping[str, Any]) -> None:
        process = subprocess.Popen(told["command"], env=dict(told["environment"]), stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8",
                                   errors="replace", creationflags=no_window())
        with self._lock:
            self._process, self._url = process, ""
            self._lines.clear()
        threading.Thread(target=self._read, args=(process,), name="nonoka-codex-login", daemon=True).start()
        timer = threading.Timer(LOGIN_SECONDS, process.kill)
        timer.daemon = True
        timer.start()

    def _read(self, process: subprocess.Popen[str]) -> None:
        assert process.stdout is not None
        with process.stdout as output:
            for line in output:
                found = _URL.search(line)
                with self._lock:
                    if self._process is process:
                        self._lines.append(line.rstrip())
                        if found and not self._url:
                            self._url = found.group(0).rstrip(".,)")
        process.wait()


__all__ = ["CodexLogin"]
