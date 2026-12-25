"""The desktop's runtime page over the prebuilt layers: status, install jobs, repair and removal (WP-E3).

The managed environment is three layers (plan 4.2 items 14, 19) -- the Python environment, the
models, the tools -- installed by `nonoka_x.runtime.layers.LayerManager` under the big-file root
(`runtime\\layers\\<layer>\\<version>\\`, 4.4 item 24). No venv is built, uv is not run and nothing is
fetched from Hugging Face: each layer is one archive, from the offline package or downloaded through
Nonoka's proxy setting, checked against its manifest before `current.json` moves.

The status payload keeps the shape the runtime page reads (`desktop/frontend/src/bridge/runtime.ts`):
`runtime` is the Python layer, `resources` the tools of the tool layer, `models` /
`optional_models` the model layer's models; `layers` and `unused_layers` are new, for WP-UI's
"clean up unused". An install target names what the page offers; each maps to the layers it needs
(`runtime_install.TARGET_LAYERS`), so installing any tool installs the whole tool layer. yt-dlp is the
exception: it is installed on its own (`runtime.standalone_tools`, `runtime_install.TARGET_TOOLS`).
"""

from __future__ import annotations

import json
import os
import stat
import threading
from pathlib import Path
from typing import Any

from nonoka_x.download_route import apply_proxy_environment, live_proxy, proxy_label
from nonoka_x.runtime import layer_manifest as lm
from nonoka_x.runtime.paths import NonokaPaths

OPTIONAL_TOOLS = ("yt-dlp", "aria2c", "node", "pot-provider")
#: Part of the tool layer like every other tool; never removable.
REQUIRED_TOOLS = ("tokcount",)

# 按组安装
TOOL_GROUPS = {
    "video-tools": ("yt-dlp", "aria2c", "node", "pot-provider"),
}
#: Models only some runs need: speaker diarization's default backend
#: (`model_install.DIARIZATION_MODEL_IDS`). Listed on their own and never a reason a transcription is
#: blocked; they come with the model layer like the others.
OPTIONAL_MODELS = ("nemotron3", "speaker-embedding")
OPTIONAL_MODELS_TARGET = "optional-models"
MODELS_MOSS_TARGET = "models-moss"
MOSS_MODELS = ("moss-transcribe-diarize", "speaker-embedding")
#: The on-screen text layer (FlowOCR's interpreter and models), an add-on of the editor.
SCREEN_TEXT_LAYER = lm.SCREEN_TEXT_LAYER
SCREEN_TEXT_TARGET = SCREEN_TEXT_LAYER
#: The repair models of the cloud and local MOSS engines, and the Japanese readings: optional both. An
#: engine is ready without them, and a run says what it went without.
MODELS_JOINT_LAYER = lm.MODELS_JOINT_LAYER
READINGS_LAYER = lm.READINGS_LAYER
USER_REMOVABLE_LAYERS = ("models", "models-moss", MODELS_JOINT_LAYER, SCREEN_TEXT_LAYER, READINGS_LAYER)
#: Install targets that are one layer a build may not publish yet: what to say then.
UNPUBLISHED = {
    SCREEN_TEXT_LAYER: "当前版本没有文字识别层",
    MODELS_JOINT_LAYER: "当前版本没有转写增强模型",
    READINGS_LAYER: "当前版本没有日语读音库",
}
REPAIR_TARGET = "repair"
TARGETS = {"media", "runtime", "models", MODELS_MOSS_TARGET, MODELS_JOINT_LAYER, SCREEN_TEXT_TARGET, READINGS_LAYER, "all", OPTIONAL_MODELS_TARGET, REPAIR_TARGET,
           *OPTIONAL_TOOLS, *REQUIRED_TOOLS, *TOOL_GROUPS}
PIPELINE_MODELS = ("separator", "whisper", "qwen-referee")

# The two runtime buttons differ only in how far they go, so each target says so in its own words.
START_MESSAGES = {
    "media": "正在准备下载工具层（FFmpeg 等）",
    "runtime": "正在准备安装基础环境（不含模型）",
    "models": "正在准备下载 Whisper 模型层",
    MODELS_MOSS_TARGET: "正在准备下载 MOSS 模型层",
    MODELS_JOINT_LAYER: "正在准备下载转写增强模型",
    SCREEN_TEXT_TARGET: "正在准备下载文字识别层",
    READINGS_LAYER: "正在准备下载日语读音库",
    "all": "正在准备安装基础环境并下载模型",
    OPTIONAL_MODELS_TARGET: "正在准备下载 Whisper 模型层（含说话人分离模型）",
    REPAIR_TARGET: "正在准备完整核对运行环境",
    "yt-dlp": "正在准备下载 yt-dlp",
    "tokcount": "正在准备安装工具层（含 tokcount）",
    "aria2c": "正在准备安装工具层（含 aria2c）",
    "node": "正在准备安装工具层（含 Node.js）",
    "pot-provider": "正在准备安装工具层（含 PO Token 生成器）",
    "video-tools": "正在准备安装工具层（含视频下载工具）",
}
DONE_MESSAGES = {
    "media": "工具层已就绪（FFmpeg 与 FFprobe 可用）",
    "runtime": "基础环境已就绪；模型仍需单独下载",
    "models": "Whisper 模型层已下载并核对完成",
    MODELS_MOSS_TARGET: "MOSS 模型层已下载并核对完成",
    MODELS_JOINT_LAYER: "转写增强模型已下载并核对完成",
    SCREEN_TEXT_TARGET: "文字识别层已就绪",
    READINGS_LAYER: "日语读音库已就绪",
    "all": "基础环境与模型已全部就绪",
    OPTIONAL_MODELS_TARGET: "Whisper 模型层已下载并核对完成（含说话人分离模型）",
    REPAIR_TARGET: "运行环境已完整核对，有问题的层已重新安装",
    "yt-dlp": "yt-dlp 已就绪",
    "tokcount": "工具层已安装并核对完成（含 tokcount）",
    "aria2c": "工具层已安装并核对完成（含 aria2c）",
    "node": "工具层已安装并核对完成（含 Node.js）",
    "pot-provider": "工具层已安装并核对完成（含 PO Token 生成器）",
    "video-tools": "工具层已安装并核对完成（含视频下载工具）",
}
CANCELLED_MESSAGE = "已取消；已下载的部分会保留，下次继续时不必重头再来"

#: The children of the big-file root's `cache\\` that "clear the cache" empties: archives being
#: fetched, and the engine packages' compile caches (`_cache_entry_names`; rebuilt by the next run).
RUNTIME_CACHE_ENTRIES = ("downloads", "moss-local/triton")


def _cache_entry_names() -> tuple[str, ...]:
    """`downloads`, and each installed package's `cache\\<package>\\<name>` its `PACKAGE.json` lists (`caches`)."""

    from nonoka_x import engine_host

    compile_caches = [
        f"{package.id}/{name}"
        for package in engine_host.discover().values()
        for name in package.manifest.get("caches") or ()
    ]
    return (*RUNTIME_CACHE_ENTRIES, *compile_caches)

LAYER_DETAILS = {
    "missing": "尚未安装{label}（下载约 {size}）",
    "outdated": "这个版本需要新的{label}，更新时整层重新下载（约 {size}）",
    "damaged": "{label}与清单不符，需要修复：{problem}",
}
#: A standalone tool's row (`runtime.standalone_tools`): only its own archive is downloaded.
TOOL_DETAILS = {
    "missing": "尚未安装（下载约 {size}）",
    "outdated": "有新版本 {version}，更新只下载约 {size}",
    "damaged": "文件不完整，需要修复：{problem}",
}


class RuntimeProvisionError(RuntimeError):
    pass


class RuntimeProvisionCancelled(RuntimeError):
    """Raised at our own checkpoints once the user has asked the job to stop."""


def _size_label(size: int) -> str:
    if size >= 2**30:
        return f"{size / 2**30:.1f} GiB"
    return f"{max(1, round(size / 2**20))} MiB"


def _remove_managed_tree(target: Path) -> None:
    """Delete one managed directory, clearing read-only files as they surface.

    `runtime.fsops.remove_tree` stays the only descent, because it refuses to follow a junction out
    of the store; only the exact file it names is made writable before retrying. A file that is
    genuinely in use blocks twice in a row and is reported.
    """

    from nonoka_x.runtime.fsops import is_directory_link, remove_tree

    if os.path.lexists(target) and not target.is_dir() and not is_directory_link(target):
        try:
            target.unlink()
        except PermissionError:
            os.chmod(target, os.stat(target).st_mode | stat.S_IWRITE)
            target.unlink()
        return
    unblocked: set[str] = set()
    while True:
        try:
            remove_tree(target)
            return
        except PermissionError as error:
            blocked = error.filename
            if not blocked or blocked in unblocked:
                raise
            unblocked.add(blocked)
            os.chmod(blocked, os.stat(blocked).st_mode | stat.S_IWRITE)


def _measure_cache_tree(path: Path, usage: dict[str, Any], *, top: bool = False) -> None:
    """Add path's files to usage without following a link out of the tree.

    Only the top-level entry may be a link, the same one clear_cache() empties through.
    """

    from nonoka_x.runtime.fsops import is_directory_link

    if not top and is_directory_link(path):
        return
    try:
        children = list(os.scandir(path))
    except OSError:
        return
    for child in children:
        child_path = Path(child.path)
        try:
            if child.is_dir(follow_symlinks=False) and not is_directory_link(child_path):
                _measure_cache_tree(child_path, usage)
                continue
            if not child.is_file(follow_symlinks=False):
                continue
            info = os.lstat(child.path)
        except OSError:
            continue
        usage["bytes"] += info.st_size
        usage["files"] += 1
        if info.st_nlink <= 1:
            usage["reclaimable"] += info.st_size


class RuntimeProvisioner:
    """The runtime page's view of one installation's layers, and its one install job at a time.

    `install_dir` is the big-file root (`runtime`, 4.4 item 24) when the desktop passes it; otherwise
    `storage.json`'s record, else `<data_dir>\\runtime` (`NonokaPaths.for_roots`). `vendor` is kept for
    the callers that pass it; nothing here reads FineSub's tree any more.
    """

    def __init__(
        self,
        data_dir: str | Path,
        vendor: str | Path,
        install_dir: str | Path | None = None,
        *,
        index_path: str | Path | None = None,
        layer_options: dict[str, Any] | None = None,
        tool_specs: dict[str, dict[str, Any]] | None = None,
    ) -> None:
        self.data_dir = Path(data_dir).expanduser().resolve()
        self.vendor = Path(vendor).expanduser().resolve()
        self.paths = NonokaPaths.for_roots(self.data_dir, install_dir)
        self.install_root = self.paths.runtime
        self.platform = self._platform_id()
        self._runtime_supported = self.platform == lm.PLATFORM
        from nonoka_x.runtime import manifests

        self._tool_manifest = manifests.tool_manifest_for(self.platform)
        self._media_supported = self._runtime_supported or self._tool_manifest is not None
        self._bootstrap_error = ""
        self.layers = None
        if self._runtime_supported:
            try:
                from nonoka_x.runtime.layers import LayerManager, load_index

                index = load_index(Path(index_path) if index_path is not None else None)
                self.layers = LayerManager(self.paths, index, **(layer_options or {}))
            except Exception as exc:  # noqa: BLE001 - shown on the page instead of failing the sidecar
                self._bootstrap_error = f"{type(exc).__name__}: {exc}"
        elif self._media_supported and self._tool_manifest is not None:
            try:
                from nonoka_x.runtime.manifest_tools import ManifestToolsManager

                self.layers = ManifestToolsManager(self.paths, self._tool_manifest, **(layer_options or {}))
            except Exception as exc:  # noqa: BLE001 - shown on the page instead of failing the sidecar
                self._bootstrap_error = f"{type(exc).__name__}: {exc}"
        # Standalone tools (yt-dlp): pinned in the tool manifest, installed outside the tool layer.
        self.standalone: dict[str, Any] = {}
        if self._media_supported:
            from nonoka_x.runtime.standalone_tools import STANDALONE_TOOLS, open_standalone

            routes = (layer_options or {}).get("routes")
            for tool_id in STANDALONE_TOOLS:
                try:
                    tool = open_standalone(self.paths, tool_id, spec=(tool_specs or {}).get(tool_id),
                                           routes=routes, platform=self.platform)
                except Exception:  # noqa: BLE001 - an unreadable pin only hides that tool's row
                    tool = None
                if tool is not None:
                    self.standalone[tool_id] = tool
        self._lock = threading.RLock()
        # Set while clear_cache() is deleting, so an install cannot start and download into the
        # directories that are being emptied under it.
        self._clearing_cache = False
        # Set while "clean up unused" is deleting layers, for the same reason.
        self._cleaning = False
        self._cancel = threading.Event()
        self._job: dict[str, Any] = {
            "state": "idle",
            "target": "",
            "resource": "",
            "stage": "",
            "message": "",
            "progress": None,
            "error": None,
            "proxy": "",
        }

    @staticmethod
    def _platform_id() -> str:
        return lm.current_platform()

    # -- status ------------------------------------------------------------------------------------------------

    def _job_copy(self) -> dict[str, Any]:
        with self._lock:
            return json.loads(json.dumps(self._job))

    def status(self) -> dict[str, Any]:
        job = self._job_copy()
        base = {
            "schema": 1,
            "platform": self.platform,
            "supported": self._runtime_supported and self.layers is not None,
            "runtime_supported": self._runtime_supported and self.layers is not None,
            "media_supported": self._media_supported and self.layers is not None,
            "bootstrap_error": self._bootstrap_error,
            "root": str(self.paths.runtime),
        }
        if self.layers is None:
            detail = (f"运行环境层不可用：{self._bootstrap_error}" if self._bootstrap_error
                      else "本机 GPU 转写目前只支持有 NVIDIA 显卡的 Windows x64")
            return {
                **base,
                "media_ready": False,
                "runtime": {"id": "python", "version": "3.12", "state": "missing", "detail": detail},
                "resources": [],
                "models": [{"id": model_id, "state": "missing"} for model_id in PIPELINE_MODELS],
                "optional_models": [{"id": model_id, "state": "missing"} for model_id in OPTIONAL_MODELS],
                "moss_models": [{"id": model_id, "state": "missing"} for model_id in MOSS_MODELS],
                "screen_text": self._screen_text_item(None),
                "layers": [],
                "unused_layers": [],
                "unused_bytes": 0,
                "job": job,
            }
        overview = self.layers.overview()
        by_layer = {item["id"]: item for item in overview["layers"]}
        if self._runtime_supported:
            runtime_item = {"id": "python", "version": "3.12", **self._item_state("python", by_layer)}
            models_state = self._item_state("models", by_layer)
            moss_state = self._item_state("models-moss", by_layer)
            models = [{"id": model_id, **models_state} for model_id in PIPELINE_MODELS]
            optional_models = [{"id": model_id, **models_state} for model_id in OPTIONAL_MODELS]
            moss_models = [{"id": model_id, **moss_state} for model_id in MOSS_MODELS]
        else:
            runtime_item = {
                "id": "python",
                "version": "3.12",
                "state": "missing",
                "detail": "本机 GPU 转写目前只支持有 NVIDIA 显卡的 Windows x64",
            }
            models = [{"id": model_id, "state": "missing"} for model_id in PIPELINE_MODELS]
            optional_models = [{"id": model_id, "state": "missing"} for model_id in OPTIONAL_MODELS]
            moss_models = [{"id": model_id, "state": "missing"} for model_id in MOSS_MODELS]
        return {
            **base,
            "media_ready": self.tool_path("ffmpeg") is not None and self.tool_path("ffprobe") is not None,
            "runtime": runtime_item,
            "resources": self._tool_items(by_layer),
            "models": models,
            "optional_models": optional_models,
            "moss_models": moss_models,
            "screen_text": self._screen_text_item(by_layer if self._runtime_supported else None),
            "layers": overview["layers"],
            "unused_layers": overview["unused"],
            "unused_bytes": overview["unused_bytes"],
            "job": job,
        }

    def _screen_text_item(self, by_layer: dict[str, dict[str, Any]] | None) -> dict[str, Any]:
        """The on-screen text layer's row: `available` says whether this build publishes it at all."""

        available = by_layer is not None and self.layers is not None and SCREEN_TEXT_LAYER in self.layers.index.layers
        if not available:
            return {"id": SCREEN_TEXT_LAYER, "available": False, "state": "missing",
                    "detail": UNPUBLISHED[SCREEN_TEXT_LAYER] if self._runtime_supported else "只支持 Windows"}
        return {"id": SCREEN_TEXT_LAYER, "available": True, **self._item_state(SCREEN_TEXT_LAYER, by_layer)}

    def _item_state(self, layer: str, by_layer: dict[str, dict[str, Any]]) -> dict[str, Any]:
        """A layer's state in the runtime page's words: ready / missing / outdated / failed (damaged)."""

        item = by_layer.get(layer) or {"state": "missing", "problems": [], "archive_bytes": 0, "label": layer}
        state = item["state"]
        if state == "ready":
            return {"state": "ready"}
        detail = LAYER_DETAILS[state].format(
            label=item.get("label", layer), size=_size_label(int(item.get("archive_bytes") or 0)),
            problem=(item.get("problems") or ["?"])[0],
        )
        return {"state": "failed" if state == "damaged" else state, "detail": detail}

    def _tool_items(self, by_layer: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
        from nonoka_x.runtime import manifests

        tools_state = self._item_state("tools", by_layer)
        manifest = self._tool_manifest if self._tool_manifest is not None else manifests.tool_manifest()
        items = []
        for resource in manifest.get("resources") or ():
            tool_id = resource["id"]
            if tool_id in self.standalone:
                items.append(self._standalone_item(tool_id))
                continue
            if tool_id in lm.TOOLS_LEFT_OUT:
                continue
            items.append({"id": tool_id, "version": resource.get("version"), "source": "managed", **tools_state})
        return items

    def _standalone_item(self, tool_id: str) -> dict[str, Any]:
        """A standalone tool's row."""

        tool = self.standalone[tool_id]
        state = tool.state()
        item: dict[str, Any] = {"id": tool_id, "version": tool.version, "current": state.current,
                                "source": "managed", "download_bytes": tool.download_bytes}
        kind = state.state
        if kind == "ready":
            return item | {"state": "ready"}
        detail = TOOL_DETAILS[kind].format(version=tool.version, size=_size_label(tool.download_bytes),
                                           problem=(state.problems or ("?",))[0])
        return item | {"state": "failed" if kind == "damaged" else kind, "detail": detail}

    def standalone_dir(self, tool_id: str) -> Path | None:
        """Where a standalone tool's files are, or None until it is installed."""

        tool = self.standalone.get(tool_id)
        return tool.package_dir() if tool is not None else None

    # -- the install job -----------------------------------------------------------------------------------------

    def start(self, target: str) -> dict[str, Any]:
        from nonoka_x.runtime_install import layers_for

        if target not in TARGETS:
            raise RuntimeProvisionError(
                f"target must be one of: media, runtime, models, {MODELS_MOSS_TARGET}, {MODELS_JOINT_LAYER}, {SCREEN_TEXT_TARGET}, {READINGS_LAYER}, all, {OPTIONAL_MODELS_TARGET}, {REPAIR_TARGET}, "
                + ", ".join((*OPTIONAL_TOOLS, *REQUIRED_TOOLS, *TOOL_GROUPS))
            )
        target_layers = layers_for(target)
        if target == REPAIR_TARGET:
            if not (self._media_supported or self._runtime_supported):
                raise RuntimeProvisionError("FineSub managed GPU runtime currently supports Windows x64 only")
        elif set(target_layers) <= {"tools"}:
            if not self._media_supported:
                raise RuntimeProvisionError(f"managed FFmpeg is unavailable on {self.platform}")
        elif not self._runtime_supported:
            raise RuntimeProvisionError("FineSub managed GPU runtime currently supports Windows x64 only")
        if target_layers and self.layers is None:
            raise RuntimeProvisionError(f"运行环境层不可用：{self._bootstrap_error}")
        if not target_layers and not self.standalone:
            raise RuntimeProvisionError(f"{target} 在 {self.platform} 上不可用")
        if target in UNPUBLISHED and target not in self.layers.index.layers:
            raise RuntimeProvisionError(UNPUBLISHED[target])
        with self._lock:
            if self._job["state"] == "running":
                raise RuntimeProvisionError("FineSub runtime installation is already running")
            if self._clearing_cache:
                raise RuntimeProvisionError("正在清理下载缓存，请稍后再安装")
            if self._cleaning:
                raise RuntimeProvisionError("正在清理未使用的运行环境层，请稍后再安装")
            self._cancel.clear()
            self._job = {
                "state": "running",
                "target": target,
                "resource": "",
                "stage": "preparing",
                "message": START_MESSAGES[target],
                "progress": None,
                "error": None,
                # Which local proxy, if any, this job's downloads go through.
                "proxy": proxy_label(live_proxy()),
            }
        thread = threading.Thread(target=self._run, args=(target,), name="nonoka-runtime-provision", daemon=True)
        thread.start()
        return self.status()

    def start_offline(self, layer: str, archive_path: str | Path) -> dict[str, Any]:
        """Install one prebuilt layer from a user-selected local `.tar.zst` archive (zero network)."""

        from nonoka_x.runtime.layers import LABELS

        if layer not in lm.LAYERS:
            raise RuntimeProvisionError(f"未知的运行环境层：{layer!r}")
        if not self._runtime_supported:
            raise RuntimeProvisionError(f"当前平台（{self.platform}）暂不支持从离线 .tar.zst 包导入运行环境层")
        if self.layers is None:
            raise RuntimeProvisionError(f"运行环境层不可用：{self._bootstrap_error}")
        if layer not in self.layers.index.layers:
            raise RuntimeProvisionError(f"当前版本未登记运行环境层：{layer}")
        raw_path = str(archive_path or "").strip()
        if not raw_path:
            raise RuntimeProvisionError("请选择离线包文件（.tar.zst）")
        source = Path(raw_path)
        label = LABELS.get(layer, layer)
        with self._lock:
            if self._job["state"] == "running":
                raise RuntimeProvisionError("已有安装任务正在进行，请先取消后再使用离线包安装")
            if self._clearing_cache:
                raise RuntimeProvisionError("正在清理下载缓存，请稍后再安装")
            if self._cleaning:
                raise RuntimeProvisionError("正在清理未使用的运行环境层，请稍后再安装")
            self._cancel.clear()
            self._job = {
                "state": "running",
                "target": f"offline:{layer}",
                "resource": layer,
                "stage": "offline",
                "message": f"正在准备从离线包安装{label}",
                "progress": None,
                "error": None,
                "proxy": "",
            }
        thread = threading.Thread(
            target=self._run_offline, args=(layer, source), name="nonoka-runtime-provision-offline", daemon=True,
        )
        thread.start()
        return self.status()

    def ensure_required_tools(self) -> None:
        """The sidecar's startup call: bring an installed yt-dlp up to the pinned version.

        Only when an older version is installed: a few MB, through the ordinary install job.
        Nothing installed means nothing started.
        """

        for tool_id in self.standalone:
            # Each standalone tool is also its own install target; one job at a time, so the first only.
            if self._standalone_item(tool_id)["state"] == "outdated":
                try:
                    self.start(tool_id)
                except RuntimeProvisionError:
                    pass
                return

    def cancel(self) -> dict[str, Any]:
        """Ask the running job to stop at its next checkpoint.

        A download keeps its `.part` and resumes from it; an unpack is redone; the pointer only moves
        once a layer checks out, so a cancelled install leaves no half-installed layer behind.
        """

        with self._lock:
            if self._job["state"] != "running":
                raise RuntimeProvisionError("当前没有正在进行的安装任务")
            self._cancel.set()
            self._job.update(message="正在取消，等待当前步骤停止…")
        return self.status()

    def _cancelled(self) -> bool:
        return self._cancel.is_set()

    def _stop_if_cancelled(self) -> None:
        if self._cancel.is_set():
            raise RuntimeProvisionCancelled(CANCELLED_MESSAGE)

    def _update(self, **values: Any) -> None:
        with self._lock:
            self._job.update(values)

    def _layer_progress(self, value: Any) -> None:
        progress = None
        if value.total:
            progress = {"completed": min(int(value.completed), int(value.total)), "total": int(value.total),
                        "unit": "bytes", "bytes_per_second": float(value.bytes_per_second)}
        self._update(resource=value.layer, stage=value.stage, message=value.message, progress=progress)

    def _with_needs(self, target: str, layers: tuple[str, ...]) -> set[str]:
        """`layers` and the ones they share files with; a repair only looks at what is installed."""

        if self.layers is None or target == REPAIR_TARGET:
            return set(layers)
        entries = self.layers.index.layers
        return {*layers, *(name for layer in layers if layer in entries for name in entries[layer].needs)}

    def _run(self, target: str) -> None:
        from nonoka_x.runtime.layers import LayerBusy, PathTooDeep
        from nonoka_x.runtime_install import layers_for, ordered, tools_for, vc_runtime_problem

        try:
            self._stop_if_cancelled()
            needed = ordered(self._with_needs(target, layers_for(target)))
            if not needed:
                pass
            elif target == REPAIR_TARGET:
                assert self.layers is not None
                for layer in needed:
                    self._stop_if_cancelled()
                    if layer not in self.layers.index.layers:
                        continue
                    if self.layers.state(layer, fresh=True).state == "missing":
                        continue
                    self._update(resource=layer, stage="checking", message=f"正在完整核对{layer}层", progress=None)
                    self.layers.repair(layer, progress=self._layer_progress, should_pause=self._cancelled)
            else:
                assert self.layers is not None
                pending = [layer for layer in needed if not self.layers.state(layer, fresh=True).ready]
                problem = vc_runtime_problem(pending)
                if problem:
                    raise RuntimeProvisionError(problem)
                for layer in pending:
                    self._stop_if_cancelled()
                    state = self.layers.install(layer, progress=self._layer_progress, should_pause=self._cancelled)
                    if not state.ready:
                        raise RuntimeProvisionError(f"{layer} 层安装完成后仍不可用：{'；'.join(state.problems[:3])}")
            for tool_id in tools_for(target):
                tool = self.standalone.get(tool_id)
                if tool is None:
                    continue
                self._stop_if_cancelled()
                if target == REPAIR_TARGET:
                    tool.repair(progress=self._layer_progress, should_pause=self._cancelled)
                    continue
                state = tool.install(progress=self._layer_progress, should_pause=self._cancelled)
                if not state.ready:
                    raise RuntimeProvisionError(f"{tool_id} 安装完成后仍不可用：{'；'.join(state.problems[:3])}")
            self._update(state="completed", stage="completed", message=DONE_MESSAGES[target], progress=None)
        except Exception as exc:
            # Whatever surfaces once the user has asked to stop is that request arriving -- our own
            # checkpoints or the download's `DownloadPaused` -- so it is a cancellation, not a failure.
            if self._cancel.is_set():
                self._update(state="cancelled", stage="cancelled", message=CANCELLED_MESSAGE, resource="",
                             progress=None, error=None)
                return
            code = ("install_path_too_deep" if isinstance(exc, PathTooDeep)
                    else "runtime_in_use" if isinstance(exc, LayerBusy) else "runtime_install_failed")
            self._update(state="failed", stage="failed", message=str(exc), error={"code": code, "message": str(exc)},
                         progress=None)

    def _run_offline(self, layer: str, archive_path: Path) -> None:
        from nonoka_x.runtime.layers import LABELS, LayerBusy, PathTooDeep
        from nonoka_x.runtime_install import vc_runtime_problem

        label = LABELS.get(layer, layer)
        try:
            assert self.layers is not None
            self._stop_if_cancelled()
            problem = vc_runtime_problem((layer,))
            if problem:
                raise RuntimeProvisionError(problem)
            state = self.layers.install(
                layer,
                archive_path=archive_path,
                progress=self._layer_progress,
                should_pause=self._cancelled,
            )
            if not state.ready:
                raise RuntimeProvisionError(f"{label}安装完成后仍不可用：{'；'.join(state.problems[:3])}")
            self._update(state="completed", stage="completed", message=f"{label}已从离线包安装并核对完成", progress=None)
        except Exception as exc:
            if self._cancel.is_set():
                self._update(state="cancelled", stage="cancelled", message="已取消离线包安装", resource="",
                             progress=None, error=None)
                return
            code = ("install_path_too_deep" if isinstance(exc, PathTooDeep)
                    else "runtime_in_use" if isinstance(exc, LayerBusy) else "runtime_install_failed")
            self._update(state="failed", stage="failed", message=str(exc), error={"code": code, "message": str(exc)},
                         progress=None)

    # -- what workers use ----------------------------------------------------------------------------------------

    def worker_python(self) -> Path | None:
        return self.layers.python_executable() if self.layers is not None else None

    def screen_text_root(self) -> Path | None:
        """The on-screen text layer's current directory (its own Python and models), or None when not ready."""

        return self.layers.root(SCREEN_TEXT_LAYER) if self.layers is not None else None

    def screen_text_python(self) -> Path | None:
        return self.layers.python_executable(SCREEN_TEXT_LAYER) if self.layers is not None else None

    def readings_site(self) -> Path | None:
        """The Japanese readings layer's packages, for the correction process's path; None when not installed."""

        root = self.layers.root(READINGS_LAYER) if self.layers is not None else None
        return root / lm.READINGS_SITE_DIR if root is not None else None

    def tool_path(self, name: str) -> Path | None:
        if self.layers is None or name not in {"ffmpeg", "ffprobe", "tokcount"}:
            return None
        return self.layers.tool_file(name)

    def model_root(self) -> Path | None:
        """The model layer's current directory, or None when not ready."""

        return self.layers.root("models") if self.layers is not None else None

    def engine_model_dir(self) -> Path:
        """The model directory an engine is pointed at (its launch context's `runtime.models`).

        The wanted model layer version even before it is installed (the
        readiness checks keep a run from starting without it), and somewhere
        under `layers\\models\\` when this build has no layers.json.
        """

        if self.layers is not None and "models" in self.layers.index.layers:
            return self.model_root() or self.layers.wanted_dir("models")
        return self.paths.layer("models") / "unavailable"

    def worker_environment(self) -> dict[str, str]:
        """The parent's environment plus the tool layer and the proxy.

        What an engine reads of its own (the model layer, its keys and files)
        is added by its package's bridge from the launch context (`nonoka_x.engine_contexts`).
        """

        environment = os.environ.copy()
        path_dirs: list[str] = []
        for name in ("ffmpeg", "ffprobe", "tokcount"):
            executable = self.tool_path(name)
            if executable is not None and str(executable.parent) not in path_dirs:
                path_dirs.append(str(executable.parent))
        if path_dirs:
            environment["PATH"] = os.pathsep.join([*path_dirs, environment.get("PATH", "")])
        yt_dlp = self.standalone_dir("yt-dlp")
        if yt_dlp is not None:
            environment["PYTHONPATH"] = os.pathsep.join(
                part for part in (str(yt_dlp), environment.get("PYTHONPATH", "")) if part
            )
        apply_proxy_environment(environment)
        return environment

    # -- removal, cleaning, caches -------------------------------------------------------------------------------

    def _refuse_while_busy(self, words: str) -> None:
        with self._lock:
            if self._job["state"] == "running":
                raise RuntimeProvisionError(f"安装任务运行中，无法{words}；请先取消安装")
        if self.layers is not None and self.layers._in_use():
            raise RuntimeProvisionError(f"有未结束的任务，无法{words}；请等任务结束")

    def remove_all(self) -> dict[str, Any]:
        """Remove every layer and the download cache, never tasks or user data."""

        if self.layers is None:
            raise RuntimeProvisionError(f"运行环境层不可用：{self._bootstrap_error}")
        self._refuse_while_busy("删除环境")
        failures = self.layers.remove_all()
        for tool in self.standalone.values():
            failures += tool.remove_all()
        for entry in self._cache_entries():
            if os.path.lexists(entry):
                for child in list(entry.iterdir()):
                    try:
                        _remove_managed_tree(child)
                    except OSError as error:
                        failures.append(f"{entry.name}/{child.name}（{error.strerror or error}）")
        if failures:
            detail = "以下目录未能完全删除，可能有文件正在被占用：" + "、".join(failures)
            self._update(state="failed", target="remove-all", resource="", stage="failed", message=detail,
                         progress=None, error={"code": "remove_failed", "message": detail})
            raise RuntimeProvisionError(detail)
        self._update(state="completed", target="remove-all", resource="", stage="completed",
                     message="基础环境、模型与下载缓存已全部删除；任务、字幕和设置已保留",
                     progress=None, error=None)
        return self.status()

    def remove_layer(self, layer: str) -> dict[str, Any]:
        """Remove one user-removable layer (`USER_REMOVABLE_LAYERS`); default layers stay."""

        from nonoka_x.runtime.layers import LABELS

        if self.layers is None:
            raise RuntimeProvisionError(f"运行环境层不可用：{self._bootstrap_error}")
        if layer not in USER_REMOVABLE_LAYERS:
            raise RuntimeProvisionError("仅允许删除模型层；工具层与 Python 环境层为默认基础环境")
        label = LABELS.get(layer, layer)
        target_name = f"remove-{layer}"
        self._refuse_while_busy(f"删除{label}")
        result = self.layers.remove_layer(layer)
        if result["kept"]:
            reasons = "、".join(f"{item['name']}（{item['reason']}）" for item in result["kept"])
            detail = f"{label}未能完全删除，可能有文件正在被占用：{reasons}"
            self._update(state="failed", target=target_name, resource="", stage="failed", message=detail,
                         progress=None, error={"code": "remove_failed", "message": detail})
            raise RuntimeProvisionError(detail)
        self._update(state="completed", target=target_name, resource="", stage="completed",
                     message=f"{label}已删除；基础环境和你的数据都还在",
                     progress=None, error=None)
        return self.status()

    def unused_layers(self) -> dict[str, Any]:
        """For WP-UI's "clean up unused": the versions and leftovers no one uses, with their sizes."""

        if self.layers is None:
            return {"schema": 1, "unused": [], "bytes": 0}
        unused = [item.to_dict() for item in self.layers.unused()]
        return {"schema": 1, "unused": unused, "bytes": sum(item["bytes"] for item in unused)}

    def remove_unused_layers(self) -> dict[str, Any]:
        if self.layers is None:
            raise RuntimeProvisionError(f"运行环境层不可用：{self._bootstrap_error}")
        with self._lock:
            if self._job["state"] == "running":
                raise RuntimeProvisionError("安装任务运行中，无法清理；请等待安装完成或先取消安装")
        return {"schema": 1, **self.layers.remove_unused()}

    def cleanup_plan(self, needed: set[str] | None, busy: set[str]) -> dict[str, Any]:
        """What "clean up unused" would delete for the current engine (`runtime_cleanup.plan`)."""

        from nonoka_x import runtime_cleanup

        if self.layers is None:
            return {"schema": 1, "items": [], "bytes": 0, "blocked_bytes": 0}
        return {"schema": 1, **runtime_cleanup.plan(
            self.layers, needed=needed, busy=busy, tasks_running=self.layers._in_use(),
        )}

    def cleanup(self, needed: set[str] | None, busy: set[str], layers: tuple[str, ...] = ()) -> dict[str, Any]:
        """Delete the old versions `cleanup_plan` offers unblocked, and the whole `layers` the user ticked.

        Refused while an install runs, and when a ticked layer is not offered as a whole now.
        """

        from nonoka_x import runtime_cleanup

        if self.layers is None:
            raise RuntimeProvisionError(f"运行环境层不可用：{self._bootstrap_error}")
        with self._lock:
            if self._job["state"] == "running":
                raise RuntimeProvisionError("安装任务运行中，无法清理；请等待安装完成或先取消安装")
            if self._clearing_cache or self._cleaning:
                raise RuntimeProvisionError("正在清理，请稍后再试")
            # Held for the whole removal, so an install cannot start into a layer being deleted.
            self._cleaning = True
        try:
            result = runtime_cleanup.execute(
                self.layers, needed=needed, busy=busy, tasks_running=self.layers._in_use(), layers=layers,
            )
        except runtime_cleanup.UnknownLayers as error:
            raise RuntimeProvisionError(str(error)) from error
        finally:
            with self._lock:
                self._cleaning = False
        return {"schema": 1, **result}

    def cache_usage(self) -> dict[str, Any]:
        """Measure the downloads clear_cache() would empty (`reclaimable` leaves out hard-linked files)."""

        usage = {"schema": 1, "bytes": 0, "reclaimable": 0, "files": 0}
        for entry in self._cache_entries():
            _measure_cache_tree(entry, usage, top=True)
        return usage

    def clear_cache(self) -> dict[str, Any]:
        """Empty the download cache (partly downloaded archives) and report what was freed."""

        with self._lock:
            if self._job["state"] == "running":
                raise RuntimeProvisionError("安装任务运行中，无法清理缓存；请等待安装完成或先取消安装")
            if self._clearing_cache:
                raise RuntimeProvisionError("正在清理下载缓存")
            self._clearing_cache = True
        try:
            before = self.cache_usage()
            failures: list[str] = []
            for entry in self._cache_entries():
                if not os.path.lexists(entry):
                    continue
                # Empty the entry rather than remove it: it may be a link the user made to keep the
                # cache on another drive.
                for child in entry.iterdir():
                    try:
                        _remove_managed_tree(child)
                    except OSError as error:
                        failures.append(f"{entry.name}/{child.name}（{error.strerror or error}）")
            after = self.cache_usage()
        finally:
            with self._lock:
                self._clearing_cache = False
        return {
            **after,
            "freed": max(0, before["reclaimable"] - after["reclaimable"]),
            "removed": max(0, before["bytes"] - after["bytes"]),
            "failures": failures,
        }

    def _cache_entries(self) -> list[Path]:
        cache = self.paths.cache
        allowed_roots = (self.paths.runtime.resolve(), self.paths.data.resolve())
        entries: list[Path] = []
        for name in _cache_entry_names():
            entry = cache / name
            # Clearing empties the entry's children, so an entry that resolves to the big-file root or
            # above it would take the layers with it.
            resolved = entry.resolve()
            if any(resolved == root or resolved in root.parents for root in allowed_roots):
                raise RuntimeProvisionError(f"拒绝清理托管目录本身：{resolved}")
            entries.append(entry)
        return entries


__all__ = [
    "CANCELLED_MESSAGE",
    "DONE_MESSAGES",
    "OPTIONAL_MODELS",
    "OPTIONAL_MODELS_TARGET",
    "OPTIONAL_TOOLS",
    "PIPELINE_MODELS",
    "REPAIR_TARGET",
    "REQUIRED_TOOLS",
    "START_MESSAGES",
    "TARGETS",
    "TOOL_GROUPS",
    "RuntimeProvisionCancelled",
    "RuntimeProvisionError",
    "RuntimeProvisioner",
]
