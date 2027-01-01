"""只读 obs，重建**缝合之前**的两层（run、窗区域），给聚类这一层的尺和原型共用（next-steps）。

为什么单独一个模块：量聚类要在**同一批 run、同一批窗区域**上换缝合算法（各臂只差 `stitch_slots`
那一步），而 `build_runs` 在整片上要几分钟——所以建一次、缓存、各臂共用。

**参数只有一个来源**：`build_tracks.apply_matcher_patch()`——管线走的那条（默认值 + 匹配器按游戏给的聚类补丁
+ 调用方给的 `extra`，`extra` 压过补丁）。不在这里抄默认值（`probe_band_layers` 那次漏传 `region_time_gate` 的教训）。

缓存落在**数据根**的 `tmp/cluster/`（槽里没有 tmp/）。层缓存的键 = obs 的大小和 mtime + **这两层吃的参数**（`LAYER_ARGS`）+
`build_tracks.py` 里**决定这两层的那一段代码**的 hash（`LAYER_END` 之前）；缝合结果的缓存另外带整份文件的 hash。对不上就重建。

用法：
    from flowocr.analyze import cluster_layers as CL
    L = CL.load("f5")                      # 或 CL.load("gi2", ["--region-time-gate", "2"])
    slots = CL.stitch(L)                   # 当前默认臂
    slots = CL.stitch(L, reassign=False)   # 换一条臂：只覆盖 stitch_slots 的关键字
"""
from __future__ import annotations

import hashlib
import json
import math
import pickle
import sys
from dataclasses import dataclass
from pathlib import Path

from flowocr.analyze import build_tracks as bt  # noqa: E402
from flowocr.analyze import edgeclip, marquee, regioncuts  # noqa: E402
from flowocr import paths  # noqa: E402
from flowocr.provenance import local  # noqa: E402

FILMS = {f"f{i}": f"yuka-f{i}" for i in range(1, 6)}
"""yuka 五部：tag -> 产物目录（obs 的位置从那份产物的 provenance 取）。别的 tag 走 `out/gamestream/<tag>.jsonl`。"""


def obs_path(tag: str) -> Path:
    root = paths.data_root()
    if tag in FILMS:
        from flowocr.artifacts import tracksio
        doc = tracksio.load(root / "out" / FILMS[tag] / f"{tag}-tracks.json")
        return local(doc["provenance"]["obs"])      # 不猜文件名，从产物的 provenance 取（记的是 portable 路径）
    return root / "out" / "gamestream" / f"{tag}.jsonl"


@dataclass
class Layers:
    tag: str
    obs: Path
    video: str
    W: int
    H: int
    frame_us: int
    args: dict
    runs: list
    win_regions: list
    key: str = ""


LAYER_ARGS = ("min_conf", *bt.RUN_ARGS, "window_sec", "mutual_x", "region_time_gate", "region_h_ratio", "region_assign")
"""run / 窗区域这两层吃的参数——**只有它们**进层缓存的键。第一版把整份参数和整个 `build_tracks.py` 的 hash 都放进去，
于是翻一个缝合层的默认值、甚至改一句帮助文本，七部片子各 7 分钟的缓存就全废（2026-09-21 一天内重建了三遍）。"""
LAYER_END = "def slot_fits("
"""`build_tracks.py` 里这一行之前的代码决定 run 和窗区域（`build_runs` / `build_tracks` / `build_regions` /
`cluster_windowed` / `region_geom` 都在它前面）；之后是缝合、打标、导出。守卫核着这个假设。"""


RUN_MODULES = (marquee, edgeclip, regioncuts)
"""`make_runs` 在 `build_tracks.py` 之外调的模块：它们的代码也决定 run，进层缓存的键。"""


def _code(part: str) -> str:
    def norm(m) -> str:
        return "\n".join(Path(m.__file__).read_text(encoding="utf-8").splitlines())    # 换行归一
    src = norm(bt)
    cut = src.index("\n" + LAYER_END)
    body = src[:cut] + "".join(norm(m) for m in RUN_MODULES) if part == "layers" else src
    return hashlib.sha1(body.encode()).hexdigest()[:12]


def _args(tag: str, extra: list[str]) -> dict:
    a = bt.apply_matcher_patch(bt.make_parser(),
                               ["<obs>", "--outdir", "<out>", "--tag", tag, "--matcher", "gametext", *extra])
    return {k: v for k, v in vars(a).items() if k not in ("matcher", "matcher_ctx", "matcher_patch", "matcher_overridden", "matcher_context")}


def layer_key(obs: Path, a: dict) -> str:
    """层缓存的键。**守卫量的是这个函数**（第一版的键改了一半没生效、而我只验了旁边的 `_code`，缓存照样天天全废）。"""
    st = obs.stat()
    return hashlib.sha1(json.dumps([str(obs), st.st_size, st.st_mtime_ns, {k: a[k] for k in LAYER_ARGS},
                                    _code("layers")], sort_keys=True, default=str).encode()).hexdigest()[:12]


def from_cache(d: dict, a: dict, key: str) -> Layers:
    """缓存里的层数据 + **本次**解析的参数。键收窄之后，缝合层参数不同的两次加载命中同一份缓存——
    缓存里那份 `args` 是**建缓存那一次**的，原样带回来就会让 `stitch(L)` 静默用上一次调用的旋钮
    （Codex 审计 2026-09-21 复现：缓存来自 `pooled / reassign=False`，请求 `median / True`，缝合收到的是前者）。"""
    return Layers(**{**d, "obs": Path(d["obs"]), "key": key, "args": a})


STITCH_ARGS = ("no_slot_anchor", "slot_mutual_x", "slot_span_ratio", "slot_geom", "move_seed_last", "slot_reassign",
               "slot_reassign_iters", "slot_h_ratio")
"""`stitch` 从参数里读的缝合层旋钮。和 `LAYER_ARGS` 合起来就是尺重建时**真用上**的全部建轨参数。"""


def check_extra(extra: list[str], forbid: tuple[str, ...] = ()) -> None:
    """`extra`（`slot_pairs --build-args`）只许写尺真用上的参数（`LAYER_ARGS` + `STITCH_ARGS`），按**写出来的选项**查：
    别的（`--min-obs` 这类生产路径在层之后才用的、`--matcher` 这种会换掉匹配器补丁的）能解析却不按以为的生效，
    量出来的不是以为的那条臂；按"和默认值的差"查，写了等于默认值的、被 `_args` 滤掉的键都漏过去（窗内聚类外审 2026-12-05）。
    `forbid`：调用方的各臂会覆盖的旋钮（`slot_pairs` 的 `--slot-geom` 这类），写了也不生效。不认缩写。"""
    dest = {o: act.dest for act in bt.make_parser()._actions for o in act.option_strings}
    for tok in extra:
        if not tok.startswith("--"):
            continue
        opt = tok.split("=", 1)[0]
        d = dest.get(opt)
        if d is None:
            raise SystemExit(f"--build-args 的 {opt} 不认识（写全名，不用缩写）")
        if d not in LAYER_ARGS + STITCH_ARGS:
            raise SystemExit(f"--build-args 的 {opt} 尺不用、写了不生效；只认 {list(LAYER_ARGS + STITCH_ARGS)}")
        if d in forbid:
            raise SystemExit(f"--build-args 的 {opt} 会被尺的各臂覆盖、写了不生效")


def load(tag: str, extra: list[str] | None = None, verbose: bool = True) -> Layers:
    obs = obs_path(tag)
    check_extra(list(extra or []))
    a = _args(tag, list(extra or []))
    w_us = a["window_sec"] * 1e6              # 用的是换成微秒之后的窗长（1e-7 s 换出来是 0；nan / inf 转不了整数）
    if not math.isfinite(w_us) or int(w_us) <= 0:
        raise SystemExit("--window-sec 换成微秒要是有限的、≥ 1（生产里 0 是不分窗，尺没有实现）")
    st = obs.stat()
    key = layer_key(obs, a)
    cache = paths.data_root() / "tmp" / "cluster" / f"{tag}-{key}.pkl"
    if cache.exists():
        with open(cache, "rb") as f:          # 存的是字段字典：直接 pickle 数据类会把定义它的模块名
            d = pickle.load(f)                 # （当脚本跑时是 `__main__`）钉进缓存，别的入口就读不回来
        return from_cache(d, a, key)
    if verbose:
        print(f"[cluster_layers] 重建 {tag}（{obs.name}，{st.st_size / 1e6:.0f} MB）…", flush=True)
    with open(obs, encoding="utf-8") as f:
        meta = json.loads(f.readline())["_meta"]
        rows = [o for o in (json.loads(x) for x in f if x.strip()) if o["conf"] >= a["min_conf"]]
    W, H = meta.get("width"), meta.get("height")
    if not W:
        raise SystemExit(bt.OBS_NO_SIZE)
    frame_us = int(round(1e6 / meta["sample_fps"]))
    runs = bt.make_runs(rows, W, H, frame_us, a)
    _, wr = bt.cluster_windowed(runs, W, H, int(a["window_sec"] * 1e6), a["mutual_x"],
                                a["region_time_gate"], a["region_h_ratio"], a["region_assign"])
    L = Layers(tag, obs, str(local(meta["video"])), W, H, frame_us, a, runs, wr, key)   # obs 记的是 portable()，开文件要本机路径
    cache.parent.mkdir(parents=True, exist_ok=True)
    with open(cache, "wb") as f:
        pickle.dump({**{k: v for k, v in L.__dict__.items() if k != "key"}, "obs": str(obs)}, f,
                    protocol=pickle.HIGHEST_PROTOCOL)
    if verbose:
        print(f"[cluster_layers] {tag}: {len(runs)} run、{len(wr)} 个窗区域 -> {cache.name}", flush=True)
    return L


def stitch(L: Layers, **over) -> list[list[int]]:
    """按生效参数缝合；`over` 覆盖 `stitch_slots` 的关键字（开臂用）。"""
    a = L.args
    kw = dict(anchor=not a["no_slot_anchor"], mutual_x=a["slot_mutual_x"],
              span_ratio=a["slot_span_ratio"], geom_mode=a["slot_geom"],
              move_seed_last=a["move_seed_last"], reassign=a["slot_reassign"],
              reassign_iters=a["slot_reassign_iters"], h_ratio=a["slot_h_ratio"])
    kw.update(over)
    # 整片上缝一条臂要一两分钟，而尺要反复量同几条臂——结果按（层缓存键 + 生效关键字）落盘。
    # 键里带整份 build_tracks.py 的内容 hash（层缓存的键只管前半段），所以改了缝合代码不会读到旧结果。
    h = hashlib.sha1(json.dumps([kw, _code("all")], sort_keys=True).encode()).hexdigest()[:10]
    cache = paths.data_root() / "tmp" / "cluster" / f"{L.tag}-{L.key}-stitch-{h}.pkl"
    if L.key and cache.exists():
        with open(cache, "rb") as f:
            return pickle.load(f)
    slots = bt.stitch_slots(L.runs, L.win_regions, L.W, L.H, **kw)
    if L.key:
        with open(cache, "wb") as f:
            pickle.dump(slots, f, protocol=pickle.HIGHEST_PROTOCOL)
    return slots


if __name__ == "__main__":
    for t in sys.argv[1:]:
        L = load(t)
        print(t, len(L.runs), "run", len(L.win_regions), "窗区域", L.W, L.H, L.video)
