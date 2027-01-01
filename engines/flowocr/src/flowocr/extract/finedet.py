"""小字补检（`run_ocr2 --small-text`，smalltext 计划）：粗检之外再按原分辨率切块检测一遍，和粗检的框合并。

粗检是现行的整帧检测（`FastDet`，长边缩到 960）：1080p 上缩一半，行高 10–12 px 的字缩完只剩 5–6 px，检测器整行或半行漏掉。
细检把帧切成几个窗口、每个窗口按（接近）原分辨率单独送 det，再和粗检的框按规则合并。`FineDet` 包住粗检的 `FastDet`、接口照它
（`predict` / `predict_batch` / `infer_batch` / `post_batch`），`det_stream` 不改；`--region-crop` 时嵌套成 `CroppedDet(FineDet(FastDet))`。

一帧的流程（`FineDet._finish`）：粗检后处理 -> 选窗口（`on` 全选；`auto` 按粗检的证据 E1 / E2 和滞回，`Trigger`）
-> 整窗都是 `regions.FILL` 的跳过 -> 查切块缓存（`changed`）-> 没命中的窗口跨帧拼批细检（每批不超过 `--det-batch`）
-> 拼缝（`stitch`）-> 和粗检合并（`merge`）-> 交出每帧的框。细检来的框是 `FinePoly`（轴对齐矩形四角），obs 行上带 `"det": "fine"`。

门槛都是本模块的常数（`THRESHOLD_NAMES`）。**改了任何一个、或改了别的会改补检产出的地方，就升 `ocr_args.SMALL_TEXT_REV`**：
它在不是 off 时进 `config`，旧的补检产物因此判重建；守卫里有一张"版本串 → 常数哈希"的表，常数变了、版本串没升就失败。
"""
from __future__ import annotations

import hashlib
import json
import math
import time
from dataclasses import dataclass

import cv2
import numpy as np

from flowocr.extract import timeline as _tl
from flowocr.extract.fast_det import FastDet
from flowocr.extract.ocr_args import SMALL_TEXT_MODES, SMALL_TEXT_REV
from flowocr.extract.regions import FILL

OFF, AUTO, ON = SMALL_TEXT_MODES

# -- 门槛（依据见 defaults-log.md 1.89） ------------------------------------------------
WIN_FINE = (960, 540)
"""细检尺度上一个窗口的基准长边 / 短边：横屏窗口数 `n_x = ⌈W·s_f / 960⌉`、`n_y = ⌈H·s_f / 540⌉`，竖屏（H > W）两维对调
（1080×1920 切 2×2，不切成 2×4）。"""
WIN_OVERLAP = (64, 32)
"""细检尺度上相邻窗口横向 / 纵向的重叠（像素）：跨缝的行靠拼缝拼回。"""
SMALL_H = 8
"""小框：粗检尺度上的框高 `h_c ≤ 8 px`。"""
FINE_MIN_H = 4
"""细检框按粗检尺度算的框高不到它（细检尺度 8 px，1080p 上原图 8 px）的丢掉：quick 集上这么矮的细检框多是纹理乱码
（鸣潮菜单底部一条 7 px 的花纹读成 `GOOGOUDBG`，被建轨挑成主轨），GTFO 文档面板上的真小字最矮 8 px。"""
FINE_MAX_H = 16
"""细检只交小字：细检框按粗检尺度算的框高超过它（1080p 上原图 32 px）的丢掉，大字归粗检。quick 集上细检交出的高框
（原图 ≥ 48 px）大多是单字乱码（'人'、'甲'、整窗大小的框），GTFO 文档面板上没有一个；粗检漏的大字下一帧粗检自己会接住。"""
CONTAIN = 0.5
""""落在里面"：A 与 B 的交集占 A 面积的比例到这个数。"""
COVER = 0.8
"""换掉粗检框的条件：细检框横向的并集盖住粗检框宽度的比例。"""
SAME_LINE = 0.6
"""拼缝时两段算同一行：纵向重叠占较矮那段高度的比例。"""
STACK_H = 0.6
"""粗检大框粘着几行小字：每个细检框的高度都不到大框的这个比例。"""
E1_MIN = 3
"""auto 的证据 E1：窗口里粗检小框的个数到这个数就触发。1 太松：常驻 HUD 的一两个小框让普通游戏画面每取样点多 1–2 张细检
（quick 集 rev 1 实测）；3 在 quick 六段上每取样点 ≤ 0.08 次，GTFO 文档面板上照样几乎全触发。"""
E2_MIN = 2000
"""auto 的证据 E2：窗口里粗检概率图上 `> thresh`、又不在任何输出框里、所在连通块不高于 `FINE_MAX_H` 的像素数（det 尺度）到这个数就触发。100 太松（普通游戏画面
半数取样点过门）；2000 只剩漏了整片小字的窗口（GTFO 文档面板 p90 约 2300），视觉小说带子那段（yuka-f1）也只剩 7%。"""
CACHE_DIFF = 16
"""切块缓存：半分辨率灰度逐像素差大于它算变了的像素。"""
CACHE_CC = 6
"""切块缓存：变了的像素连成的块（8 连通）到这么大（像素）才算窗口变了。"""
CACHE_REFRESH_SEC = 16.0
"""切块缓存：离上次细检超过这么多秒强制重算一次（按采样间隔折成取样点数）。"""
HOLD_SEC = 1.0
"""auto 的滞回：一个窗口触发后，之后这么多秒（折成取样点数）即使证据消失也照样细检。"""

THRESHOLD_NAMES = ("WIN_FINE", "WIN_OVERLAP", "SMALL_H", "FINE_MIN_H", "FINE_MAX_H", "CONTAIN", "COVER", "SAME_LINE", "STACK_H",
                   "E1_MIN", "E2_MIN", "CACHE_DIFF", "CACHE_CC", "CACHE_REFRESH_SEC", "HOLD_SEC")
"""进版本串哈希的常数名（守卫按它们当前的值算哈希）。"""

CAUSES = ("E1", "E2", "hold", "on")
"""细检窗口的触发原因（按优先级归一个：E1 先于 E2，E2 先于滞回；`on` 档全是 on）。"""


def thresholds() -> dict:
    """当前门槛常数的值（探针临时覆盖模块属性也算在内）。"""
    g = globals()
    return {k: (list(g[k]) if isinstance(g[k], tuple) else g[k]) for k in THRESHOLD_NAMES}


def thresholds_hash() -> str:
    return hashlib.sha256(json.dumps(thresholds(), sort_keys=True).encode()).hexdigest()[:16]


class FinePoly(np.ndarray):
    """细检来的框（轴对齐矩形的四角，`[4, 2]`）。只是 ndarray 加一个类属性 `DET`：写 obs 行的两处（`run_ocr2`、`reuse_v2`）
    经 `reuse_v2.det_fields` 见到它就写 `"det": "fine"`（按属性取、不 import 本模块）；别的地方照普通多边形用（平移、取外接矩形都保留这个类型）。
    它的检测分数（obs 的 `det_score`）是细检那一遍的：拼缝并成一个框时取各段的最大，换掉粗检框时用细检框自己的（`_merge`）。"""
    DET = "fine"


def rect_poly(b) -> FinePoly:
    x0, y0, x1, y1 = (int(v) for v in b[:4])
    return np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], np.int16).view(FinePoly)


def poly_boxes(polys) -> np.ndarray:
    """多边形 -> `[k, 4]` 外接矩形（x0, y0, x1, y1），口径同 `run_ocr2.poly_to_box`（整数坐标的 min / max）。"""
    if len(polys) == 0:
        return np.zeros((0, 4), np.int32)
    a = np.stack([np.asarray(p, np.int32).reshape(-1, 2) for p in polys]) if not isinstance(polys, np.ndarray) \
        else np.asarray(polys, np.int32).reshape(len(polys), -1, 2)
    return np.concatenate([a.min(1), a.max(1)], axis=1)


# -- 窗口几何 ---------------------------------------------------------------------

@dataclass(frozen=True)
class Grid:
    """一种帧尺寸上的窗口切分。`wins` 按行优先：下标 `r * nx + c`，坐标是原图上的 `(x0, y0, x1, y1)`。"""
    h: int
    w: int
    s_c: float
    s_f: float
    nx: int
    ny: int
    wins: tuple

    def rc(self, k: int) -> tuple[int, int]:
        return divmod(k, self.nx)


def coarse_scale(coarse: FastDet, h: int, w: int) -> float:
    """粗检尺度 `s_c`：长边那一维 det 输入 / 原图（1080p 是 0.5，4K 是 0.25，720p 是 0.75；对齐到 32 之后的，框高按它折）。"""
    rh, rw, _, _ = coarse._resize_shape(h, w)
    return rw / w if w >= h else rh / h


def grid_for(coarse: FastDet, h: int, w: int) -> Grid | None:
    """细检尺度 `s_f = min(1, 2·s_c)`，窗口数按 `WIN_FINE`（竖屏对调），原图上均分、细检尺度上相邻窗口重叠 `WIN_OVERLAP`。
    粗检本来就不缩小（长边 ≤ 960，或裁出来的图已经在原分辨率上检）返回 None：细检是空操作。按对齐到 32 **之前**的缩放比判：
    720 宽对齐后是 704，`s_c` = 0.978 < 1，按它判会在几乎同一尺度上把整帧再检一遍。"""
    if coarse._ratio(h, w) >= 1.0:
        return None
    s_c = coarse_scale(coarse, h, w)
    s_f = min(1.0, 2.0 * s_c)
    if s_f <= s_c + 1e-9:
        return None
    wf, hf = WIN_FINE if w >= h else WIN_FINE[::-1]
    nx = max(1, math.ceil(w * s_f / wf - 1e-9))
    ny = max(1, math.ceil(h * s_f / hf - 1e-9))

    def axis(n: int, length: int, ov: int) -> list[tuple[int, int]]:
        if n == 1:
            return [(0, length)]
        size = min(length, int(round((length * s_f + (n - 1) * ov) / n / s_f)))
        return [(int(round(k * (length - size) / (n - 1))), int(round(k * (length - size) / (n - 1))) + size) for k in range(n)]

    xs, ys = axis(nx, w, WIN_OVERLAP[0]), axis(ny, h, WIN_OVERLAP[1])
    return Grid(h, w, s_c, s_f, nx, ny, tuple((x0, y0, x1, y1) for y0, y1 in ys for x0, x1 in xs))


# -- auto 的证据与滞回 -----------------------------------------------------------------

def evidence(grid: Grid, cboxes: np.ndarray, small: np.ndarray, polys, prob: np.ndarray, shape, thresh: float,
             need_e2: bool = True) -> tuple[np.ndarray, np.ndarray]:
    """每个窗口的 (E1, E2)。E1：中心落在窗口里的粗检小框个数。E2：粗检概率图上 `> thresh`、扣掉所有输出框（det 尺度上填满）、
    再扣掉高于 `FINE_MAX_H` 的连通块之后落在窗口里的像素数。E1 已经够触发的窗口不算 E2（`need_e2=False` 时都不算，返回全 0）；整图过门的像素不到 `E2_MIN` 时
    也不算、返回 0，涂框之后、扣掉高块之后各再查一次（哪个窗口都到不了门槛，触发上等价；要采 E2 原始分布的探针得先把这几条早退绕开）。"""
    n = len(grid.wins)
    wa = np.asarray(grid.wins, np.float64)
    e1 = np.zeros(n, np.int64)
    if len(cboxes) and small.any():
        cx = (cboxes[small, 0] + cboxes[small, 2]) / 2.0
        cy = (cboxes[small, 1] + cboxes[small, 3]) / 2.0
        inside = ((wa[:, 0:1] <= cx) & (cx < wa[:, 2:3]) & (wa[:, 1:2] <= cy) & (cy < wa[:, 3:4]))
        e1 = inside.sum(1)
    e2 = np.zeros(n, np.int64)
    todo = [k for k in range(n) if e1[k] < E1_MIN] if need_e2 else []
    if not todo:
        return e1, e2
    # 每个取样点都要算（普通素材上 auto 的固定成本几乎全在这里）：输出框直接在过门的位图上涂 0、按窗口 countNonZero，
    # 不另建覆盖图、不做整图的与 / 非；框一次换算到 det 尺度（同 `poly_boxes`，框都是同形状的四点）。
    # 1080p、40 个框每取样点约 1.0 -> 0.2 ms，结果逐个相同
    rest = (prob > thresh).view(np.uint8)
    if cv2.countNonZero(rest) < E2_MIN:          # 涂框只会更少：整图过门的都不到门槛，哪个窗口也到不了
        return e1, e2
    rh, rw = float(shape[2]), float(shape[3])
    if len(polys):
        pts = np.round(np.asarray(polys, np.float64).reshape(len(polys), -1, 2) * (rw, rh)).astype(np.int32)
        cv2.fillPoly(rest, list(pts), 0)
        if cv2.countNonZero(rest) < E2_MIN:      # 普通字幕帧多停在这里：过门的几乎都在框里，不必算连通块
            return e1, e2
    # 只数高 ≤ FINE_MAX_H 的残留块（8 连通、det 尺度）：更高的是粗检没出框的大字（视觉小说的花体名牌）或纹理（烟雾、地图），
    # 细检就算找到也按规则 0 归粗检、丢掉，为它触发是白跑。quick 集细检窗口 156 -> 83，GTFO 文档面板的小字残留块都 ≤ 10 px（rev 5）
    _, lab, cs, _ = cv2.connectedComponentsWithStats(rest, connectivity=8)
    keep = cs[:, cv2.CC_STAT_HEIGHT] <= FINE_MAX_H
    keep[0] = False
    if int(cs[keep, cv2.CC_STAT_AREA].sum()) < E2_MIN:   # 残留全在高块里（名牌那类帧）：哪个窗口也到不了门槛
        return e1, e2
    rest = keep.view(np.uint8)[lab]
    for k in todo:
        x0, y0, x1, y1 = grid.wins[k]
        e2[k] = cv2.countNonZero(rest[int(y0 * rh):int(math.ceil(y1 * rh)), int(x0 * rw):int(math.ceil(x1 * rw))])
    return e1, e2


class Trigger:
    """auto 的逐窗口触发与滞回。证据成立就触发（原因按 E1 > E2 归一个）并把滞回期重置成 `hold_n` 个取样点；
    证据不成立、还在滞回期里就照样触发（原因记 hold）。"""

    def __init__(self, n: int, hold_n: int) -> None:
        self.left, self.hold_n = [0] * n, hold_n

    def step(self, e1, e2) -> list[str | None]:
        out: list[str | None] = []
        for k in range(len(self.left)):
            if e1[k] >= E1_MIN or e2[k] >= E2_MIN:
                out.append("E1" if e1[k] >= E1_MIN else "E2")
                self.left[k] = self.hold_n
            elif self.left[k] > 0:
                out.append("hold")
                self.left[k] -= 1
            else:
                out.append(None)
        return out


# -- 切块缓存 -------------------------------------------------------------------------

_K3 = np.ones((3, 3), np.uint8)


def changed(cur: np.ndarray, ref: np.ndarray) -> bool:
    """窗口的半分辨率灰度和缓存时那张比：逐像素差 > `CACHE_DIFF` 的像素里有没有 ≥ `CACHE_CC` 像素的 8 连通块。
    快路（结果相同）：3×3 腐蚀（窗外按 0 算，否则角上 2×2 的块也会剩下）后还有剩的，就有一整块 3×3（9 px ≥ `CACHE_CC`）连着，
    画面在动时多半这一步就答了，不建连通块表。"""
    if cur.shape != ref.shape:
        return True
    m = (cv2.absdiff(cur, ref) > CACHE_DIFF).view(np.uint8)
    if cv2.countNonZero(m) < CACHE_CC:
        return False
    if CACHE_CC <= 9 and cv2.countNonZero(cv2.erode(m, _K3, borderType=cv2.BORDER_CONSTANT, borderValue=0)):
        return True
    n, _, st, _ = cv2.connectedComponentsWithStats(m, connectivity=8)
    return n > 1 and int(st[1:, cv2.CC_STAT_AREA].max()) >= CACHE_CC


def _half_gray(img: np.ndarray, g: Grid, k: int) -> np.ndarray:
    """窗口 k 的半分辨率灰度（缓存比对用），等于整帧转灰、`INTER_AREA` 缩一半再切窗口：帧宽高都是偶数时只转这一块
    （缩一半的 `INTER_AREA` 是 2×2 求平均，按偶数边界切出来的块逐像素相同），帧宽高有奇数时照整帧那条路算
    （每个窗口各转一遍整帧；视频都是偶数尺寸，只有 `--region-crop` 裁出奇数尺寸时走到）。"""
    x0, y0, x1, y1 = g.wins[k]
    if g.w % 2 or g.h % 2:
        half = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (g.w // 2, g.h // 2), interpolation=cv2.INTER_AREA)
        return half[y0 // 2:y1 // 2, x0 // 2:x1 // 2].copy()
    a, b, c, d = x0 // 2, y0 // 2, x1 // 2, y1 // 2
    return cv2.resize(cv2.cvtColor(img[2 * b:2 * d, 2 * a:2 * c], cv2.COLOR_BGR2GRAY), (c - a, d - b), interpolation=cv2.INTER_AREA)


class _Entry:
    """一个窗口的缓存：上次细检时的半分辨率灰度、那次的取样点序号、细检出的框（`[m, 5]`：x0 y0 x1 y1 分数，原图坐标；推理回来才填）。"""
    __slots__ = ("gray", "seq", "boxes")

    def __init__(self, gray: np.ndarray, seq: int) -> None:
        self.gray, self.seq, self.boxes = gray, seq, None


# -- 拼缝与合并 -------------------------------------------------------------------------

def _inter(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """`[n, 4]` × `[m, 4]` -> 交集面积 `[n, m]`。"""
    ix = np.clip(np.minimum(a[:, None, 2], b[None, :, 2]) - np.maximum(a[:, None, 0], b[None, :, 0]), 0, None)
    iy = np.clip(np.minimum(a[:, None, 3], b[None, :, 3]) - np.maximum(a[:, None, 1], b[None, :, 1]), 0, None)
    return ix * iy


def _area(b: np.ndarray) -> np.ndarray:
    return np.maximum(1.0, (b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1]))


def stitch(boxes: np.ndarray, wid: np.ndarray, nx: int) -> tuple[np.ndarray, int, int]:
    """拼缝（合并规则 1）。`boxes` 是 `[n, 5]`（x0 y0 x1 y1 分数），`wid` 是各框所在窗口的下标。
    同一行在左右相邻窗口里的两段（纵向重叠 ≥ `SAME_LINE` × 较矮那段）、横向相接或重叠的，并成一个框（取外接矩形、分数取大）；
    重叠带里同一行检到两遍的也走这条（并出来就是那一段）。别的跨窗口重复（上下相邻、斜对角，或不算同一行的）按包含去重：
    一个落在另一个里 ≥ `CONTAIN` 的，留面积大的。同一行的两段**不**按包含去重：跨竖缝的行在一侧只伸出不到一个重叠宽时，
    那一段大半落在重叠带里、包含比过门，去重会把伸出去的那截丢掉。返回 (框, 去重丢掉的个数, 拼掉的个数)。"""
    n = len(boxes)
    if n < 2 or len(np.unique(wid)) < 2:
        return boxes, 0, 0
    b = boxes[:, :4].astype(np.float64)

    def pairs_of(b: np.ndarray, wid: np.ndarray) -> np.ndarray:
        r, c = wid // nx, wid % nx
        h = b[:, 3] - b[:, 1]
        vo = np.minimum(b[:, None, 3], b[None, :, 3]) - np.maximum(b[:, None, 1], b[None, :, 1])
        near = (r[:, None] == r[None, :]) & (np.abs(c[:, None] - c[None, :]) == 1)
        return near & (vo >= SAME_LINE * np.minimum(h[:, None], h[None, :]))

    inter = _inter(b, b)
    cont = inter / _area(b)[:, None]
    other = wid[:, None] != wid[None, :]
    dup = other & (np.maximum(cont, cont.T) >= CONTAIN) & ~pairs_of(b, wid)
    kept = np.zeros(n, bool)
    for i in np.argsort(-_area(b), kind="stable"):
        if not (dup[i] & kept).any():
            kept[i] = True
    n_dup = int(n - kept.sum())
    boxes, wid, b = boxes[kept], wid[kept], b[kept]
    n = len(boxes)
    touch = np.maximum(b[:, None, 0], b[None, :, 0]) <= np.minimum(b[:, None, 2], b[None, :, 2])
    pairs = np.argwhere(np.triu(pairs_of(b, wid) & touch, 1))
    if not len(pairs):
        return boxes, n_dup, 0
    parent = list(range(n))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i, j in pairs:
        a, z = find(int(i)), find(int(j))
        if a != z:
            parent[max(a, z)] = min(a, z)
    roots = np.array([find(i) for i in range(n)])
    out = []
    for g in dict.fromkeys(roots.tolist()):
        m = boxes[roots == g]
        out.append([m[:, 0].min(), m[:, 1].min(), m[:, 2].max(), m[:, 3].max(), m[:, 4].max()])
    return np.array(out, boxes.dtype), n_dup, int(n - len(out))


def _cover(cb, fb: np.ndarray) -> float:
    """细检框横向的并集盖住粗检框 `cb` 宽度的比例。"""
    lo, hi = float(cb[0]), float(cb[2])
    if hi <= lo:
        return 1.0
    segs = sorted((max(lo, float(x0)), min(hi, float(x1))) for x0, x1 in fb[:, [0, 2]] if min(hi, x1) > max(lo, x0))
    tot, cur_a, cur_b = 0.0, None, None
    for a, z in segs:
        if cur_b is None or a > cur_b:
            if cur_b is not None:
                tot += cur_b - cur_a
            cur_a, cur_b = a, z
        else:
            cur_b = max(cur_b, z)
    if cur_b is not None:
        tot += cur_b - cur_a
    return tot / (hi - lo)


def _rows(fb: np.ndarray) -> int:
    """细检框按纵向重叠（≥ 较矮那个的一半）聚成几行。"""
    rows: list[list[float]] = []
    for y0, y1 in sorted(fb[:, [1, 3]].tolist(), key=lambda v: (v[0] + v[1]) / 2):
        if rows and min(rows[-1][1], y1) - max(rows[-1][0], y0) >= 0.5 * min(rows[-1][1] - rows[-1][0], y1 - y0):
            rows[-1] = [min(rows[-1][0], y0), max(rows[-1][1], y1)]
        else:
            rows.append([y0, y1])
    return len(rows)


@dataclass
class MergePlan:
    """合并的结果：`out` 是输出的序列，每项 `("c", 粗检下标)` 或 `("f", 细检下标)`；其余是记账。"""
    out: list
    replaced: int = 0
    replaced_by: int = 0
    added: int = 0
    dropped: int = 0

    @property
    def changed(self) -> bool:
        return bool(self.replaced or self.added)


def merge(cb: np.ndarray, small: np.ndarray, fb: np.ndarray) -> MergePlan:
    """粗检框 `cb`（`[n, 4]`）和拼过缝的细检框 `fb`（`[m, ≥4]`）按合并规则 2–6 合并（规则 0 按高度筛在 `FineDet._infer`，规则 1 拼缝在 `stitch`）。

    关联（规则 2）：细检框 j 和粗检框 i 关联 = j 落在 i 里 ≥ `CONTAIN`，或 i 落在 j 里 ≥ `CONTAIN`（后一半接住"粗检只读出半行、
    细检找到整行"——细检框比粗检框大，不反过来算的话两个框都留着、同一行读两遍）。一个细检框只归关联最强的那个粗检框。
    - 粗检小框（`small`）：归它的细检框横向并集盖住它宽度 ≥ `COVER` -> 换成这些细检框；盖不到 -> 粗检框留着、这些细检框丢掉（规则 3）；
      没有细检框归它 -> 留着（规则 4），除非它整个落在一个被采用的细检框里（同一行被别的粗检小框换成了整行，留着就重复）。
    - 粗检大框：归它的细检框丢掉（规则 5），例外是它们聚成 ≥ 2 行、每个都矮于大框的 `STACK_H`、并集盖住宽度 ≥ `COVER`（粘行）-> 换。
    - 没归任何粗检框的细检框 -> 加进去（规则 6）。"""
    nc, nf = len(cb), len(fb)
    if nf == 0:
        return MergePlan([("c", i) for i in range(nc)])
    f4 = fb[:, :4].astype(np.float64)
    owner = np.full(nf, -1)
    if nc:
        c4 = cb[:, :4].astype(np.float64)
        inter = _inter(c4, f4)
        assoc = np.maximum(inter / _area(f4)[None, :], inter / _area(c4)[:, None])
        best = assoc.argmax(0)
        owner = np.where(assoc[best, np.arange(nf)] >= CONTAIN, best, -1)
    plan = MergePlan([])
    repl: dict[int, list[int]] = {}
    drop_c: set[int] = set()
    used = np.zeros(nf, bool)
    for i in range(nc):
        mine = np.flatnonzero(owner == i)
        if not len(mine):
            continue
        sub = f4[mine]
        cov = _cover(cb[i], sub)
        if small[i]:
            ok = cov >= COVER
        else:
            hc = float(cb[i, 3] - cb[i, 1])
            ok = len(mine) >= 2 and _rows(sub) >= 2 and bool(((sub[:, 3] - sub[:, 1]) < STACK_H * hc).all()) and cov >= COVER
        if ok:
            repl[i] = sorted(mine.tolist(), key=lambda j: (f4[j, 1], f4[j, 0]))
            used[mine] = True
        else:
            plan.dropped += len(mine)
    add = sorted(np.flatnonzero(owner < 0).tolist(), key=lambda j: (f4[j, 1], f4[j, 0]))
    if repl and nc:
        # 没细检框归它的粗检小框，整个落在一个被采用的细检框里：同一行已经换成细检的整行了，留着就重复
        u = f4[used]
        inside = _inter(c4, u) / _area(c4)[:, None]
        for i in range(nc):
            if small[i] and i not in repl and (owner == i).sum() == 0 and (inside[i] >= CONTAIN).any():
                drop_c.add(i)
    for i in range(nc):
        if i in repl:
            plan.out += [("f", j) for j in repl[i]]
            plan.replaced += 1
            plan.replaced_by += len(repl[i])
        elif i in drop_c:
            plan.replaced += 1
        else:
            plan.out.append(("c", i))
    plan.out += [("f", j) for j in add]
    plan.added = len(add)
    return plan


# -- FineDet ----------------------------------------------------------------------

class FineDet:
    """粗检 + 细检。`coarse` 是粗检的 `FastDet`；细检用**自己的 `FastDet` 实例**（spec、runner、后处理对象共用，预分配缓冲区各一份：
    `--det-lookahead 1` 时下一批粗检的前处理在辅助线程上跑，同一形状要是共用一个实例，两边会写同一块缓冲）。
    `batch`：细检一次最多拼几个窗口（`--det-batch`）。`interval_sec`：采样间隔，滞回和强制重算的秒数按它折成取样点数。
    ⚠ 要在 GPU 试推理（`run_ocr2.trial_infer`）之后再建：试推理那一帧不能进切块缓存。
    取样点按调用顺序数（`seq`）：整批检测关闭的批不调 det、也不进这里，那几个取样点不计（滞回和强制重算按进来的取样点数）。"""

    def __init__(self, coarse: FastDet, mode: str, batch: int, interval_sec: float) -> None:
        if mode not in (AUTO, ON):
            raise ValueError(f"FineDet 只在 {AUTO} / {ON} 时建（{OFF} 不建），拿到 {mode!r}")
        self.coarse, self.mode, self.batch, self.interval_sec = coarse, mode, max(1, int(batch)), float(interval_sec)
        self.fine = FastDet(coarse.spec, coarse.runner, coarse.post_op)
        self.spec = coarse.spec
        self.hold_n = max(1, int(round(HOLD_SEC / self.interval_sec)))
        self.refresh_n = max(1, int(round(CACHE_REFRESH_SEC / self.interval_sec)))
        self.seq = 0
        self._shape: tuple | None = None
        self.grid: Grid | None = None
        self.cache: list = []
        self.trigger: Trigger | None = None
        self.stats: dict = {"mode": mode, "rev": SMALL_TEXT_REV, "thresholds": thresholds(), "samples": 0, "hold_samples": self.hold_n,
                            "refresh_samples": self.refresh_n,
                            "triggered": dict.fromkeys(CAUSES, 0), "fine": 0, "cache_hit": 0, "fill_skip": 0, "refresh": 0, "cache_keep": 0,
                            "fine_calls": 0, "fine_boxes": 0,
                            "merge": {"replaced": 0, "replaced_by": 0, "added": 0, "dropped": 0, "stitched": 0, "deduped": 0, "too_tall": 0, "too_tiny": 0},
                            "sec": 0.0}

    # -- 接口（照 FastDet） --------------------------------------------------------
    def predict(self, img):
        polys, scores, prob = self.coarse.predict_full(img)
        return self._finish([img], [(polys, scores)], [prob])[0]

    def predict_batch(self, imgs: list) -> list[tuple]:
        return self.post_batch(self.infer_batch(imgs))

    def infer_batch(self, imgs: list) -> tuple:
        """粗检的前处理 + 推理，原样；帧本身随 state 带到后半（细检要裁窗口）。"""
        return (self.coarse.infer_batch(imgs), imgs)

    def post_batch(self, state: tuple) -> list[tuple]:
        st, imgs = state
        return self._finish(imgs, self.coarse.post_batch(st), FastDet.probs(st))

    # -- 细检 --------------------------------------------------------------------
    def _grid_of(self, h: int, w: int) -> Grid | None:
        """这种帧尺寸的窗口切分；尺寸变了就重切、清掉缓存和滞回。"""
        if self._shape != (h, w):
            self._shape = (h, w)
            self.grid = grid_for(self.coarse, h, w)
            n = len(self.grid.wins) if self.grid is not None else 0
            self.cache, self.trigger = [None] * n, Trigger(n, self.hold_n)
            g = self.grid
            if g is None:
                self.stats["grid"] = {"frame": [w, h], "skip": f"粗检缩放比（对齐前）{self.coarse._ratio(h, w):.3f} ≥ 1，细检是空操作"}
            else:
                x0, y0, x1, y1 = g.wins[0]
                self.stats["grid"] = {"frame": [w, h], "s_c": round(g.s_c, 4), "s_f": round(g.s_f, 4), "windows": [g.nx, g.ny],
                                      "win": [x1 - x0, y1 - y0], "det_in": list(self.fine._target_hw(y1 - y0, x1 - x0))}
        return self.grid

    def _causes(self, g: Grid, polys, cbox: np.ndarray, small: np.ndarray, prob) -> list:
        if self.mode == ON:
            return ["on"] * len(g.wins)
        e1, e2 = evidence(g, cbox, small, polys, prob[0], prob[1], self.coarse.thresh)
        return self.trigger.step(e1, e2)

    def _finish(self, imgs: list, coarse: list[tuple], probs: list[tuple]) -> list[tuple]:
        t0 = time.perf_counter()
        st = self.stats
        st["samples"] += len(imgs)
        plans: list = []
        jobs: list = []                     # (帧, 窗口, 缓存项)：没命中缓存、要细检的
        for img, (polys, _scores), prob in zip(imgs, coarse, probs):
            seq, self.seq = self.seq, self.seq + 1
            g = self._grid_of(*img.shape[:2])
            if g is None:
                plans.append(None)
                continue
            cbox = poly_boxes(polys)
            small = (cbox[:, 3] - cbox[:, 1]) * g.s_c <= SMALL_H
            causes = self._causes(g, polys, cbox, small, prob)
            done: dict = {}
            for k, cause in enumerate(causes):
                e = self.cache[k]
                if cause is None and (e is None or seq - e.seq > self.refresh_n
                                      or (e.boxes is not None and not len(e.boxes))):
                    continue                    # 没触发、没有可用的缓存（缓存里一个框都没有时照用也是原样）
                x0, y0, x1, y1 = g.wins[k]
                gw = _half_gray(img, g, k)
                if cause is None:
                    # auto 没触发、但这个窗口有没过期的缓存且画面没变：照用缓存的框，不推理。证据一帧有一帧没有时，
                    # 补出来的框不跟着一帧有一帧没有（滞回只管 1 s，这条管静止的窗口）；画面变了就不用，缓存不重算
                    if not changed(gw, e.gray):
                        st["cache_keep"] += 1
                        done[k] = e
                    continue
                st["triggered"][cause] += 1
                lo, hi = cv2.minMaxLoc(gw)[:2]
                if lo == hi == FILL and bool((img[y0:y1, x0:x1] == FILL).all()):
                    st["fill_skip"] += 1                # 整窗是范围外 / 检测关闭涂的灰：纯色里没有字
                    continue
                if e is not None:
                    if seq - e.seq > self.refresh_n:
                        st["refresh"] += 1
                    elif not changed(gw, e.gray):
                        st["cache_hit"] += 1
                        done[k] = e
                        continue
                e = self.cache[k] = _Entry(gw, seq)
                jobs.append((img, g.wins[k], g.s_c, e))
                done[k] = e
                st["fine"] += 1
            plans.append((g, cbox, small, done) if done else None)
        self._infer(jobs)
        out = []
        for (polys, scores), plan in zip(coarse, plans):
            out.append((polys, scores) if plan is None else self._merge(polys, scores, *plan))
        st["sec"] += time.perf_counter() - t0
        _tl.span("det_fine", t0)
        return out

    def _infer(self, jobs: list) -> None:
        """没命中缓存的窗口拼批细检（每批不超过 `batch`，跨帧拼；同一种帧尺寸的窗口形状相同）。框平移回原图，
        按高度筛（合并规则 0：按粗检尺度算高 `< FINE_MIN_H` 的多是纹理、`> FINE_MAX_H` 的归粗检），存进缓存项。"""
        m = self.stats["merge"]
        for i in range(0, len(jobs), self.batch):
            chunk = jobs[i:i + self.batch]
            res = self.fine.post_batch(self.fine.infer_batch([img[y0:y1, x0:x1] for img, (x0, y0, x1, y1), _, _ in chunk]))
            self.stats["fine_calls"] += 1
            for (_img, (x0, y0, _x1, _y1), s_c, e), (polys, scores) in zip(chunk, res):
                b = poly_boxes(polys).astype(np.float64)
                b += (x0, y0, x0, y0)
                b = np.concatenate([b, np.asarray(scores, np.float64).reshape(-1, 1)], axis=1) if len(b) else np.zeros((0, 5))
                hc = (b[:, 3] - b[:, 1]) * s_c
                tall, tiny = hc > FINE_MAX_H, hc < FINE_MIN_H
                m["too_tall"] += int(tall.sum())
                m["too_tiny"] += int(tiny.sum())
                e.boxes = b[~(tall | tiny)]

    def _merge(self, polys, scores, g: Grid, cbox: np.ndarray, small: np.ndarray, done: dict) -> tuple:
        parts = [(k, e.boxes) for k, e in done.items() if len(e.boxes)]
        if not parts:
            return polys, scores
        fb = np.concatenate([b for _, b in parts])
        wid = np.concatenate([np.full(len(b), k) for k, b in parts])
        fb, n_dup, n_st = stitch(fb, wid, g.nx)
        plan = merge(cbox, small, fb)
        m = self.stats["merge"]
        m["deduped"] += n_dup
        m["stitched"] += n_st
        m["replaced"] += plan.replaced
        m["replaced_by"] += plan.replaced_by
        m["added"] += plan.added
        m["dropped"] += plan.dropped
        if not plan.changed:
            return polys, scores
        out_p, out_s = [], []
        for kind, j in plan.out:
            if kind == "c":
                out_p.append(polys[j])
                out_s.append(scores[j])
            else:
                out_p.append(rect_poly(np.round(fb[j, :4])))
                out_s.append(float(fb[j, 4]))
        self.stats["fine_boxes"] += plan.replaced_by + plan.added
        return out_p, out_s

    def meta(self) -> dict:
        """`_meta.small_text`：档位、门槛版本和这一趟实际用的门槛值（探针临时覆盖常数时据此分得清）、窗口切分；触发的窗口次数按原因分栏（E1 / E2 / hold / on），
        触发 = 细检（fine）+ 缓存命中（cache_hit）+ 整窗涂灰跳过（fill_skip）；auto 没触发、照用没过期且画面没变的缓存的窗口次数另记（cache_keep，不算触发）；细检推理的调用数（fine_calls，一次一批）；
        合并时换掉的粗检框（replaced）/ 换上的细检框（replaced_by）/ 新加的（added）/ 丢掉的细检框（dropped）/ 拼缝（stitched）/ 去重（deduped）/
        太高 / 太矮丢掉的细检框（too_tall，`FINE_MAX_H`；too_tiny，`FINE_MIN_H`；按细检推理计，一次推理出的框只数一次）；
        输出里细检来的框数（fine_boxes = replaced_by + added，逐取样点计）。"""
        out = json.loads(json.dumps(self.stats))
        out["sec"] = round(out["sec"], 2)
        return out
