"""出入屏截断（`build_tracks --link-edge`，默认开；text-fx 计划识别的 c 条）。

在动的字进屏、出屏时只露出一截：被画面右边截断的露出的是整句的头，被左边截断的是整句的尾（和往哪边走无关）。
这一截常只有一两个字，连链的文本门（相似 ≥ `--sim`、前缀加分要 ≥3 字）和横滚拼接（重叠 ≥3 个字宽）都接不上，
各成一条只读到一次的事件。这一遍在建轨（和横滚拼接）之后做两件事：

**一、并贴边的碎片**（`absorb`）。碎片 F：每次读数的框都贴着同一条画面左边或右边（`EDGE_TOL` 个字高以内）的 run。
宿主 H：在动、不是碎片的 run，和 F 同一条带（竖直重叠 ≥0.7 个较矮的框高、框高比 ≤1.5），整句比 F 的每次读数都长。
F 的每次读数都要对得上 H，按它落在 H 时间线的哪里分三种：
  - 在 H 的第一次读数之前（进屏）或最后一次之后（出屏），离那一头不超过连链的断开容差：贴右边的读数是 H 整句的前缀，
    贴左边的是后缀，截断那一侧的字容读错（只一个字的不容）；没截断那一侧的边，和 H 头 / 尾两个轨迹点的直线外推相差
    ≤ max(1 个字高, 外推位移的一半)，且 H 在往对的方向走（贴右边进屏、贴左边出屏的往左，另两种往右）。
  - 和 H 的某次读数同刻（det 在边上把一行切开）：F 在那次读数的框外侧、挨着它（间隙 ≤ `PIECE_GAP` 个字高、重叠不过半个字高），
    两块拼起来（截断那一侧同样容一个字）是 H 整句的一段。
  - 落在 H 中间、又和 H 的读数不同刻的：不并。
  都对得上才并；几条 H 都对得上时取时间上最近的。前后的读数补进 H 的读数和轨迹点，起止跟着放宽；同刻的只把 H 那一刻的
  轨迹点并大到包住 F，不加读数（同一刻不算两次观测）。H 的文本不动（文本早在建轨时投好了）。
**二、截断时刻换成整句虚框**（`virtualize`，D1）。在动的 run 的轨迹点只贴一侧画面边、又比整句窄的，是截断的：
贴右边的保留左沿、贴左边的保留右沿，宽换成整句宽——没贴边的读数里读到整句的框宽取中位；没有的取轨迹里已经伸出画面的点
（横滚拼接写的虚框）的宽的中位（比画面宽的横滚没有不贴边的读数，并进来的进屏 / 出屏碎片靠它换）；再没有的按没贴边读数的
每全角字宽（`textfold.cw`）× 整句字宽。已经伸出画面的点不动；两侧都贴的不动（比画面宽的归横滚）。
上下边同理（从屏底升上来、滚出顶边的片尾字幕）：只贴上边或下边、框高不到整行高减半个字高的，贴上边的保留下沿、贴下边的保留上沿，
高换成整行高（`full_height`：没贴上下边的读数框高的中位；没有就不换）。上下边只换虚框、不并碎片：竖着被截的一截露出的是每个字的
上半或下半，读数多是乱码，文本对不上整句。
"""
from __future__ import annotations

import bisect
import statistics

from flowocr import textfold
from flowocr.artifacts import tracksio
from flowocr.analyze import marquee
from flowocr.analyze.marquee import key

EDGE_TOL = 0.5
"""贴画面边：框边离画面边不超过这么多倍字高（同 `build_tracks.box_shift` 的贴边容差）。"""

PIECE_GAP = 1.5
"""同刻 det 切开的一块离那次读数的框最多隔这么多倍字高（句中的标点、空格处切开）。"""


def keys(s: str) -> list[str]:
    return [key(c) for c in s if not c.isspace()]


def cwidth(s: str) -> float:
    return sum(textfold.cw(c) for c in s if not c.isspace())


def touch(b, W: int) -> tuple[bool, bool]:
    tol = EDGE_TOL * (b[3] - b[1])
    return b[0] <= tol, b[2] >= W - tol


def touch_y(b, H: int) -> tuple[bool, bool]:
    tol = EDGE_TOL * (b[3] - b[1])
    return b[1] <= tol, b[3] >= H - tol


def edge_of(b, W: int) -> str | None:
    """只贴左边 "L"、只贴右边 "R"；不贴或两边都贴 None。"""
    tl, tr = touch(b, W)
    return "L" if tl and not tr else "R" if tr and not tl else None


def head_ok(x: list[str], T: list[str]) -> bool:
    """x 是 T 的前缀，x 的最后一个字（被右边截断的那个）容读错；只一个字的要相同。"""
    n = len(x)
    return 0 < n < len(T) and x[:-1] == T[:n - 1] and (n >= 2 or x[0] == T[0])


def tail_ok(x: list[str], T: list[str]) -> bool:
    n = len(x)
    return 0 < n < len(T) and x[1:] == T[len(T) - n + 1:] and (n >= 2 or x[0] == T[-1])


def contains(T: list[str], s: list[str]) -> bool:
    n = len(s)
    return any(T[i:i + n] == s for i in range(len(T) - n + 1))


def same_band(a, b) -> bool:
    ha, hb = a[3] - a[1], b[3] - b[1]
    return (min(a[3], b[3]) - max(a[1], b[1]) >= 0.7 * min(ha, hb)
            and max(ha, hb) <= 1.5 * max(1.0, min(ha, hb)))


def fragment_edge(r, W: int) -> str | None:
    """run 的每次读数都贴着同一条边时返回那条边。"""
    es = {edge_of(b, W) for b in r.oboxes}
    return es.pop() if len(es) == 1 else None


def ends(r, head: bool) -> tuple[tuple[int, list[float]], tuple[int, list[float]]] | None:
    """轨迹头（或尾）两个点：(那一头的点, 往里的下一个点)。"""
    if len(r.boxes) < 2:
        return None
    return (r.boxes[0], r.boxes[1]) if head else (r.boxes[-1], r.boxes[-2])


def fits_outside(H, t: int, b, x: list[str], E: str, T: list[str], tol_t: int) -> bool:
    """F 在 H 之前 / 之后的一次读数（框 b、文本键 x、贴边 E）对得上 H 吗。"""
    head = t < H.times[0]
    if (H.times[0] - t if head else t - H.times[-1]) > tol_t:
        return False
    if not (head_ok(x, T) if E == "R" else tail_ok(x, T)):
        return False
    pe = ends(H, head)
    if pe is None:
        return False
    (t0, b0), (t1, b1) = pe
    if t0 == t1 or not same_band(b, b0):
        return False
    side = 0 if E == "R" else 2                             # 没截断那一侧
    v = (b0[side] - b1[side]) / (t0 - t1)
    want = -1 if (E == "R") == head else 1                  # 贴右进屏 / 贴左出屏往左走
    if v * want <= 0:
        return False
    d = v * (t - t0)
    return abs(b[side] - (b0[side] + d)) <= max(b[3] - b[1], 0.5 * abs(d))


def fits_piece(H, t: int, b, x: list[str], E: str, T: list[str]) -> int | None:
    """F 和 H 同刻的一次读数：挨着 H 那一刻某次读数的外侧，拼起来是整句的一段。返回挨着的那次读数的下标。"""
    h = b[3] - b[1]
    for j in range(bisect.bisect_left(H.times, t), bisect.bisect_right(H.times, t)):     # H.times 有序：只看同刻的几次读数
        hx, hb = H.texts[j], H.oboxes[j]
        if not same_band(b, hb):
            continue
        gap = b[0] - hb[2] if E == "R" else hb[0] - b[2]
        if not -0.5 * h <= gap <= PIECE_GAP * h:
            continue
        y = keys(hx)
        xs = x if len(x) < 2 else x[:-1] if E == "R" else x[1:]       # 截断那一侧的字不比
        if contains(T, y + xs if E == "R" else xs + y):
            return j
    return None


def match(F, H, E: str, tol_t: int) -> dict[int, int] | None:
    """F 整条对得上 H 时返回同刻那几次读数：F 的下标 → 挨着的 H 读数的下标；对不上 None。"""
    T = keys(H.text)
    same = {}
    for k, (t, x, b) in enumerate(zip(F.times, F.texts, F.oboxes)):
        xk = keys(x)
        if not xk or len(xk) >= len(T):
            return None
        if t < H.times[0] or t > H.times[-1]:
            if not fits_outside(H, t, b, xk, E, T, tol_t):
                return None
        elif (j := fits_piece(H, t, b, xk, E, T)) is not None:
            same[k] = j
        else:
            return None
    return same


def across_cut(H, F, cuts) -> bool:
    """把 F 并进 H 会让 H 跨过自选范围的时间切点（判法同横滚拼接的 `marquee.across_cut`）。"""
    return (F.t_start < H.t_start and marquee.across_cut(F, H, cuts)) or (F.t_end > H.t_end and marquee.across_cut(H, F, cuts))


def union(a, b) -> list[float]:
    return [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]


def merge(H, F, same: dict[int, int]) -> None:
    if len(same) == len(F.times):
        # F 全是同刻切下的块（长宿主上每帧都可能有一块）：原位并进挨着的读数框和那一刻的轨迹点，不重排整条时间线
        for k, j in same.items():
            b = F.oboxes[k]
            H.oboxes[j] = union(H.oboxes[j], b)
            i = bisect.bisect_left(H.boxes, F.times[k], key=lambda p: p[0])
            if i < len(H.boxes) and H.boxes[i][0] == F.times[k]:
                H.boxes[i] = (F.times[k], union(H.boxes[i][1], b))
    else:
        rebuild(H, F, same)
    if F.t_start < H.t_start:
        H.t_start, H.clip_start = F.t_start, F.clip_start
    if F.t_end > H.t_end:
        H.t_end, H.clip_end = F.t_end, F.clip_end
    H.conf = max(H.conf, F.conf)


def rebuild(H, F, same: dict[int, int]) -> None:
    """`merge` 的一般情况：F 有落在 H 时间线外的读数，并进去、重排。"""
    obs = list(zip(H.times, H.texts, H.reused, H.confs, H.oboxes))
    pts = dict((t, list(b)) for t, b in H.boxes)
    for k, (t, x, ru, cf, b) in enumerate(zip(F.times, F.texts, F.reused, F.confs, F.oboxes)):
        if k in same:
            if t in pts:
                pts[t] = union(pts[t], b)
            # 同刻切下的那一块也并进挨着它的那次读数的框：`trackkf` 按读数框量露出长度，漏了它进屏 / 出屏会算晚 块宽 ÷ 速度
            j = same[k]
            obs[j] = (*obs[j][:4], union(obs[j][4], b))
            continue
        obs.append((t, x, ru, cf, b))
        pts[t] = list(b)
        H.n_obs += 1
    obs.sort(key=lambda o: o[0])
    H.times, H.texts, H.reused, H.confs, H.oboxes = (list(c) for c in zip(*obs))
    H.boxes = sorted(pts.items())


def absorb(runs: list, W: int, frame_us: int, gap_frames: int, cuts=()) -> list:
    """入口一：返回新的 run 列表（并掉的碎片去掉，宿主就地改），按 `build_runs` 的顺序排好。`cuts` 同 `marquee.stitch_marquee`。"""
    tol_t = int((gap_frames + 0.5) * frame_us)
    frags = {i: e for i, r in enumerate(runs) if r.oboxes for e in [fragment_edge(r, W)] if e}
    hosts = [i for i, r in enumerate(runs) if r.moving and len(r.boxes) >= 2 and i not in frags]
    if not frags or not hosts:
        return runs
    span = 10_000_000                                        # 宿主按 10 s 分桶，只看时间上挨着的
    bucket: dict[int, list[int]] = {}
    for i in hosts:
        r = runs[i]
        for k in range((r.t_start - tol_t) // span, (r.t_end + tol_t) // span + 1):
            bucket.setdefault(k, []).append(i)
    gone: set[int] = set()
    # 碎片按起点从早到晚并。已知局限：同一侧有两条各自成 run 的碎片时，远的（早的）先并进去、宿主的首点前移，
    # 近的那条落在宿主时间线中间又不同刻，并不进来（fx-dev 1c 之后碎片 0 条，没遇到）
    for fi, E in sorted(frags.items(), key=lambda x: runs[x[0]].t_start):
        F = runs[fi]
        cands = {i for k in range((F.t_start - tol_t) // span, (F.t_end + tol_t) // span + 1) for i in bucket.get(k, ())}
        best = None
        for hi in cands:
            H = runs[hi]
            if across_cut(H, F, cuts):
                continue
            same = match(F, H, E, tol_t)
            if same is None:
                continue
            dist = max(0, H.times[0] - F.times[-1], F.times[0] - H.times[-1])
            if best is None or dist < best[0]:
                best = (dist, hi, same)
        if best is not None:
            merge(runs[best[1]], F, best[2])
            gone.add(fi)
    if not gone:
        return runs
    out = [r for i, r in enumerate(runs) if i not in gone]
    out.sort(key=lambda r: (r.t_start, r.cy, r.cx))
    return out


def full_width(r, W: int) -> float | None:
    free = [(x, b) for x, b in zip(r.texts, r.oboxes) if x.strip() and not any(touch(b, W))]
    T = keys(r.text)
    whole = [b[2] - b[0] for x, b in free if keys(x) == T]
    if whole:
        return statistics.median(whole)
    virt = [b[2] - b[0] for _, b in r.boxes if b[0] < 0 or b[2] > W]
    if virt:
        return statistics.median(virt)
    ppc = [(b[2] - b[0]) / c for x, b in free for c in [cwidth(x)] if c >= 2]
    return statistics.median(ppc) * cwidth(r.text) if ppc else None


def full_height(r, H: int) -> float | None:
    """整行高：没贴上下边的读数框高的中位；读数都贴着上边或下边的 None。"""
    hs = [b[3] - b[1] for x, b in zip(r.texts, r.oboxes) if x.strip() and not any(touch_y(b, H))]
    return statistics.median(hs) if hs else None


def virtualize(runs: list, W: int, H: int) -> int:
    """入口二：就地把截断时刻的轨迹点换成整句虚框（左右边换宽、上下边换高），返回换了几个点。
    竖排的列（`tracksio.vertical_line`）不换：贴边容差、整句宽高都是按横排的行定的。"""
    n = 0
    for r in runs:
        if not r.moving or len(r.boxes) < 2 or not r.oboxes or tracksio.vertical_line(r.box, r.text):
            continue
        wf = hf = None
        for k, (t, b) in enumerate(r.boxes):
            nb = list(b)
            E = edge_of(b, W)
            if E is not None and b[0] >= 0 and b[2] <= W:
                if wf is None:
                    wf = full_width(r, W) or -1.0
                if b[2] - b[0] < wf - EDGE_TOL * (b[3] - b[1]):
                    nb[0], nb[2] = (b[0], round(b[0] + wf, 1)) if E == "R" else (round(b[2] - wf, 1), b[2])
            top, bot = touch_y(b, H)
            if top != bot and b[1] >= 0 and b[3] <= H:
                if hf is None:
                    hf = full_height(r, H) or -1.0
                if b[3] - b[1] < hf - EDGE_TOL * hf:
                    nb[1], nb[3] = (round(b[3] - hf, 1), b[3]) if top else (b[1], round(b[1] + hf, 1))
            if nb != list(b):
                r.boxes[k] = (t, nb)
                n += 1
    return n
