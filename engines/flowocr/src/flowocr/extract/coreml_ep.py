"""CoreML EP 的 session 工厂（Apple silicon；mac-accel 计划 M2）：`ort_server --gpu-ep coreml` 时按文件路径载入。

推理服务（`ort_server.py`）可能跑在**别的解释器**里、不 import flowocr，所以这个文件只用标准库（试跑命中的缓存时用那个环境里的 numpy）；onnxruntime 由调用方传进来
（守卫传假的），目录也由调用方给（`paths.coreml_root()`，经 `--coreml-cache`）。

**每个输入形状一个定死维度的 session**：`ModelFormat=MLProgram`、`MLComputeUnits=CPUAndGPU`（显式写，不用 `ALL`：
只给神经引擎的臂慢 6–8 倍，`ALL` 在定死形状下会不会被分给神经引擎没量）、命名的动态维用 `add_free_dimension_override_by_name` 定死、
`RequireStaticInputShapes=1`。动态形状的 CoreML session 只比 CPU EP 快 21–30%：动态输入没走 GPU 的快路径（GPU 利用率 35–59%、
定死后 82–95%），图也切得更碎（rec 13 个分区）；定死后 det、rec 单次 18.5 / 16.2 ms，CPU EP 125 / 130 ms（M2 微基准）。

**定死的代价**：rec 每个形状冷编译约 3.7 s（全是 CPU）、缓存命中后建 session 仍约 0.94 s，编译缓存每个形状约 196 MB 盘。
所以定死的 session 数有上限（`static_max`，`run_ocr2 --ort-coreml-static-max`）：一个服务进程里所有模型合起来最多定死这么多个形状，
超出的形状走每个模型一个的**动态形状** CoreML session（比定死慢约 5 倍、仍快过 CPU EP），不再新建定死的。

**编译缓存**：`ModelCacheDirectory` 只按模型路径作键（M2 微基准实测两种撞法：同路径不同定死形状读到别的形状的编译结果、推理报形状不符；
同路径只换权重**静默给出旧权重的输出**），所以每个 session 一个子目录，名字带模型内容 sha256、定死的形状、EP 选项、ORT 版本、macOS 版本的哈希
（后两项是推断：CoreML 的编译器随系统升级）。子目录外面再按版本分一层（`ort<版本>-macos<版本>/`），工厂建起来时把自己那层的修改时间刷新，
删掉 `STALE_DAYS` 天没用过的别的版本那层和分层之前的平铺子目录（`prune_stale`）：不然每次 ORT 或 macOS（连补丁号）升级都留下一整套
用不上的旧缓存（16:9 素材约 3 GB）。按天数而不是见了就删：换 ORT 版本做 A/B（`FLOWOCR_ORT_PYTHON`）、锁着不同 ORT 的 worktree 共用这个根时，
两个版本交替起服务，见了就删会互删对方整套缓存、每趟冷编（还可能删掉对方正在锁里编的目录）。
macOS 自己那层缓存里的旧条目删不到（按文件身份作键，归系统管）。

**缓存瘦身**（`slim`）：ORT 编完的子目录里有两份东西——编译前的源模型（各分区的 `model/Data/`，rec 约 77 MB）和编译结果
（`compiled_model.mlmodelc`，rec 约 119 MB）。命中缓存只读编译结果，所以编完、session 建好之后删掉 `model/Data/`：
rec 一个形状 196 → 约 119 MB，命中后建 session 仍约 0.9 s、输出逐位相同（守卫核）。
不压缩：macOS 自己还有一层缓存（`~/Library/Caches/<进程名>/com.apple.e5rt.e5bundlecache`，rec 每个形状约 72 MB），按文件身份作键——
删 `Data/`、改修改时间都还命中，拷一份换回（`ditto --hfsCompression` 透明压缩就是这么做的）就不命中，下一次载入每个形状要多约 2 s 重建它，
旧条目留在系统缓存里（2026-12-15 实测；压缩只再省约 33 MB/形状）。
**读不了的缓存**（ORT / macOS 升级后读坏、半截的目录）：命中时建 session 报错、或建好之后拿全零输入试跑报错，
就删掉这个子目录重编一次，原因记进计数的 `cache.why`；重编还不行才照常往外抛。
**多进程**：每个子目录一把操作系统文件锁（`<子目录>.lock`，同 TensorRT 引擎缓存的规矩，进程死了系统放锁），
建 session（编译 / 读缓存）、试跑、瘦身都在锁里做，别的进程读不到编了一半的目录。

**防静默降级**：`get_providers()` 给的是注册顺序，CoreML 一个节点都没分到时首位照样是它。建 session 时把这个 session 的日志开到 INFO 级、
从 stderr 里取 CoreML EP 的分区那一行（全进 CoreML 时是 INFO 级、没全进时是 WARNING 级），数分到 CoreML 的节点和分区：
定死的要节点 ≥ 99% 且分区 ≤ 2（`STATIC_GATE`，微基准里定死 det 276/276、1 个分区，rec 309/310、2 个分区），
不过就这个形状退回 CPU EP、原因记下来；动态的门槛另定（`DYN_GATE`），不过就超出上限的形状都走 CPU EP。
只放开这个 session 的级别（session 级），不动进程的默认日志级别；取日志时把 fd 2 临时接到一个文件上，同一时刻只建一个 CoreML session（`_CAPTURE`）。
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path

EP = "CoreMLExecutionProvider"
OPTIONS = {"ModelFormat": "MLProgram", "MLComputeUnits": "CPUAndGPU"}
"""所有 CoreML session 共用的 EP 选项（缓存目录、定死与否另加）。进缓存键：改了这里旧的编译结果自然不再命中。"""
STATIC_GATE = (0.99, 2)
"""定死形状的 session 算"走 CoreML"的门槛：(分到 CoreML 的节点占比下限, 分区数上限)。"""
DYN_GATE = (0.90, 16)
"""动态形状的 session 的门槛。微基准里 det 270/276（97.8%）、5 个分区，rec 291/310（93.9%）、13 个分区——定死形状那道门它过不了，
而动态 session 就是按"切得碎、仍快过 CPU"引进来的，所以另给一道只拦大幅退化的门（2026-12-15 暂定，没有更多读数撑着）。"""
PART = re.compile(r"number of partitions supported by CoreML: (\d+) number of nodes in the graph: (\d+) "
                  r"number of nodes supported by CoreML: (\d+)")
_CAPTURE = threading.Lock()
"""取分区日志时 fd 2 临时接到文件上：同一时刻只能有一个 CoreML session 在建。"""


def apple_silicon() -> bool:
    """macOS 且 arm64（同 `flowocr.hwdecode.apple_silicon`；这个文件不 import flowocr，只好写两份，守卫核两边一致）。"""
    return platform.system() == "Darwin" and platform.machine() == "arm64"


def macos_version() -> str:
    return platform.mac_ver()[0] or "unknown"      # 不在 Mac 上（守卫）时的占位；要能当目录名，Windows 不收 "?"


def file_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 22), b""):
            h.update(chunk)
    return h.hexdigest()


def cache_key(model_sha: str, shape: tuple | None, options: dict, ort_version: str, macos: str) -> str:
    """编译缓存子目录的键：模型内容、定死的形状（None = 动态）、EP 选项、ORT 版本、macOS 版本，取哈希前 24 位。"""
    blob = json.dumps({"model": model_sha, "shape": list(shape) if shape else "dyn",
                       "ep": sorted((str(k), str(v)) for k, v in options.items()), "ort": ort_version, "macos": macos},
                      sort_keys=True)
    return hashlib.sha256(blob.encode()).hexdigest()[:24]


def version_dir(root: Path, ort_version: str, macos: str) -> Path:
    """`<根>/ort<ORT 版本>-macos<macOS 版本>`：一套 ORT 与 macOS 版本的编译缓存都在这一层下面。"""
    return Path(root) / f"ort{ort_version}-macos{macos}"


def cache_dir(root: Path, name: str, model_sha: str, shape: tuple | None, options: dict, ort_version: str, macos: str) -> Path:
    """`<根>/ort<版本>-macos<版本>/<模型名>-<形状或 dyn>-<键>`：名字里的模型名和形状只为人看，区分全靠键。"""
    tag = "x".join(str(v) for v in shape) if shape else "dyn"
    return version_dir(root, ort_version, macos) / f"{name}-{tag}-{cache_key(model_sha, shape, options, ort_version, macos)}"


STALE_DAYS = 7
"""别的版本那层多少天没被哪个工厂用过（修改时间）就删。"""
_VERSION_DIR = re.compile(r"^ort[^/]+-macos[^/]+$")
_FLAT_ENTRY = re.compile(r"^[A-Za-z0-9_]+-(dyn|\d+(x\d+)*)-[0-9a-f]{24}(\.lock)?$")


def prune_stale(root: Path, keep: Path, now: float | None = None) -> list[str]:
    """刷新 `keep`（自己这套版本那层）的修改时间；删掉 `root` 下 `STALE_DAYS` 天没用过的别的版本那层（`ort…-macos…`），
    和分层之前的平铺子目录与锁文件（只有本计划早期的代码写过，见了就删）；只认这两种名字，别的东西不碰。
    返回删了的名字。删不掉的（别的进程正开着、权限）跳过。"""
    gone = []
    now = time.time() if now is None else now
    try:
        Path(keep).mkdir(parents=True, exist_ok=True)
        os.utime(keep, (now, now))
        entries = list(Path(root).iterdir())
    except OSError:
        return gone
    for p in entries:
        if p == keep or not (_FLAT_ENTRY.match(p.name) or _VERSION_DIR.match(p.name) and _age_days(p, now) > STALE_DAYS):
            continue
        try:
            shutil.rmtree(p) if p.is_dir() and not p.is_symlink() else p.unlink()
            gone.append(p.name)
        except OSError:
            pass
    return gone


def _age_days(p: Path, now: float) -> float:
    try:
        return (now - p.stat().st_mtime) / 86400
    except OSError:
        return 0.0


def static_overrides(dims: list, shape: tuple) -> list[tuple[str, int]]:
    """模型输入的维度（`get_inputs()[0].shape`：定死的是整数、命名的动态维是字符串）对上要定死的 `shape`，
    返回 `[(维名, 值), …]`。定死的维对不上、或有没命名的动态维（只能改写输入才定得死），抛 ValueError。"""
    if len(dims) != len(shape):
        raise ValueError(f"输入是 {len(dims)} 维，形状 {shape} 是 {len(shape)} 维")
    out: dict = {}
    for d, v in zip(dims, shape):
        if isinstance(d, int):
            if d != v:
                raise ValueError(f"定死的维 {d} 对不上形状 {shape}")
        elif isinstance(d, str) and d:
            if out.setdefault(d, int(v)) != int(v):
                raise ValueError(f"同名维 {d} 在形状 {shape} 里取了两个值")
        else:
            raise ValueError(f"输入有没命名的动态维（{dims}），定不死")
    return list(out.items())


def parse_partitions(text: str, logid: str) -> tuple[int, int, int] | None:
    """日志里这个 session（`logid`）的分区那一行 -> (分区数, 图里的节点数, 分到 CoreML 的节点数)；有几行取最后一行，没有返回 None。"""
    got = None
    for line in text.splitlines():
        if f":{logid}," in line and (m := PART.search(line)):
            got = (int(m.group(1)), int(m.group(2)), int(m.group(3)))
    return got


def gate(parts: tuple[int, int, int] | None, static: bool) -> str:
    """分区读数过不过门（`STATIC_GATE` / `DYN_GATE`）：过了返回空串，不过返回原因。"""
    if parts is None:
        return "没取到 CoreML EP 的分区日志（日志格式变了？），按没分到节点算"
    n_part, total, sup = parts
    lo, hi = STATIC_GATE if static else DYN_GATE
    if not total or sup / total < lo or n_part > hi or sup == 0:
        return (f"{'定死' if static else '动态'}形状只有 {sup}/{total} 个节点、{n_part} 个分区进 CoreML"
                f"（门槛：节点 ≥ {lo:.0%}、分区 ≤ {hi}）")
    return ""


def capture_stderr(fn):
    """跑 `fn()`，期间 fd 2 接到一个临时文件上；返回 `(fn 的结果, 这段时间 stderr 上的全文)`。
    ORT 的 INFO 级日志、分区那一行不再转出去；其余（警告、报错、别的线程这段时间写到 stderr 的）照原样写回 stderr。"""
    with _CAPTURE:
        try:
            sys.stderr.flush()
        except Exception:                            # noqa: BLE001
            pass
        saved = os.dup(2)
        tf = tempfile.TemporaryFile()
        err: BaseException | None = None
        res = None
        try:
            os.dup2(tf.fileno(), 2)
            try:
                res = fn()
            except BaseException as e:               # noqa: BLE001  恢复 fd 2 之后再抛
                err = e
            finally:
                try:
                    sys.stderr.flush()
                except Exception:                    # noqa: BLE001
                    pass
                os.dup2(saved, 2)
            tf.seek(0)
            text = tf.read().decode("utf-8", "replace")
        finally:
            os.close(saved)
            tf.close()
    rest = [ln for ln in text.splitlines()
            if ln.strip() and "[I:onnxruntime" not in ln and "[V:onnxruntime" not in ln and not PART.search(ln)]
    if rest:
        try:
            sys.stderr.write("\n".join(rest) + "\n")
            sys.stderr.flush()
        except Exception:                            # noqa: BLE001
            pass
    if err is not None:
        raise err
    return res, text


def disk_bytes(path: Path) -> int:
    """目录实际占的盘（按块数算）。"""
    total = 0
    for dp, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(dp, f)).st_blocks * 512
            except OSError:
                pass
    return total


def cached(d: Path) -> bool:
    """子目录里有没有 ORT 编过的东西（它按模型哈希建的那一层子目录；顶层的散文件不算）。"""
    return d.is_dir() and any(p.is_dir() for p in d.iterdir())


class DirLock:
    """一个缓存子目录一把文件锁（`<子目录>.lock`，`flock`；CoreML 只在 macOS 上）。别的进程拿着时每 0.2 s 试一次、等到 `timeout`。
    锁文件用完留在原处（删掉它，正在等的进程会锁到没有名字的文件上，见 `trt_engine.Lock`）。"""

    def __init__(self, path: Path, timeout: float = 600.0, poll: float = 0.2) -> None:
        self.path, self.timeout, self.poll = Path(path), timeout, poll
        self._fd: int | None = None

    def __enter__(self):
        if os.name == "nt":                          # CoreML 不在 Windows 上跑；只有守卫的假工厂会走到这里
            return self
        import fcntl
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT)
        t0 = time.monotonic()
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() - t0 > self.timeout:
                    os.close(fd)
                    raise TimeoutError(f"等 {self.path} 超过 {self.timeout:.0f} s（另一个进程还在编这个形状？）") from None
                time.sleep(self.poll)
        self._fd = fd
        return self

    def __exit__(self, *exc) -> None:
        if self._fd is None:
            return
        import fcntl
        try:
            fcntl.flock(self._fd, fcntl.LOCK_UN)
        finally:
            os.close(self._fd)
            self._fd = None


def slim(d: Path) -> dict | None:
    """（持 `d` 的锁）删各分区的 `model/Data/`（编译前的源模型）。没有可删的返回 None，否则 `{"before": 字节, "after": 字节}`（实际占的盘）。"""
    datas = list(d.glob("*/*/model/Data"))
    if not datas:
        return None
    before = disk_bytes(d)
    for data in datas:
        shutil.rmtree(data)
    return {"before": before, "after": disk_bytes(d)}


class Factory:
    """一个服务进程里 CoreML session 的账：哪些形状定死了、哪些走动态 / CPU、各模型的计数。

    * `models`：名字 -> ONNX 路径；`cpu`：名字 -> 已建好的 CPU EP session（服务的基础 session，也是退回 CPU 时用的那个）。
      没给的模型用到 CPU 时才拿 `make_cpu(名字)` 建（阶段 5 的修补器：多数时候用不着 CPU 的那份，不先占内存）；这时输入的维度由 `dims` 给。
    * `make_so()`：一份新的 SessionOptions（线程数、自旋照服务的旋钮）。
    * 定死的名额按**形状**发、整个进程共用（`static_max`），发出去就不收回（这个进程里不再为它重编）。
    建 session 的异常照常往外抛（`run_ocr2` 的试推理据此判 GPU 用不了还是出了错）；过不了门的不抛，退回 CPU 并记原因。"""

    def __init__(self, ort, models: dict, cpu: dict, cache_root: str, static_max: int, make_so, note=None,
                 make_cpu=None, dims: dict | None = None) -> None:
        self.ort, self.models, self.cpu, self.make_so = ort, dict(models), dict(cpu), make_so
        self.make_cpu = make_cpu
        self.root = Path(cache_root) if cache_root else None
        self.static_max = max(0, int(static_max))
        self.note = note or (lambda msg: None)
        self.macos, self.ort_version = macos_version(), ort.__version__
        if self.root is not None and (gone := prune_stale(self.root, version_dir(self.root, self.ort_version, self.macos))):
            self.note(f"[CoreML] 删了 {len(gone)} 项别的 ORT / macOS 版本留下的编译缓存（{self.root}）")
        self.sha = {n: file_sha256(p) for n, p in self.models.items()}
        self.dims = {**{n: list(s.get_inputs()[0].shape) for n, s in cpu.items()}, **(dims or {})}
        self.lock = threading.Lock()
        self.static_keys: set = set()       # 发了定死名额的 (模型, 形状)
        self.static_sess: dict = {}         # (模型, 形状) -> 建好的定死 session
        self.building: dict = {}            # (模型, 形状) -> 正在建它的线程完事时 set 的 Event
        self.route: dict = {}               # (模型, 形状) -> "static" / "dyn" / "cpu"
        self.dyn: dict = {}                 # 模型 -> 动态 session，或 None（过不了门：超出上限的形状走 CPU）
        self.dyn_lock = {n: threading.Lock() for n in self.models}
        self.n = {n: {"static": 0, "rejected": 0, "dyn_calls": 0, "cpu_calls": 0} for n in self.models}
        self.nodes: dict = {n: {} for n in self.models}   # 模型 -> {"static": (最低占比, 最多分区), "dyn": (占比, 分区)}
        self.why: dict = {}                 # 模型 -> 第一次退回 CPU 的原因
        self.cache = {n: {"hit": 0, "cold": 0, "rebuilt": 0, "slimmed": 0, "before": 0, "after": 0} for n in self.models}
        self._seq = 0

    def info(self) -> dict:
        """握手里带回去的说明（客户端记进 `_meta.backend.coreml`）。"""
        return {"options": dict(OPTIONS), "static_max": self.static_max, "cache": str(self.root) if self.root else "",
                "ort_version": self.ort_version, "macos": self.macos,
                "gate": {"static": list(STATIC_GATE), "dyn": list(DYN_GATE)}}

    def counters(self, name: str) -> dict:
        """回信里这个模型的计数（服务端累计）：定死了几个形状、几个过不了门退回 CPU、动态 / CPU 各跑了几次、分到 CoreML 的节点占比与分区数。"""
        with self.lock:
            c = dict(self.n.get(name) or {})
            for kind, (frac, parts) in (self.nodes.get(name) or {}).items():
                c[f"{kind}_nodes"], c[f"{kind}_parts"] = round(frac, 4), parts
            if name in self.why:
                c["why"] = self.why[name]
            if self.root is not None:
                cc = dict(self.cache[name])
                cc["slim_mb"] = [round(cc.pop("before") / 1e6, 1), round(cc.pop("after") / 1e6, 1)]   # 这个进程瘦过的子目录合计：瘦前、瘦后
                c["cache"] = cc
        return c

    def count(self, name: str, kind: str) -> None:
        if kind in ("dyn", "cpu"):
            with self.lock:
                self.n[name][f"{kind}_calls"] += 1

    def _fallback(self, name: str, why: str) -> None:
        """（持锁）记一次退回 CPU 的原因（每个模型只记第一次）。"""
        if name not in self.why:
            self.why[name] = why[:500]
            self.note(f"[coreml] {name} 有形状退回 CPU EP：{why[:300]}")

    def _cache_note(self, name: str, why: str) -> None:
        with self.lock:
            self.cache[name].setdefault("why", why[:500])
        self.note(f"[coreml] {name} 编译缓存：{why[:300]}")

    def cpu_session(self, name: str):
        """这个模型的 CPU EP session：给了的直接用，没给的第一次用到时拿 `make_cpu` 建。"""
        with self.lock:
            s = self.cpu.get(name)
            if s is None:
                s = self.cpu[name] = self.make_cpu(name)
        return s

    def _try_run(self, name: str, sess, shape: tuple | None) -> None:
        """命中缓存建出来的 session 拿全零输入试跑一次（读坏的编译结果有的到这一步才报错）。动态的不试（不知道拿什么形状）。
        `shape` 是第一个输入的形状；别的输入（修补器的掩码）要是定死的维度，按模型里写的。"""
        if shape is not None:
            import numpy as np
            sess.run(None, {i.name: np.zeros(shape if k == 0 else i.shape, np.float32) for k, i in enumerate(sess.get_inputs())})

    def _build(self, name: str, shape: tuple | None):
        """建一个 CoreML session（`shape` 为 None 时是动态的），带缓存的锁、坏缓存重编、编完瘦身。返回 `(session, 分区读数)`。"""
        if self.root is None:
            return self._build_once(name, shape, None)
        opts = dict(OPTIONS, **({"RequireStaticInputShapes": "1"} if shape is not None else {}))
        d = cache_dir(self.root, name, self.sha[name], shape, opts, self.ort_version, self.macos)
        d.parent.mkdir(parents=True, exist_ok=True)
        with DirLock(d.with_name(d.name + ".lock")):
            hit = cached(d)
            try:
                sess, parts = self._build_once(name, shape, d)
                if hit:
                    self._try_run(name, sess, shape)
            except Exception as e:                   # noqa: BLE001
                if not hit:
                    raise
                self._cache_note(name, f"{d.name} 读不了（{type(e).__name__}: {str(e).strip().splitlines()[-1][:200] if str(e).strip() else ''}），删掉重编")
                shutil.rmtree(d, ignore_errors=True)
                with self.lock:
                    self.cache[name]["rebuilt"] += 1
                hit = False
                sess, parts = self._build_once(name, shape, d)
            with self.lock:
                self.cache[name]["hit" if hit else "cold"] += 1
            try:
                got = slim(d)
            except Exception as e:                   # noqa: BLE001  瘦不了不耽误跑：编译结果还在、照样命中
                self._cache_note(name, f"{d.name} 瘦身失败（{type(e).__name__}: {e}）")
            else:
                if got:
                    with self.lock:
                        c = self.cache[name]
                        c["slimmed"] += 1
                        c["before"] += got["before"]
                        c["after"] += got["after"]
        return sess, parts

    def _build_once(self, name: str, shape: tuple | None, d: Path | None):
        so = self.make_so()
        with self.lock:
            self._seq += 1
            logid = f"coreml-{name}-{self._seq}"
        so.log_severity_level = 1                    # 只这个 session：分区那一行全进 CoreML 时是 INFO 级
        so.logid = logid
        opts = dict(OPTIONS)
        if shape is not None:
            for dim, v in static_overrides(self.dims[name], shape):
                so.add_free_dimension_override_by_name(dim, v)
            opts["RequireStaticInputShapes"] = "1"
        if d is not None:
            d.mkdir(parents=True, exist_ok=True)
            opts["ModelCacheDirectory"] = str(d)
        # enable_fallback=0：ORT 的 python 封装建 session 失败时会往 stdout 打一段 "EP Error" 再换 provider 重建——stdout 是回信通道，而且不许静默换后端
        sess, text = capture_stderr(lambda: self.ort.InferenceSession(
            self.models[name], sess_options=so, providers=[(EP, opts), "CPUExecutionProvider"], enable_fallback=0))
        return sess, parse_partitions(text, logid)

    def _record(self, name: str, kind: str, parts: tuple) -> None:
        """（持锁）记分到 CoreML 的节点占比（定死的记最低占比、最多分区）。"""
        frac = parts[2] / parts[1]
        old = self.nodes[name].get(kind)
        self.nodes[name][kind] = (frac, parts[0]) if old is None else (min(old[0], frac), max(old[1], parts[0]))

    def dynamic(self, name: str):
        """这个模型的动态形状 session（第一次用到时建）。过不了门返回 `(CPU session, "cpu", 建了没有)`。"""
        with self.dyn_lock[name]:
            built = name not in self.dyn
            if built:
                sess, parts = self._build(name, None)
                why = gate(parts, static=False)
                with self.lock:
                    if why:
                        self._fallback(name, why)
                        sess = None
                    else:
                        self._record(name, "dyn", parts)
                self.dyn[name] = sess
            sess = self.dyn[name]
        return (sess, "dyn", built) if sess is not None else (self.cpu_session(name), "cpu", built)

    def reserve(self, name: str, shape: tuple) -> bool:
        """给预热用：还有定死名额、这个形状又没定过路，就发一个名额（返回 True），由调用方接着 `session_for` 建。"""
        key = (name, shape)
        with self.lock:
            if key in self.route or key in self.static_keys or len(self.static_keys) >= self.static_max:
                return False
            self.static_keys.add(key)
            return True

    def session_for(self, name: str, shape: tuple):
        """这个形状用哪个 session -> `(session, kind, 这次建了没有)`，kind 是 static / dyn / cpu。
        定死的 session 由这里握着、不淘汰（个数已经由 `static_max` 封顶）；dyn / cpu 是每个模型共用的那一个。
        同一个形状两个线程同时要（预热和真请求、rec 的两个在途）：后到的等先到的建完、用同一个，不重复编译。"""
        key = (name, shape)
        while True:
            with self.lock:
                if key in self.static_sess:
                    return self.static_sess[key], "static", False
                r = self.route.get(key)
                if r == "cpu":
                    break
                ev = self.building.get(key)
                if ev is None:
                    want_static = r != "dyn" and (key in self.static_keys or len(self.static_keys) < self.static_max)
                    if want_static:
                        self.static_keys.add(key)
                        ev = self.building[key] = threading.Event()
                    elif r is None:
                        self.route[key] = "dyn"
                    break
            ev.wait()                                # 别的线程正在建这个形状
        if r == "cpu":
            return self.cpu_session(name), "cpu", False
        if not want_static:
            return self.dynamic(name)
        try:
            return self._build_static(name, shape)
        finally:
            with self.lock:
                self.building.pop(key, None)
            ev.set()

    def _build_static(self, name: str, shape: tuple):
        key = (name, shape)
        try:
            static_overrides(self.dims[name], shape)
        except ValueError as e:                      # 定不死（没命名的动态维）：这个形状走动态
            with self.lock:
                self.route[key] = "dyn"
                self.static_keys.discard(key)
            self.note(f"[coreml] {name} {shape} 定不死，走动态形状：{e}")
            return self.dynamic(name)
        sess, parts = self._build(name, shape)
        why = gate(parts, static=True)
        with self.lock:
            if why:
                self.route[key] = "cpu"
                self.n[name]["rejected"] += 1
                self._fallback(name, f"{shape}：{why}")
            else:
                self.n[name]["static"] += 1
                self.route[key] = "static"
                self.static_sess[key] = sess
                self._record(name, "static", parts)
        return (self.cpu_session(name), "cpu", True) if why else (sess, "static", True)
