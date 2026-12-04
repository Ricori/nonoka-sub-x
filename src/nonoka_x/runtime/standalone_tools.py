"""Tools installed on their own, outside the tool layer (`layer_manifest.STANDALONE_TOOLS`).

yt-dlp has to follow YouTube's changes about monthly. Inside the tool layer (~260 MB) every bump
re-downloaded the whole layer, so it is pinned in the tool manifest like the other tools but installed
from its own archive (owner 2026-12-04). Same layout as a layer, under the big-file root:

    layers\\<tool>\\<version>\\       one unpacked version, its manifest at the root (`.nonoka-layer.json`)
    layers\\<tool>\\current.json      `{"schema": 1, "layer": <tool>, "version": ...}`: the version in use

The desktop reads the same pointer (`desktop/internal/managedtools`). An older version stays usable
until the new one is in place; installing keeps the previous version (a download may still be reading
it) and removes anything older.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
import json
import os
from pathlib import Path
from typing import Any

from nonoka_x.runtime import layer_manifest as lm
from nonoka_x.runtime.fetch import DownloadAsset, DownloadPaused, DownloadProgress, NetworkRoute, download_file
from nonoka_x.runtime.fsops import holding_lock, remove_tree, replace_path, write_atomic
from nonoka_x.runtime.layers import (
    DOWNLOADS_DIRECTORY,
    LOCK_NAME,
    POINTER_SCHEMA,
    RETIRED_SUFFIX,
    UNPACK_SUFFIX,
    LayerBusy,
    LayerMismatch,
    LayerProgress,
    PauseCheck,
    ProgressCallback,
    inspect,
)
from nonoka_x.runtime.paths import NonokaPaths

STANDALONE_TOOLS = lm.STANDALONE_TOOLS
LABELS = {"yt-dlp": "yt-dlp"}


def pinned_spec(tool_id: str, platform_id: str | None = None) -> dict[str, Any] | None:
    """The tool manifest's entry for `tool_id` on `platform_id` (the Windows manifest as a fallback)."""

    from nonoka_x.runtime import manifests

    data = manifests.tool_manifest_for(platform_id or lm.current_platform()) or manifests.tool_manifest()
    for item in data.get("resources") or ():
        if item.get("id") == tool_id:
            return dict(item)
    return None


@dataclass(frozen=True)
class ToolState:
    tool: str
    #: ready | outdated (another version is current) | missing | damaged
    state: str
    wanted: str
    current: str | None
    #: The current version's directory when it is usable, whatever its version.
    path: Path | None
    problems: tuple[str, ...] = ()

    @property
    def ready(self) -> bool:
        return self.state == "ready"

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.tool, "state": self.state, "version": self.wanted, "current": self.current,
                "path": str(self.path) if self.path is not None else None, "problems": list(self.problems)}


class StandaloneTool:
    """One tool of `STANDALONE_TOOLS`, installed from its pinned archive into `layers\\<tool>\\`."""

    def __init__(
        self,
        paths: NonokaPaths,
        spec: Mapping[str, Any],
        *,
        routes: Callable[[], list[NetworkRoute]] | None = None,
        platform: str | None = None,
    ) -> None:
        self.paths = paths
        self.tool = str(spec["id"])
        if self.tool not in STANDALONE_TOOLS:
            raise ValueError(f"not a standalone tool: {self.tool!r}")
        asset = spec.get("asset") or {}
        self.asset = DownloadAsset(url=str(asset["url"]), size=int(asset["size"]), sha256=str(asset["sha256"]).lower())
        self.version = str(spec["version"])
        self.required = tuple(lm.check_path(str(item)) for item in spec.get("required_files") or ())
        self.spec = {"id": self.tool, "version": self.version, "required_files": list(self.required),
                     "asset": {"url": self.asset.url, "size": self.asset.size, "sha256": self.asset.sha256}}
        self.platform = platform or lm.current_platform()
        self._routes = routes
        # Validates the version as a directory name up front.
        self.paths.layer_version(self.tool, self.version)

    @property
    def directory(self) -> Path:
        return self.paths.layer(self.tool)

    @property
    def download_bytes(self) -> int:
        return self.asset.size

    def pointer(self) -> str | None:
        try:
            record = json.loads(self.paths.layer_pointer(self.tool).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(record, Mapping) or record.get("layer") != self.tool:
            return None
        version = record.get("version")
        try:
            return self.paths.layer_version(self.tool, version).name if isinstance(version, str) else None
        except ValueError:
            return None

    def _write_pointer(self, version: str) -> None:
        write_atomic(
            self.paths.layer_pointer(self.tool),
            json.dumps({"schema": POINTER_SCHEMA, "layer": self.tool, "version": version}, sort_keys=True) + "\n",
        )

    # -- state ----------------------------------------------------------------------------------------------

    def _problems(self, directory: Path, *, full: bool) -> list[str]:
        if not directory.is_dir():
            return ["missing directory"]
        try:
            manifest, _ = lm.manifest_in(directory)
        except (OSError, ValueError, lm.LayerError) as error:
            return [f"manifest: {error}"]
        if manifest.layer != self.tool:
            return ["manifest names another tool"]
        problems = list(inspect(manifest, directory, full=full).broken)
        problems += [f"missing required file: {item}" for item in self.required if not (directory / item).is_file()]
        return problems

    def state(self, *, full: bool = False) -> ToolState:
        """Extra files (Python's `__pycache__`) do not count: only missing, resized or changed ones do."""

        current = self.pointer()
        base = dict(tool=self.tool, wanted=self.version, current=current)
        if current is None:
            return ToolState(state="missing", path=None, **base)
        directory = self.paths.layer_version(self.tool, current)
        problems = tuple(self._problems(directory, full=full))
        if current == self.version:
            if problems:
                return ToolState(state="damaged", path=None, problems=problems, **base)
            return ToolState(state="ready", path=directory, **base)
        return ToolState(state="outdated", path=None if problems else directory, problems=problems, **base)

    def package_dir(self) -> Path | None:
        """The usable current version, the wanted one or an older one; None when there is none."""

        return self.state().path

    # -- installing ------------------------------------------------------------------------------------------

    def install(
        self,
        *,
        progress: ProgressCallback | None = None,
        should_pause: PauseCheck | None = None,
        force: bool = False,
    ) -> ToolState:
        """Make the pinned version current; a no-op when it already is and checks out (unless `force`)."""

        report = progress if progress is not None else (lambda _value: None)
        label = LABELS.get(self.tool, self.tool)
        self.directory.mkdir(parents=True, exist_ok=True)
        with holding_lock(self.directory / LOCK_NAME, should_pause=should_pause,
                          on_pause=lambda: DownloadPaused("Install paused")):
            if not force:
                state = self.state(full=True)
                if state.ready:
                    return state
            previous = self.pointer()
            downloads = self.paths.cache / DOWNLOADS_DIRECTORY
            archive = downloads / f"{self.asset.sha256}-{self.tool}.whl"

            def on_download(value: DownloadProgress) -> None:
                report(LayerProgress(self.tool, "downloading", f"正在下载 {label}", value.downloaded,
                                     self.asset.size, value.bytes_per_second))

            download_file(self.asset, archive, on_download, should_pause, routes=self._routes)
            target = self.paths.layer_version(self.tool, self.version)
            staging = target.with_name(target.name + UNPACK_SUFFIX)
            remove_tree(staging)
            report(LayerProgress(self.tool, "unpacking", f"正在解压 {label}"))
            try:
                from nonoka_x.runtime.manifest_tools import _extract_zip

                _extract_zip(archive, staging, should_pause=should_pause)
                missing = [item for item in self.required if not (staging / item).is_file()]
                if missing:
                    raise LayerMismatch(f"{label} 解压后缺少必需文件：{'、'.join(missing)}")
                files, empty = lm.scan(staging)
                manifest = lm.LayerManifest(layer=self.tool, platform=self.platform, files=files,
                                            empty_dirs=empty, sources={"tool": dict(self.spec)})
                write_atomic(staging / lm.MANIFEST_NAME, lm.render(manifest).decode("utf-8"))
                self._retire(target)
                replace_path(staging, target)
            except BaseException:
                remove_tree(staging)
                raise
            self._write_pointer(self.version)
            archive.unlink(missing_ok=True)
            try:
                archive.with_suffix(archive.suffix + ".lock").unlink(missing_ok=True)
            except OSError:
                pass
            self._remove_old(keep={self.version, previous})
            state = self.state()
            report(LayerProgress(self.tool, "completed", f"{label} 已就绪"))
            return state

    def repair(self, *, progress: ProgressCallback | None = None, should_pause: PauseCheck | None = None) -> ToolState:
        """Hash every file; reinstall when the current version does not check out. Nothing installed: nothing done."""

        state = self.state(full=True)
        if state.state in ("missing", "ready"):
            return state
        return self.install(progress=progress, should_pause=should_pause, force=state.state == "damaged")

    # -- removing --------------------------------------------------------------------------------------------

    def _retire(self, directory: Path) -> None:
        if not os.path.lexists(directory):
            return
        retired = directory.with_name(directory.name + RETIRED_SUFFIX)
        remove_tree(retired)
        try:
            os.replace(directory, retired)
        except PermissionError as error:
            raise LayerBusy(f"{directory} 正在被使用，结束正在进行的下载后再试") from error
        remove_tree(retired)

    def _version_dirs(self) -> list[Path]:
        if not self.directory.is_dir():
            return []
        return [entry for entry in sorted(self.directory.iterdir())
                if not entry.name.startswith(".") and entry.is_dir() and not lm.is_link(entry)]

    def _remove_old(self, keep: set[str | None]) -> None:
        for entry in self._version_dirs():
            if entry.name in keep:
                continue
            try:
                self._retire(entry)
            except (LayerBusy, OSError):
                pass

    def remove_all(self) -> list[str]:
        """Delete every version and the pointer; what could not go, one line each."""

        failures: list[str] = []
        for entry in self._version_dirs():
            try:
                self._retire(entry)
            except (LayerBusy, OSError) as error:
                failures.append(f"{self.tool}/{entry.name}（{error}）")
        if not failures:
            self.paths.layer_pointer(self.tool).unlink(missing_ok=True)
        return failures


def open_standalone(
    paths: NonokaPaths,
    tool_id: str,
    *,
    spec: Mapping[str, Any] | None = None,
    routes: Callable[[], list[NetworkRoute]] | None = None,
    platform: str | None = None,
) -> StandaloneTool | None:
    """The manager for `tool_id`, or None when no tool manifest pins it."""

    resolved = dict(spec) if spec is not None else pinned_spec(tool_id, platform)
    if resolved is None:
        return None
    return StandaloneTool(paths, resolved, routes=routes, platform=platform)


__all__ = ["LABELS", "STANDALONE_TOOLS", "StandaloneTool", "ToolState", "open_standalone", "pinned_spec"]
