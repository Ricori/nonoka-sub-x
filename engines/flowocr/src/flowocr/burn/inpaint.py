"""LaMa 修补器：把底板盖住的原文从画面里抹掉（inpainting 路线）。

* 分组切窗：竖向挨着（间隙 ≤ `GROUP_GAP`）、横向有重叠的底板并成一组，整帧缩小 `scale` 倍后每组切一串扁窗（窗高 × 宽见档位），
  补完放大回原尺寸，只贴回底板矩形里的像素。尺寸不能被整除时先镜像补到整除；缩小后不足一个窗的那一边镜像补齐，掩码跟着镜像。
* 时间上复用：同一组（外接矩形不变）每帧拿上下文（外接矩形外扩 `CTX_PX` 的范围里掩码外的格，含行间缝，缩到 1/8 后的 Lab）
  和上次重补时比，均差超过 `diff_thr` 就重补；没超就沿用，按上下文的均色差给补丁整体校色。
  沿用到 `max_age_s` 秒时再看底板内部：和上次重补那一帧比，逐像素三通道最大 |差| 超过 `STILL_DIFF` 的像素不超过 `STILL_SHARE`，
  就当画面静止、接着沿用（重新计时，参照仍是上次重补那一帧）；否则重补。静止的画面不重补，补丁就不会无故跳动。
  露字的底板不比：要抹的部分在最近 `REVEAL_HOLD` 个到期周期里变过的那几块底板，里面的变化是字在出（掩码本来就盖着），整块跳过；
  判成静止时把这几块的参照换成这一刻的像素。字比要抹的部分晚出一点也不怕，露完之后还要再等这么久才重新比这块。
  重补时从旧补丁逐帧渐变到新补丁，`fade_s` 秒走完。
* 换行时接着用（`carry`）：外接矩形变了（换行、加减一块底板），或外接矩形没变但到期时组里某块底板变了大小，
  先试接着用上一块补丁，免得整块重补把静止的背景换掉一块、看着像在流动。上一块：外接矩形相同的那块（后一种），
  或上一帧手里外接矩形和底板都和这组相交、没被别组续用的那一块（前一种，正好一块才算）。
  条件：新底板里上一块没盖的部分（新增部分）不是窄条（15 px 见方开运算后留下不少于 `CARRY_SOLID`，挡住平移的底板），
  且两块外接矩形的并外扩 `CARRY_CTX_PX`、去掉两边底板矩形的那一圈，和上一块的源头那一帧（最初整块推理的那一帧，接着用时继承）比没变：
  1/8 的 Lab 均差不超过 `diff_thr`，明显变了的像素不超过 `STILL_SHARE`，32 px 分块每块不超过 `CARRY_BLOCK` 个。
  新底板全在上一块的底板里就直接裁上一块（不推理）；否则把上一块贴回画面、只推理新增部分，
  拼缝（交界两侧的差减去同侧本来的梯度，32 px 一段取段均值）最大段超过 `CARRY_SEAM` 就作废、整块重补；
  旧底板收起、露出来的原图（上一块补的时候还被遮着）和补丁的交界同样自检，过不了也整块重补。
  上一块正在渐变就在重叠的部分接着变。接着用来的补丁到期时底板内部变了（多是出字），周围和源头那一帧比仍没变就不重补，
  参照换成这一刻的（模型只看得到底板外，周围没变时重补得不到新信息，只会把补丁换一块）；新补的补丁照上面的规则。修补器留着源头那一帧的引用：传进来的帧调用方不许原地改。
  时长类参数按调用的帧率换成帧数、四舍五入。有状态：要按帧序调用。
* 打字机：调用时给要抹的部分（这一刻底板画出来的那段），只贴它；分组、推理、沿用仍按整块底板，还没有字露出来的组不补。
* 转过的行：要抹的范围是凸多边形（`plates.Poly`），掩码按它填、只贴它里面的像素；分组、露字、外圈判据按它的外接矩形（多排除几个角上的像素）。
  只有矩形时和改之前逐像素相同。
* 非 1080p：组间隙、上下文宽、窗、缩小倍数都是在 1080p 上定的，别的高度先把整帧重采样到等效 1080p 再修补，补完重采样回来、只贴回要抹的部分；
  1080p 上这一步不做。
* 推理：TensorRT fp16（两档的图都把激活整体缩小了 64 倍，免得 fp16 溢出出 NaN，见 `lamagraph.scaled`），出了 NaN 的那一窗用 fp32 重算，
  fp32 会话用到才建；没装 TensorRT 走 CUDA EP fp32，没有可用的 GPU 走 CPU EP fp32。
  Apple silicon 上走 CoreML EP（`lamagraph` 的 CoreML 版图，窗是定死的，按 `extract.coreml_ep` 的规矩建：编译缓存、防静默降级门，过不了门走 CPU EP），
  出了 NaN 的那一窗用同一张图的 CPU EP（fp32）会话重算，也是用到才建。

    inp = Inpainter(PRESETS["default"], session(PRESETS["default"]), fps=60)
    out = inp(img_bgr, rects, shown)     # rects / shown：整数 (x0, y0, x1, y1) 或 plates.Poly，视频像素
"""
from __future__ import annotations

import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np

from flowocr.burn import lamagraph
from flowocr.burn.plates import Poly, box_of

OVERLAP = 128                               # 横向相邻窗的重叠
GROUP_GAP = 32                              # 竖向间隙不超过这么多 px 的底板并成一组
CTX_MIN = 128                               # 一组在缩小后的坐标里最高为窗高减这么多，上下各留至少 64 px 上下文
CTX_PX = 24                                 # 上下文一圈的宽度（px）
STILL_DIFF = 16                             # 到期时底板内部"明显变了"的像素：三通道最大 |差| 超过它（编码噪声是大面积的小差）
STILL_SHARE = 0.002                         # 明显变了的像素不超过底板面积的这么多，就当静止、不重补（两档共用）
REVEAL_HOLD = 2                             # 露字范围变过之后，这块底板这么多个到期周期内不进静止判据
REF_H = 1080                                # 上面这些常量和档位按这个画面高定
CARRY_CTX_PX = 64                           # 接着用：判背景没变的外圈宽度（px）
CARRY_BLOCK = 20                            # 接着用：外圈按 32 px 分块，一块里明显变了的像素超过这么多就算变了（整块 1024 px 的 2%）
CARRY_SOLID = 0.9                           # 接着用：新增部分 15 px 见方开运算后留下不少于这么多，才算整块的新底板
CARRY_SEAM = 12.0                           # 接着用：增量补的拼缝，超额跳变 32 px 一段的段均值最大段超过它就整块重补
CUDA_MEM_LIMIT = 2 << 30                    # 每个会话 CUDA EP 显存池的上限（超了当场报错，不去挤别人的显存）；TRT 引擎自己的显存另算


@dataclass(frozen=True)
class Cfg:
    scale: int                              # 整帧缩小这么多倍再切窗
    diff_thr: float                         # 上下文 Lab 均差（ΔE）超过它就重补
    max_age_s: float                        # 沿用满这么多秒复查一次：底板内部有明显变化才重补（静止的画面可以一直沿用）
    fade_s: float                           # 重补时从旧补丁渐变到新补丁用的秒数
    win: tuple[int, int]                    # 推理窗的高、宽（缩小后的坐标）
    act: int                                # 图里激活整体缩小的倍数（`lamagraph.scaled`）


PRESETS = {
    # 扁窗：一个窗装下原型 7 段素材里最高的一组（298 px）和最宽的三行（原尺寸约 1218 px），上下各留至少 64 px（缩小后）上下文。
    # 重补的阈值：owner 2026-10-30 看了烧片，在重补率和画面跳动之间定的。
    "default": Cfg(scale=2, diff_thr=2, max_age_s=0.33, fade_s=0.1, win=(320, 768), act=64),   # 速度档
    "hq": Cfg(scale=1, diff_thr=1, max_age_s=0.2, fade_s=0.1, win=(448, 1344), act=64),       # 高质量档：原尺寸
}


# ---- 会话 ----

def backend_of(want: str = "auto") -> tuple[str, str]:
    """定推理后端：返回 (trt | cuda | coreml | cpu, 为什么不是更快的那个；是最快的就是空串)。
    auto：Apple silicon 上有 CoreML EP 就 coreml，否则 cpu（`ocr_args.gpu_ep`，只按平台）；别的平台装了 TensorRT 且和这份 onnxruntime 对得上就 trt，
    否则有可用的 GPU 就 cuda，再不然 cpu。指定了就照办（用不了建会话时报错）。"""
    import onnxruntime as ort
    if want != "auto":
        return want, ""
    from flowocr import trt as T
    from flowocr.extract import ocr_args
    if ocr_args.gpu_ep() == "coreml":
        if "CoreMLExecutionProvider" not in ort.get_available_providers():
            return "cpu", f"这份 onnxruntime（{ort.__version__}）没有 CoreML EP"
        return "coreml", ""
    if "CUDAExecutionProvider" not in ort.get_available_providers():
        return "cpu", f"这份 onnxruntime（{ort.__version__}）没有 CUDA EP"
    if ocr_args.visible_gpu_count() == 0:
        return "cpu", "没有可用的 CUDA 设备"
    if not all(T.have(m) for m in T.COMMON):
        old = T.stale_install()
        return "cuda", (f"装的是 TensorRT {old}，这一版要 {T.TRT_VERSION}（先 flowocr-trt remove 再 install）" if old
                        else "没装 TensorRT（flowocr-trt install 之后推理约快 6 倍、整片约快一倍多）")
    return ("cuda", T.ort_compatible()) if T.ort_compatible() else ("trt", "")


_COREML: dict = {}
"""档的 (窗, act) -> 这一档的 CoreML 会话工厂（`coreml_factory`），一个进程里共用。"""


def coreml_factory(cfg: Cfg):
    """这一档的 CoreML 会话工厂（`extract.coreml_ep.Factory`，一个模型、一个定死的形状）：编译缓存在 `paths.coreml_root()` 下
    （和阶段 1 的放一起，子目录名带模型内容的哈希），过不了防静默降级门、或 NaN 回退时用同一张图的 CPU EP 会话，用到才建。"""
    import onnxruntime as ort
    from flowocr import paths
    from flowocr.extract import coreml_ep
    key = (cfg.win, cfg.act)
    if key not in _COREML:
        model = lamagraph.path(*cfg.win, cfg.act, coreml=True)

        def make_so():
            so = ort.SessionOptions()
            so.log_severity_level = 3
            return so
        _COREML[key] = coreml_ep.Factory(
            ort, {"lama": model}, {}, str(paths.coreml_root()), 1, make_so,
            note=lambda m: print(f"[阶段 5] {m}", file=sys.stderr, flush=True),
            make_cpu=lambda _: ort.InferenceSession(model, make_so(), providers=["CPUExecutionProvider"]),
            dims={"lama": [1, 3, *cfg.win]})
    return _COREML[key]


def session(cfg: Cfg, backend: str = "trt", prec: str = "fp16"):
    """建推理会话。trt 的引擎缓存和阶段 1 的放在一起（`flowocr-trt remove` 一并删），缺了先建（每档约 1 分钟，只在第一次）。
    cuda / cpu 一律 fp32。coreml 第一次编译每档约 2 s，过不了防静默降级门时返回 CPU EP 会话（原因打在 stderr 上）。"""
    import onnxruntime as ort
    ort.set_default_logger_severity(3)      # 不然建 TRT 会话时打一行 "No registered plugin EP device found" 的警告
    if backend == "coreml":
        return coreml_factory(cfg).session_for("lama", (1, 3, *cfg.win))[0]
    model = Path(lamagraph.path(*cfg.win, cfg.act))
    so = ort.SessionOptions()
    so.log_severity_level = 3
    if backend == "cpu":
        return ort.InferenceSession(str(model), so, providers=["CPUExecutionProvider"])
    ort.preload_dlls()                      # 不调它 CUDA EP 的 DLL 找不到，会静默退回 CPU
    cuda = {"gpu_mem_limit": str(CUDA_MEM_LIMIT)}
    if backend == "cuda":
        s = ort.InferenceSession(str(model), so, providers=[("CUDAExecutionProvider", cuda)])
        if s.get_providers()[0] != "CUDAExecutionProvider":
            raise RuntimeError(f"CUDA EP 没生效：{s.get_providers()}")
        return s
    from flowocr import trt as T
    from flowocr.extract import trt_engine as E
    E.setup_dlls(T.lib_dir())
    cap = E.compute_cap(0)
    log = lambda m: print(m, flush=True)
    prefix = E.build("lama", model, prec, T.engine_dir(), cap, T.TRT_VERSION, log=log)
    return E.make_session("lama", model, prec, prefix, T.engine_dir(), so=so, cuda=cuda)


# ---- 几何 ----

def windows(x0: int, x1: int, width: int, tw: int) -> list[tuple[int, int, int]]:
    """一个方向上的窗（窗长 tw，横竖通用）：(窗起点, 写回起点, 写回终点)；两头各留 32 px 还装得下就只用一个窗。
    竖向只有高过 `窗高 − 64` 的单块底板才切成几行窗（分组并完不超过 `窗高 − CTX_MIN`，碰不到）。"""
    pad, step = OVERLAP // 2, tw - OVERLAP
    if x1 - x0 <= tw - 64:
        return [(min(max(0, (x0 + x1) // 2 - tw // 2), width - tw), x0, x1)]
    starts = [x0 - pad]
    while starts[-1] + tw - pad < x1:
        starts.append(starts[-1] + step)
    return [(min(max(0, wx), width - tw), x0 if i == 0 else wx + pad, x1 if i == len(starts) - 1 else starts[i + 1] + pad)
            for i, wx in enumerate(starts)]


def groups(rects: list, max_h: int) -> list[tuple[int, int, int, int]]:
    """把底板并成组，返回每组的外接矩形：竖向间隙 ≤ GROUP_GAP、横向重叠的并起来，并完不超过 max_h 高。按顺序贪心地并。"""
    boxes = [list(box_of(r)) for r in rects]
    merged = True
    while merged:
        merged = False
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                a, b = boxes[i], boxes[j]
                gap = max(a[1], b[1]) - min(a[3], b[3])
                u = [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]
                if gap <= GROUP_GAP and min(a[2], b[2]) > max(a[0], b[0]) and u[3] - u[1] <= max_h:
                    boxes[i] = u
                    del boxes[j]
                    merged = True
                    break
            if merged:
                break
    return [tuple(b) for b in boxes]


def dmax(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """逐像素三通道最大 |差|（按通道两两取大：比 `.max(axis=-1)` 快约 10 倍）。"""
    d = cv2.absdiff(a, b)
    return np.maximum(np.maximum(d[..., 0], d[..., 1]), d[..., 2])


def lab8(img: np.ndarray) -> np.ndarray:
    """缩到 1/8 的 Lab（L 0–100，a、b 以 0 为中）。"""
    h, w = img.shape[:2]
    lab = cv2.cvtColor(cv2.resize(img, (max(1, w // 8), max(1, h // 8)), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2LAB).astype(np.float32)
    lab[..., 0] *= 100 / 255
    lab[..., 1:] -= 128
    return lab


def keep8(valid: np.ndarray) -> np.ndarray:
    """缩到 1/8 后全落在 valid 里的格（和 `lab8` 同尺寸）。"""
    h, w = valid.shape
    return cv2.resize(valid.astype(np.float32), (max(1, w // 8), max(1, h // 8)), interpolation=cv2.INTER_AREA) > 0.99


def ctx_sig(img: np.ndarray, box, mask: np.ndarray, keeps: dict) -> tuple[np.ndarray, np.ndarray]:
    """上下文签名：外接矩形外扩 CTX_PX 的范围缩到 1/8 的 Lab，和"掩码外"的格。
    keeps：同一套底板矩形下按组缓存"掩码外"的格（掩码只由矩形决定，矩形不变就不用重算）。"""
    h, w = mask.shape
    x0, y0, x1, y1 = max(0, box[0] - CTX_PX), max(0, box[1] - CTX_PX), min(w, box[2] + CTX_PX), min(h, box[3] + CTX_PX)
    lab = lab8(img[y0:y1, x0:x1])
    keep = keeps.get(box)
    if keep is None:
        keep = keeps[box] = keep8(~mask[y0:y1, x0:x1])
    return lab, keep


def overlap(a, b):
    """两个矩形的交，空就是 None。"""
    r = (max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3]))
    return r if r[2] > r[0] and r[3] > r[1] else None


def part(a: np.ndarray, abox, box) -> np.ndarray:
    """a 是 abox 范围的数组，取出其中 box 范围（box 在 abox 里）的视图。"""
    return a[box[1] - abox[1]:box[3] - abox[1], box[0] - abox[0]:box[2] - abox[0]]


def bbox(m: np.ndarray):
    """布尔图里为真的外接矩形 (x0, y0, x1, y1)。"""
    ys, xs = np.nonzero(m.any(axis=1))[0], np.nonzero(m.any(axis=0))[0]
    return int(xs[0]), int(ys[0]), int(xs[-1]) + 1, int(ys[-1]) + 1


def solid(new: np.ndarray) -> float:
    """新增部分开运算（15 px 见方，区域外按 0）后留下的比例：平移、外扩几 px 的窄条留下得少。"""
    x0, y0, x1, y1 = bbox(new)
    m = np.pad(new[y0:y1, x0:x1], 8).view(np.uint8)
    kept = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((15, 15), np.uint8), borderType=cv2.BORDER_CONSTANT, borderValue=0)
    return np.count_nonzero(kept) / np.count_nonzero(m)


def bg_same(a: np.ndarray, o: np.ndarray, valid: np.ndarray, diff_thr: float) -> bool:
    """a、o 是同一范围的这一帧和源头那一帧，valid 是可比的像素：1/8 Lab 均差、明显变了的像素占比、32 px 分块计数都在门内才算没变。"""
    k = keep8(valid)
    if not k.any() or float(np.linalg.norm(lab8(a)[k] - lab8(o)[k], axis=1).mean()) > diff_thr:
        return False
    moved = (dmax(a, o) > STILL_DIFF) & valid
    if np.count_nonzero(moved) > STILL_SHARE * np.count_nonzero(valid):
        return False
    h, w = moved.shape
    mv = np.pad(moved, ((0, -h % 32), (0, -w % 32)))
    return int(mv.reshape(mv.shape[0] // 32, 32, mv.shape[1] // 32, 32).sum(axis=(1, 3)).max()) <= CARRY_BLOCK


def seam(p: np.ndarray, a: np.ndarray, b: np.ndarray) -> float:
    """增量补的拼缝：p 是补丁，a、b 是保留部分和新增部分。交界上每对相邻像素 A（a 里）、B（b 里）取超额跳变
    max(0, |A − B| − max(|A − A'|, |B − B'|))（A'、B' 是同侧再往里一个，三通道取最大；同侧那个不在本侧的对不算），
    按所在的 32 px 方格取均值，返回最大的一格；没有交界是 0。"""
    d = lambda x, y: dmax(x, y).astype(np.int16)                       # noqa: E731
    ys, xs, vs = [], [], []
    for t in (False, True):                                             # 竖向相邻，再转置算横向相邻
        q, ma, mb = (np.ascontiguousarray(p.transpose(1, 0, 2)), a.T, b.T) if t else (p, a, b)
        n = q.shape[0]
        if n < 4:
            continue
        P0, P1, P2, P3 = q[:n - 3], q[1:n - 2], q[2:n - 1], q[3:]
        m = (ma[:n - 3] & ma[1:n - 2] & mb[2:n - 1] & mb[3:]) | (mb[:n - 3] & mb[1:n - 2] & ma[2:n - 1] & ma[3:])
        if not m.any():
            continue
        ex = np.maximum(0, d(P1, P2) - np.maximum(d(P0, P1), d(P2, P3)))
        i, j = np.nonzero(m)
        ys.append(j if t else i + 1)
        xs.append(i + 1 if t else j)
        vs.append(ex[m])
    if not vs:
        return 0.0
    y, x, v = np.concatenate(ys), np.concatenate(xs), np.concatenate(vs).astype(np.float64)
    key = (y // 32) * (p.shape[1] // 32 + 1) + x // 32
    return float((np.bincount(key, v) / np.maximum(1, np.bincount(key))).max())


def reveal_seam(p: np.ndarray, box, nm: np.ndarray, img: np.ndarray, mask: np.ndarray, pbox, prmask: np.ndarray) -> float:
    """接着用的补丁（p，box 范围，新底板 nm 里的像素贴出去）和露出来的原图（上一块的底板、这一帧不是底板）的交界：
    在显示出来的样子上取超额跳变（同 `seam`）。上一块补的时候这块原图还被遮着，补丁不知道它长什么样；没有交界是 0。"""
    h, w = mask.shape
    e = (max(0, box[0] - 2), max(0, box[1] - 2), min(w, box[2] + 2), min(h, box[3] + 2))
    rv = np.zeros((e[3] - e[1], e[2] - e[0]), bool)
    if (o := overlap(pbox, e)) is not None:
        part(rv, e, o)[:] = part(prmask, pbox, o)
    rv &= ~part(mask, (0, 0, w, h), e)
    if not rv.any():
        return 0.0
    d = part(img, (0, 0, w, h), e).copy()
    a = np.zeros_like(rv)
    part(a, e, box)[:] = nm
    part(d, e, box)[nm] = p[nm]
    return seam(d, a, rv)


def poly_mask(r: Poly, box) -> np.ndarray:
    """多边形 r 在 box 范围里的布尔图。"""
    m = np.zeros((box[3] - box[1], box[2] - box[0]), np.uint8)
    cv2.fillPoly(m, [np.array([(x - box[0], y - box[1]) for x, y in r.pts], np.int32)], 1)
    return m.view(bool)


def fill(mask: np.ndarray, r) -> None:
    """整帧的布尔图里把 r（矩形按切片，多边形按 `poly_mask`）标上。"""
    if isinstance(r, Poly):
        h, w = mask.shape
        b = r.box
        b = (max(0, b[0]), max(0, b[1]), min(w, b[2]), min(h, b[3]))
        if b[2] > b[0] and b[3] > b[1]:
            mask[b[1]:b[3], b[0]:b[2]] |= poly_mask(r, b)
        return
    x0, y0, x1, y1 = r
    mask[y0:y1, x0:x1] = True


def paste(dst: np.ndarray, src: np.ndarray, box, rects: list) -> None:
    """把 src（box 范围内的图）里落在 rects 里的像素贴到 dst 的 box 范围；矩形按切片拷，多边形只拷它里面的像素。"""
    x0, y0, x1, y1 = box
    for r in rects:
        a0, b0, a1, b1 = box_of(r)
        a0, b0, a1, b1 = max(a0, x0), max(b0, y0), min(a1, x1), min(b1, y1)
        if a1 > a0 and b1 > b0:
            if isinstance(r, Poly):
                np.copyto(dst[b0:b1, a0:a1], src[b0 - y0:b1 - y0, a0 - x0:a1 - x0], where=poly_mask(r, (a0, b0, a1, b1))[..., None])
            else:
                dst[b0:b1, a0:a1] = src[b0 - y0:b1 - y0, a0 - x0:a1 - x0]


def shift_bgr(patch: np.ndarray, mean: np.ndarray, d: np.ndarray) -> np.ndarray:
    """补丁整体加一个 Lab 平移 d 的近似：在补丁均色 mean（BGR，0–1）处把 d 换成 BGR 偏移，每个像素加同一个偏移。
    逐像素转 Lab 再转回要 5 ms 一块（1080p 三行），这样不到 1 ms；偏移只在均色处准，离均色远的像素有偏差。"""
    lab = cv2.cvtColor(mean.reshape(1, 1, 3), cv2.COLOR_BGR2LAB)
    bgr = cv2.cvtColor(lab + d.astype(np.float32).reshape(1, 1, 3), cv2.COLOR_LAB2BGR)
    off = np.round((bgr.reshape(3) - mean) * 255).astype(np.int16)
    if not off.any():
        return patch
    return cv2.add(patch, (*off.tolist(), 0), dtype=cv2.CV_8U)


# ---- 修补器 ----

@dataclass
class Held:
    box: tuple
    patch: np.ndarray                       # 补好的外接矩形（BGR）
    sig: tuple
    mean: np.ndarray                        # 补丁的 BGR 均色（float32，0–1），沿用时校色的基点
    ref: np.ndarray                         # 到期时判静止的参照：重补那一帧外接矩形里的原图（BGR）；露字的底板判静止时换成那一刻的
    rmask: np.ndarray                       # 同一范围里哪些像素在底板矩形里
    org: np.ndarray                         # 源头那一帧：最初整块推理用的整帧（引用；接着用时继承）
    orects: list                            # 源头那一帧的底板矩形
    cur: np.ndarray                         # 上一次贴出去的补丁（校过色、渐变前）；接着用时从它裁
    age: int = 0
    prev: np.ndarray | None = None          # 渐变：重补前最后显示的那块，从它渐变到新补丁
    fade_left: int = 0
    carried: bool = False                   # 接着用来的（到期时底板内部变了，先看周围和源头那一帧比变没变）


@dataclass
class Inpainter:
    cfg: Cfg
    sess: object
    fps: float
    backend: str = "trt"
    fallback: object = None                 # 出 NaN 时重算用的会话（trt：fp32 引擎；coreml：CPU EP），用到才建
    held: list[Held] = field(default_factory=list)
    stats: dict = field(default_factory=lambda: {"frames": 0, "groups": 0, "reused": 0, "still": 0, "tiles": 0, "nan_tiles": 0, "run_s": 0.0,
                                                         "carried": 0, "carried_incr": 0, "carry_seam_redo": 0,
                                                         "carry_reveal": 0, "carry_still": 0})
    keeps: tuple = field(default_factory=lambda: ([], {}))   # (这一帧的底板矩形, ctx_sig 按组缓存的"掩码外"格)
    reveal: dict = field(default_factory=dict)              # 底板矩形 -> (这一刻要抹的部分落在它里面的几段, 最后一次变的帧号)

    def __post_init__(self):
        n = lambda sec: round(sec * self.fps)
        self.n_age, self.n_fade = max(1, n(self.cfg.max_age_s)), n(self.cfg.fade_s)

    def __call__(self, img: np.ndarray, rects: list, shown: list) -> np.ndarray:
        """rects：在屏的整块底板（分组、推理、沿用都按它）；shown：这一刻要抹掉的部分，只贴它。返回新图，img 不动。"""
        h, w = img.shape[:2]
        if h == REF_H or not rects:
            return self.at_ref(img, rects, shown)
        k = REF_H / h                                                        # 别的高度：整帧换到等效 1080p 修补，再换回来只贴要抹的部分
        sw = round(w * k)

        def up(r):
            if isinstance(r, Poly):
                return Poly(tuple((round(x * k), round(y * k)) for x, y in r.pts))
            return (max(0, int(r[0] * k)), max(0, int(r[1] * k)), min(sw, -int(-r[2] * k)), min(REF_H, -int(-r[3] * k)))
        big = cv2.resize(img, (sw, REF_H), interpolation=cv2.INTER_AREA if k < 1 else cv2.INTER_CUBIC)
        fixed = cv2.resize(self.at_ref(big, [up(r) for r in rects], [up(r) for r in shown]), (w, h),
                           interpolation=cv2.INTER_AREA if k > 1 else cv2.INTER_CUBIC)
        out = img.copy()
        paste(out, fixed, (0, 0, w, h), shown)
        return out

    def at_ref(self, img: np.ndarray, rects: list, shown: list) -> np.ndarray:
        c, out = self.cfg, img.copy()
        h, w = img.shape[:2]
        self.stats["frames"] += 1
        if not rects:
            self.held, self.reveal = [], {}
            return out
        def clamp(rs):              # 整块出画的不要：负的终点会让切片标上一大片；多边形按外接矩形判，顶点不动（填的时候裁）
            out = []
            for r in rs:
                b = box_of(r)
                c = (max(0, b[0]), max(0, b[1]), min(w, b[2]), min(h, b[3]))
                if c[2] > c[0] and c[3] > c[1]:
                    out.append(r if isinstance(r, Poly) else c)
            return out
        rects, shown = clamp(rects), clamp(shown)
        if not rects:
            self.held, self.reveal = [], {}
            return out
        self.track_reveal(rects, shown)
        mask = np.zeros((h, w), bool)
        for r in rects:
            fill(mask, r)
        if self.keeps[0] != rects:
            self.keeps = (rects, {})
        todo, keep = [], []
        boxes = [b for b in ((max(0, b[0]), max(0, b[1]), min(w, b[2]), min(h, b[3])) for b in groups(rects, (c.win[0] - CTX_MIN) * c.scale))
                 if b[2] > b[0] and b[3] > b[1]]
        for box in boxes:
            old = next((x for x in self.held if x.box == box), None)
            if not any(min(r[2], box[2]) > max(r[0], box[0]) and min(r[3], box[3]) > max(r[1], box[1]) for r in map(box_of, shown)):
                if old is not None:                                           # 这一组还一个字都没打出来：不补，留着旧补丁
                    keep.append(old)
                continue
            self.stats["groups"] += 1
            sig = ctx_sig(img, box, mask, self.keeps[1])
            how = self.verdict(old, sig, img, mask) if old is not None else "new"
            if how == "age" and old.carried and self.outside_same(old, box, img, mask):   # 接着用来的补丁：周围没变就不为底板里出字重补
                how = "still"
                old.ref = img[box[1]:box[3], box[0]:box[2]].copy()
                self.stats["carry_still"] += 1
            if how in ("keep", "still"):
                self.stats["reused"] += 1
                if how == "still":
                    self.stats["still"] += 1
                old.age = 0 if how == "still" else old.age + 1
                keep.append(old)
                old.cur = self.corrected(old, sig)
                paste(out, self.shown_patch(old, old.cur), box, shown)
            elif (old is None or how == "mask") and (hd := self.carry(box, boxes, sig, img, mask, rects, old)) is not None:
                keep.append(hd)
                paste(out, self.shown_patch(hd, hd.patch), box, shown)
            else:
                prev = self.corrected(old, sig) if old is not None and self.n_fade else None
                if prev is not None and old.fade_left:                        # 上一段渐变还没走完：从正在显示的那一帧接着变
                    prev = self.shown_patch(old, prev)
                todo.append((box, sig, prev))
        if todo:
            for (box, sig, prev), p in zip(todo, self.infer(img, mask, [b for b, *_ in todo])):
                x0, y0, x1, y1 = box
                hd = Held(box, p, sig, p.reshape(-1, 3).mean(axis=0, dtype=np.float32) / 255,
                          img[y0:y1, x0:x1].copy(), mask[y0:y1, x0:x1].copy(), img, rects, p,
                          prev=prev, fade_left=self.n_fade if prev is not None else 0)
                paste(out, self.shown_patch(hd, p), box, shown)
                keep.append(hd)
        self.held = keep
        return out

    def carry(self, box, boxes: list, sig, img: np.ndarray, mask: np.ndarray, rects: list, old: Held | None) -> Held | None:
        """试接着用上一块补丁（见模块说明）；返回这一组新的 Held（补丁就是要贴的），接不上返回 None（照现行整块重补）。
        上一块（`old`，或从上一帧手里找的那块）不改。"""
        if old is not None:
            par = old
        else:
            cand = [x for x in self.held if x.box not in boxes and (ov := overlap(x.box, box)) is not None
                    and (part(x.rmask, x.box, ov) & part(mask, (0, 0, *mask.shape[::-1]), ov)).any()]
            if len(cand) != 1:
                return None
            par = cand[0]
        x0, y0, x1, y1 = box
        ov = overlap(par.box, box)
        if ov is None:
            return None
        pm = np.zeros((y1 - y0, x1 - x0), bool)                         # 上一块的底板（这组外接矩形里的部分）
        part(pm, box, ov)[:] = part(par.rmask, par.box, ov)
        nm = mask[y0:y1, x0:x1]
        held = pm & nm
        new = nm & ~pm
        if not held.any() or (new.any() and solid(new) < CARRY_SOLID):
            return None
        if not self.outside_same(par, box, img, mask):
            return None
        cur = np.zeros_like(img[y0:y1, x0:x1])
        part(cur, box, ov)[:] = part(par.cur, par.box, ov)
        p = img[y0:y1, x0:x1].copy()
        p[pm] = cur[pm]
        if new.any():
            src, m = img.copy(), mask.copy()
            src[y0:y1, x0:x1][held] = cur[held]                             # 观众看到的：保留部分是上一块，新增部分要补
            m[y0:y1, x0:x1][held] = False
            nb = bbox(new)
            e = 2 * self.cfg.scale                                      # 在外接矩形里外扩一点再推理：放大回来时新增部分的边不和没推理的像素插值（外接矩形的边照整块重补）
            ib = (max(x0, x0 + nb[0] - e), max(y0, y0 + nb[1] - e), min(x1, x0 + nb[2] + e), min(y1, y0 + nb[3] + e))
            nb = (x0 + nb[0], y0 + nb[1], x0 + nb[2], y0 + nb[3])
            inc = part(self.infer(src, m, [ib])[0], ib, nb)
            part(p, box, nb)[part(new, box, nb)] = inc[part(new, box, nb)]
            if seam(p, held, new) > CARRY_SEAM:
                self.stats["carry_seam_redo"] += 1
                return None
        if reveal_seam(p, box, nm, img, mask, par.box, par.rmask) > CARRY_SEAM:   # 旧底板收起、露出来的原图和补丁接不上
            self.stats["carry_reveal"] += 1
            return None
        self.stats["carried_incr" if new.any() else "carried"] += 1
        prev, fade = None, 0
        if par.fade_left and par.prev is not None:                         # 上一块正在渐变：重叠的部分接着变，新增部分不变
            pv = np.zeros_like(cur)
            part(pv, box, ov)[:] = part(par.prev, par.box, ov)
            prev, fade = p.copy(), par.fade_left
            prev[pm] = pv[pm]
        return Held(box, p, sig, p.reshape(-1, 3).mean(axis=0, dtype=np.float32) / 255, img[y0:y1, x0:x1].copy(), nm.copy(),
                    par.org, par.orects, p, prev=prev, fade_left=fade, carried=True)

    def outside_same(self, par: Held, box, img: np.ndarray, mask: np.ndarray) -> bool:
        """par 和这组外接矩形的并外扩 CARRY_CTX_PX、去掉 par 源头那一帧和这一帧的底板矩形，这一帧和源头那一帧比没变（`bg_same`）。"""
        if par.org.shape != img.shape:
            return False
        h, w = mask.shape
        u = (min(par.box[0], box[0]), min(par.box[1], box[1]), max(par.box[2], box[2]), max(par.box[3], box[3]))
        r = (max(0, u[0] - CARRY_CTX_PX), max(0, u[1] - CARRY_CTX_PX), min(w, u[2] + CARRY_CTX_PX), min(h, u[3] + CARRY_CTX_PX))
        valid = ~part(mask, (0, 0, w, h), r)
        for q in par.orects:
            if (o := overlap(box_of(q), r)) is not None:
                part(valid, r, o)[:] = False
        return bool(valid.any()) and bg_same(part(img, (0, 0, w, h), r), part(par.org, (0, 0, w, h), r), valid, self.cfg.diff_thr)

    def track_reveal(self, rects: list, shown: list) -> None:
        """记每块底板里要抹的部分最后一次变的帧号（第一次出现不算变）。"""
        now, last = self.stats["frames"], self.reveal
        cur = {}
        for key in rects:
            r = box_of(key)
            part = tuple((max(q[0], r[0]), max(q[1], r[1]), min(q[2], r[2]), min(q[3], r[3])) for q in map(box_of, shown)
                         if min(q[2], r[2]) > max(q[0], r[0]) and min(q[3], r[3]) > max(q[1], r[1]))
            old = last.get(key)
            cur[key] = (part, now if old is not None and old[0] != part else (old[1] if old is not None else -1 << 30))
        self.reveal = cur

    def corrected(self, old: Held, sig) -> np.ndarray:
        """沿用的补丁按上下文一圈的 Lab 均色差整体校色。"""
        k = sig[1] & old.sig[1]
        if k.any():
            d = (sig[0][k] - old.sig[0][k]).mean(axis=0)                      # Lab 均色差 → 补丁均色处换成 BGR 的整体平移
            return shift_bgr(old.patch, old.mean, d)
        return old.patch

    def shown_patch(self, hd: Held, patch: np.ndarray) -> np.ndarray:
        """渐变中就和重补前那块按帧混合（渐变 n 帧时第 1 帧新的占 1/(n+1)，n 帧后全是新的），并走一帧。"""
        if not hd.fade_left or hd.prev is None:
            return patch
        a = 1 - hd.fade_left / (self.n_fade + 1)
        hd.fade_left -= 1
        return cv2.addWeighted(hd.prev, 1 - a, patch, a, 0)

    def verdict(self, old: Held, sig, img: np.ndarray, mask: np.ndarray) -> str:
        """这一帧这一组怎么办：keep（上下文没变，沿用）| still（到期了，但底板内部和上次重补那一帧比没明显变化，沿用）|
        mask（到期了，组里某块底板变了大小：先试接着用）| age（到期了，底板内部明显变了：重补）| new（上下文超门：重补）。"""
        k = sig[1] & old.sig[1]
        if not k.any() or float(np.linalg.norm(sig[0][k] - old.sig[0][k], axis=1).mean()) > self.cfg.diff_thr:
            return "new"
        if old.age + 1 < self.n_age:
            return "keep"
        x0, y0, x1, y1 = old.box
        m = mask[y0:y1, x0:x1]
        if not np.array_equal(m, old.rmask):                                  # 组里某块底板变了大小：先试接着用，不行再重补
            return "mask"
        skip = np.zeros_like(m)                                               # 正在露字的底板：整块不比
        for key, (_, f) in self.reveal.items():
            r = box_of(key)
            if self.stats["frames"] - f <= REVEAL_HOLD * self.n_age and r[2] > x0 and r[0] < x1 and r[3] > y0 and r[1] < y1:
                skip[max(r[1], y0) - y0:min(r[3], y1) - y0, max(r[0], x0) - x0:min(r[2], x1) - x0] = True
        moved = dmax(img[y0:y1, x0:x1], old.ref) > STILL_DIFF
        if np.count_nonzero(moved & m & ~skip) > STILL_SHARE * np.count_nonzero(m):
            return "age"
        if skip.any():                                                        # 字已经出来了：这几块的参照换成这一刻的
            old.ref[skip] = img[y0:y1, x0:x1][skip]
        return "still"

    def run(self, imgs: np.ndarray, masks: np.ndarray) -> np.ndarray:
        """推理一窗；出了 NaN 的窗都计数（`nan_tiles`），TensorRT fp16 的用 fp32 重算、CoreML 的用 CPU EP 重算
        （重算的会话用到才建，建会话不算进推理时间）。"""
        t0 = time.perf_counter()
        r = self.sess.run(None, {"image": imgs, "mask": masks})[0]
        dt = time.perf_counter() - t0
        bad = bool(np.isnan(r).any())
        self.stats["nan_tiles"] += bad
        if bad and self.backend in ("trt", "coreml"):
            if self.fallback is None:
                if self.backend == "trt":
                    print("[阶段 5] fp16 推理出了 NaN，建 fp32 会话重算这样的窗", file=sys.stderr, flush=True)
                    self.fallback = session(self.cfg, "trt", "fp32")
                else:
                    print("[阶段 5] CoreML 推理出了 NaN，建 CPU EP（fp32）会话重算这样的窗", file=sys.stderr, flush=True)
                    self.fallback = coreml_factory(self.cfg).cpu_session("lama")
            t0 = time.perf_counter()
            r = self.fallback.run(None, {"image": imgs, "mask": masks})[0]
            dt += time.perf_counter() - t0
        self.stats["run_s"] += dt
        self.stats["tiles"] += 1
        return r

    def infer(self, img: np.ndarray, mask: np.ndarray, boxes: list) -> list[np.ndarray]:
        """补这几组，按组返回外接矩形大小的补丁（BGR）。"""
        f = self.cfg.scale
        h0, w0 = img.shape[:2]
        if h0 % f or w0 % f:                                                  # 补到能整除，最右 / 最下几列也有结果
            img = cv2.copyMakeBorder(img, 0, -h0 % f, 0, -w0 % f, cv2.BORDER_REFLECT)
            mask = np.pad(mask, ((0, -h0 % f), (0, -w0 % f)), mode="symmetric")
        h, w = img.shape[:2]
        if f > 1:
            sw, sh = w // f, h // f
            small = cv2.resize(img, (sw, sh), interpolation=cv2.INTER_AREA)
            smask = cv2.resize(mask.view(np.uint8) * np.uint8(255), (sw, sh), interpolation=cv2.INTER_AREA) > 0   # 整数倍：块里有一个就算
        else:
            sw, sh, small, smask = w, h, img, mask
        TH, TW = self.cfg.win
        ph, pw = max(0, TH - sh), max(0, TW - sw)
        if ph or pw:                                                          # 缩小后不足一个窗：镜像补齐，镜像出来的字也遮掉
            small = cv2.copyMakeBorder(small, 0, ph, 0, pw, cv2.BORDER_REFLECT)
            smask = np.pad(smask, ((0, ph), (0, pw)), mode="symmetric")
        H, W = small.shape[:2]
        res = small.copy()
        imgs = np.zeros((1, 3, TH, TW), np.float32)
        masks = np.zeros((1, 1, TH, TW), np.float32)
        for x0, y0, x1, y1 in boxes:
            a0, b0, a1, b1 = x0 // f, y0 // f, -(-x1 // f), -(-y1 // f)
            for wy, vlo, vhi in windows(b0, min(H, b1), H, TH):
                for wx, lo, hi in windows(a0, min(W, a1), W, TW):
                    t = small[wy:wy + TH, wx:wx + TW]
                    for ch in range(3):                                       # 按通道写，比整块 transpose 快约 3 倍
                        np.divide(t[..., 2 - ch], np.float32(255), out=imgs[0, ch], dtype=np.float32)
                    masks[0, 0] = smask[wy:wy + TH, wx:wx + TW]
                    r = self.run(imgs, masks)[0]                              # 只转要写回的那一条
                    res[vlo:vhi, lo:hi] = r[::-1, vlo - wy:vhi - wy, lo - wx:hi - wx].clip(0, 255).astype(np.uint8).transpose(1, 2, 0)
        res = res[:sh, :sw]
        out = []
        for x0, y0, x1, y1 in boxes:
            if f > 1:                                                         # 只放大这一组附近，裁出外接矩形
                a0, b0, a1, b1 = max(0, x0 // f - 2), max(0, y0 // f - 2), min(sw, -(-x1 // f) + 2), min(sh, -(-y1 // f) + 2)
                up = cv2.resize(res[b0:b1, a0:a1], ((a1 - a0) * f, (b1 - b0) * f), interpolation=cv2.INTER_LINEAR)
                out.append(up[y0 - b0 * f:y1 - b0 * f, x0 - a0 * f:x1 - a0 * f].copy())
            else:
                out.append(res[y0:y1, x0:x1].copy())
        return out
