"""The sidecar ends with the desktop that started it, also when that one never got to stop it."""

from __future__ import annotations

import subprocess
import sys
import threading
import unittest
from unittest.mock import patch

from nonoka_x import sidecar


class ParentWatchTests(unittest.TestCase):
    def test_a_killed_parent_stops_the_sidecar(self) -> None:
        parent = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        stopped = threading.Event()
        try:
            sidecar.stop_with_parent(parent.pid, stopped.set)
            self.assertFalse(stopped.wait(1.5), "stopped while the parent was running")
        finally:
            parent.kill()
            parent.wait()
        self.assertTrue(stopped.wait(5), "the parent is gone and nothing stopped")

    def test_a_parent_that_cannot_be_watched_stops_nothing(self) -> None:
        stopped = threading.Event()
        with patch.object(sidecar, "wait_for_exit", side_effect=OSError("access denied")):
            sidecar.stop_with_parent(1, stopped.set)
            self.assertFalse(stopped.wait(0.3))


if __name__ == "__main__":
    unittest.main()
