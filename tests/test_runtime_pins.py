"""The runtime pins (`src/nonoka_x/resources/RUNTIME_PINS.json`) and the engine's bootstrap surface.

`RUNTIME_PINS.json` records what the FineSub runtime is pinned to as of the
start of the refactor (docs/transcription-engines-plan.md, WP-Q item 5): every
package of both runtime locks with version and artefact hashes, every tool
with version, address and hash, every model with revision and file hashes,
the download sources, and the `finesub_bootstrap` constants that decide which
model files are loaded and what the products are called. Since the owner
unlocked `finesub_bootstrap/` (2026-11-11), this is what guards those
contents: whatever Nonoka ships in their place has to state the same pins.

Since WP-R1 the source is Nonoka's own manifests (`nonoka_x.runtime.manifests`):
the runtime lock, the tools and the models, plus the Python interpreter build
the environment layer is based on (plan 4.2 items 13 and 14). Three sections
are not Nonoka's to restate and still come from `finesub_bootstrap`: the
China-mirror lock (`python.cn`; not copied, plan 4.2 item 13), the download
sources, and the engine constants. The transcription package keeps reading
`finesub_bootstrap`'s own copies at run time, so those are held to the same
record too (what `scripts/quality_gate.py` checks).

The derivation lives in `tests/quality_harness/pins.py`. Regenerate the record
with `python -m tests.quality_harness.pins write` (or
`python tests/test_runtime_pins.py --write`) -- only for a pin change the owner
approved, committed on its own.

`tests/fixtures/quality/bootstrap-surface.json` lists every `finesub_bootstrap`
name the locked engine files use. Whatever supplies `finesub_bootstrap` to
the engine must provide each of them, importable without torch or numpy.
"""

from __future__ import annotations

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
for entry in (ROOT, ROOT / "src"):
    if str(entry) not in sys.path:
        sys.path.insert(0, str(entry))

from nonoka_x.runtime import layer_manifest as lm, manifests  # noqa: E402
from nonoka_x.runtime.paths import NonokaPaths  # noqa: E402
from nonoka_x.runtime.standalone_tools import StandaloneTool  # noqa: E402
from tests.quality_harness import pins  # noqa: E402

BOOTSTRAP_SECTIONS = pins.BOOTSTRAP_SECTIONS
SECTIONS = pins.SECTIONS


def derived_pins() -> dict:
    """The pins as Nonoka's manifests state them (`pins.derive`, with the engine constants)."""

    return pins.with_constants(pins.derive())


def write() -> Path:
    return pins.write()


class RuntimePinsTests(unittest.TestCase):
    maxDiff = None

    def setUp(self) -> None:
        self.recorded = json.loads(pins.PINS_FILE.read_text(encoding="utf-8"))

    def test_the_record_matches_what_nonokas_manifests_pin(self) -> None:
        derived = derived_pins()
        self.assertEqual(sorted(derived), sorted(self.recorded))
        for section in SECTIONS:
            with self.subTest(section):
                self.assertEqual(derived[section], self.recorded[section])
        # Nothing left out and nothing added: the whole document, rule and schema included.
        self.assertEqual(json.loads(pins.render(derived)), self.recorded)
        self.assertEqual(pins.problems(self.recorded), [])

    def test_a_section_left_out_or_added_is_reported(self) -> None:
        without = {key: value for key, value in self.recorded.items() if key != "interpreter"}
        self.assertIn("RUNTIME_PINS.json section differs from Nonoka's manifests: interpreter",
                      pins.problems(without))
        extra = {**self.recorded, "unrecorded": {}}
        self.assertIn("RUNTIME_PINS.json section differs from Nonoka's manifests: unrecorded",
                      pins.problems(extra))

    def test_finesub_bootstraps_own_files_state_the_same_pins(self) -> None:
        derived = pins.with_constants(pins.derive_bootstrap())
        # Save the one address Nonoka pins and finesub_bootstrap leaves moving (`pins.BOOTSTRAP_MOVING`).
        expected = pins.bootstrap_view(self.recorded)
        for section in BOOTSTRAP_SECTIONS:
            with self.subTest(section):
                self.assertEqual(derived[section], expected[section])

    def test_only_the_separator_index_is_left_moving_in_finesub_bootstrap(self) -> None:
        self.assertEqual(set(pins.BOOTSTRAP_MOVING), {("separator", "download_checks.json")})
        derived = pins.with_constants(pins.derive_bootstrap())
        entry = next(item for item in derived["models"]["separator"]["files"]
                     if item["name"] == "download_checks.json")
        self.assertEqual(entry, {"name": "download_checks.json",
                                 "url": pins.BOOTSTRAP_MOVING[("separator", "download_checks.json")]})
        pinned = next(item for item in self.recorded["models"]["separator"]["files"]
                      if item["name"] == "download_checks.json")
        self.assertEqual((pinned["size"], pinned["sha256"][:8]), (28267, "d3622e1f"))

    def test_the_interpreter_is_the_pinned_standalone_build(self) -> None:
        interpreter = self.recorded["interpreter"]
        self.assertEqual(interpreter["build"], "cpython-3.12.1+20240107-x86_64-pc-windows-msvc-shared-install_only")
        self.assertEqual((interpreter["implementation"], interpreter["version"]), ("cpython", "3.12.1"))
        self.assertTrue(interpreter["url"].startswith("https://github.com/astral-sh/python-build-standalone/"))
        self.assertTrue(interpreter["url"].endswith(".tar.gz"))
        self.assertRegex(interpreter["sha256"], r"^[0-9a-f]{64}$")
        # The prefix the sandbox experiment recorded (docs/engine-sandbox-experiment.md, 2.0).
        self.assertTrue(interpreter["sha256"].startswith("fd5a9e0f"))
        self.assertGreater(interpreter["size"], 0)

    def test_the_lock_is_for_the_pinned_interpreter(self) -> None:
        version = tuple(int(part) for part in self.recorded["interpreter"]["version"].split("."))
        requires = re.fullmatch(r">=(\d+)\.(\d+)", self.recorded["python"]["requires"])
        self.assertIsNotNone(requires)
        self.assertGreaterEqual(version[:2], tuple(int(part) for part in requires.groups()))
        self.assertTrue(manifests.RUNTIME_LOCK.name.endswith(f"py{version[0]}{version[1]}.toml"))

    def test_every_package_is_pinned_by_version_and_hash(self) -> None:
        for lock in ("global", "cn"):
            packages = self.recorded["python"][lock]
            self.assertGreater(len(packages), 50, lock)
            for package in packages:
                with self.subTest(lock=lock, package=package["name"]):
                    self.assertTrue(package["version"])
                    artefacts = [*package["wheels"], *([package["sdist"]] if "sdist" in package else [])]
                    hashes = [item["sha256"] for item in artefacts]
                    if "archive" in package:
                        hashes.append(package["archive"]["hashes"]["sha256"])
                    self.assertTrue(hashes and all(hashes), "every artefact carries a sha256")
        names = {package["name"] for package in self.recorded["python"]["global"]}
        self.assertTrue({"torch", "ctranslate2", "audio-separator"} <= names)

    def test_every_tool_and_model_file_is_pinned(self) -> None:
        for tool in self.recorded["tools"]["resources"]:
            with self.subTest(tool=tool["id"]):
                self.assertTrue(tool["version"] and tool["url"] and tool["sha256"])
        self.assertIn("ffmpeg", {tool["id"] for tool in self.recorded["tools"]["resources"]})
        for model_id, model in self.recorded["models"].items():
            with self.subTest(model=model_id):
                self.assertTrue(model["files"])
                if "repo" in model:
                    self.assertRegex(model["revision"], r"^[0-9a-f]{40}$")
                # Every file is pinned, the separator's upstream index included (model-manifest `_note`).
                unpinned = [item["name"] for item in model["files"] if not item.get("sha256")]
                self.assertEqual(unpinned, [])

    def test_the_model_constants_name_the_pinned_models(self) -> None:
        constants = self.recorded["engine_constants"]["finesub_bootstrap.model_caches"]
        self.assertEqual(constants["WHISPER_REPO_ID"], "mobiuslabsgmbh/faster-whisper-large-v3-turbo")
        separator_files = {item["name"] for item in self.recorded["models"]["separator"]["files"]}
        self.assertIn(constants["SEPARATOR_CHECKPOINT"], separator_files)


class BootstrapSurfaceTests(unittest.TestCase):
    def test_the_locked_engine_uses_exactly_the_recorded_surface(self) -> None:
        recorded = json.loads(pins.SURFACE_FILE.read_text(encoding="utf-8"))
        self.assertEqual(pins.bootstrap_surface(), recorded)

    def test_every_name_the_engine_uses_resolves_without_the_asr_stack(self) -> None:
        recorded = json.loads(pins.SURFACE_FILE.read_text(encoding="utf-8"))
        self.assertEqual(pins.unresolvable(recorded), [])


class InstalledStandaloneToolTests(unittest.TestCase):
    """`pins.measure` looks at the yt-dlp the app runs, not at a copy an old tool layer still holds."""

    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.paths = NonokaPaths.for_roots(self.root / "data")
        self.tool = StandaloneTool(self.paths, {
            "id": "yt-dlp", "version": "2.0", "required_files": ["yt_dlp/__init__.py"],
            "asset": {"url": "https://example.invalid/yt.whl", "size": 1, "sha256": "0" * 64}})
        # The tool layer as published before yt-dlp left it: 1.0 inside.
        self.layer = self.root / "tools"
        (self.layer / "yt-dlp/yt_dlp").mkdir(parents=True)
        (self.layer / "yt-dlp/yt_dlp/__init__.py").write_text("# 1.0\n", encoding="utf-8")
        (self.layer / lm.MANIFEST_NAME).write_text(json.dumps(
            {"sources": {"tools": [{"id": "yt-dlp", "directory": "yt-dlp", "version": "1.0"}]}}), encoding="utf-8")

    def install(self, version: str) -> Path:
        directory = self.paths.layer_version("yt-dlp", version)
        (directory / "yt_dlp").mkdir(parents=True)
        (directory / "yt_dlp/__init__.py").write_text(f"# {version}\n", encoding="utf-8")
        files, empty = lm.scan(directory)
        (directory / lm.MANIFEST_NAME).write_bytes(lm.render(lm.LayerManifest("yt-dlp", files, empty_dirs=empty)))
        self.paths.layer_pointer("yt-dlp").write_text(
            json.dumps({"schema": 1, "layer": "yt-dlp", "version": version}), encoding="utf-8")
        return directory

    def problems(self) -> list[str]:
        pinned = {"python": {"global": []}, "models": {}, "tools": {"resources": [
            {"id": "yt-dlp", "version": "2.0", "required_files": ["yt_dlp/__init__.py"]}]}}
        result = pins.measure(Path(sys.executable), self.root / "models", self.layer, pinned,
                              standalone={"yt-dlp": self.tool})
        return [line for line in pins.measured_problems(result) if line.startswith("tool ")]

    def test_the_pinned_version_passes_whatever_the_tool_layer_holds(self) -> None:
        self.install("2.0")
        self.assertEqual(self.problems(), [])

    def test_another_version_a_changed_file_and_no_install_are_departures(self) -> None:
        self.assertEqual(self.problems(), ["tool yt-dlp: pinned 2.0, installed []"])
        self.install("1.0")
        self.assertEqual(self.problems(), ["tool yt-dlp: pinned 2.0, installed ['1.0']"])
        directory = self.install("2.0")
        (directory / "yt_dlp/__init__.py").write_text("# 2.1\n", encoding="utf-8")  # the same size
        [line] = self.problems()
        self.assertRegex(line, r"pinned 2\.0, installed \['2\.0'\]; .*yt_dlp/__init__\.py")


if __name__ == "__main__":
    if sys.argv[1:] == ["--write"]:
        print(write())
    else:
        unittest.main()
