"""在动的字的进屏、出屏、起动、停下、拐弯时刻按轨迹几何外推（`build_tracks --track-keyframes`，默认开；text-fx 计划识别的 d 条）。

在动的字只在采样点上被读到：首次读数时它已经进来了一截，末次读数之后它还要再走一截才出去，采样级的起止差到一个采样间隔
（fx-dev 的首字进屏中位 12 帧）；末段在动的终点还被 `refine_boundaries.moving_at_end` 留在采样级（`t_end_how = moving`，
尺上记"未量出"）。回抠在首个 / 末个观测框里量像素，量的是字什么时候进出**那一格**，不是什么时候进出可视范围。

**进屏**：首次读数（同一刻几块的并集）沿主运动方向露出的长度，比整句短半个字高以上，就是被可视范围的边截着、正在进来：
它露出了多少就走了多久，进屏时刻 = 首次读数时刻 − 露出长度 ÷ 速度。速度取轨迹 `boxes[]` 头两个点前沿（往左走的左沿、
往右的右沿、往上的上沿、往下的下沿）的位移。用露出长度而不是"前沿走到画面边"，可视范围的边不必知道在哪：画面边、
ticker 条带的边、面板的边都一样。**出屏**对称：末次读数露出的长度 ÷ 速度，加到末次读数时刻上。
首 / 末次读数已经露出整句的（没被截着），可视范围的边看不见，按画面边推（`screen_dt`）：前沿（出屏看后沿）离它从那里进来
（往那里出去）的画面边多远就走了（还要走）多久，横竖两维各算、取先碰到边的（斜着走的字可能从另一维的边出去）。只在这段路
一个采样间隔内走得完、轨迹至少三个点（核得了匀速）时用：只有两个点、一步跳十几个字高的多是连错的两块 UI。可视范围的边其实在画面里面（面板、条带）的，真起止在推出来的时刻和读数之间：出屏推到的是这段
范围最晚的一端，不晚于原来退回的采样级；进屏推到的是最早的一端，回抠在首个观测框里量的"进那一格"是最晚的一端，两种取法
对这类字各在一头，对从画面边进来的字推的是准的（owner 12-10 定两头都推）。滚动的片尾字幕每行都是这样进出屏的。
竖排的列不推进出屏（起动、停下、拐弯照算）。
轨迹头 / 尾那一步要是整句在平移：两条对边挪得一样（差不到半个字高）——截断时刻要是整句虚框（`--link-edge` / `--link-marquee`
写的），只有看得见的那段框时截着的那条边不动，不外推；打字机往右长的字左沿不动、右沿在走，也挡在这里。
整句沿运动方向的长度：横着走的取整句宽（`edgeclip.full_width`：没贴边、读到整句的框宽中位，没有就按每全角字宽推），
竖着走的取整行高（`edgeclip.full_height`：没贴上下边的读数框高的中位）。

只在外推的时刻离首个 / 末个采样点不超过一个采样间隔时用（更多说明上一个采样点就该露出来了却没读到，不确定；超出的那段
只超出不到 `CLAMP` 个间隔、那个采样点上露出不到半个字高的读不出来，不算，时刻夹到一个间隔，`within_step`）；
有第三个点时再用首点和第三个点的速度外推一次，两次差过 `AGREE` 个采样间隔（缓动、变速）也不用。
写回（回抠结算之后，`apply`）：`t_start` / `t_end` 换成外推的时刻，`t_full_how.first` / `t_end_how` 记 `track`（D7）；
外推时刻的框（轨迹首 / 末点按前沿速度平移）补成 `boxes[]` 的首 / 末点；`t_full` 早于新起点的抬到新起点；
出屏的 `t_full_end`（结尾窗在末个观测框里量的，字只是移出了那一格）清掉。带 `clipped_start` / `clipped_end`
（自选范围的时间切点）的那一端不动。

**起动 / 停下 / 拐弯**：建轨的轨迹点只在采样点上（停顿段前后各一个点），起动落在"最后一个停着的点"、停下落在"第一个停下的点"，
拐弯处两个采样点之间是一根弦，都差到一个采样间隔。起动（`rest_edge`）：停着的点后面接三个在动的点，头两个的直线往回推到
停着的位置，那一刻就是起动（停下镜像）；后两个单独再推一次，差过 `AGREE_IN` 个采样间隔（变速、缓动，或者那段里还有停下 /
拐弯）不认。停着的点要它前面（停下：后面）那一段也停着；轨迹首（末）点没有停着的邻点，要外推的时刻离它够远（少走
`REST_END` 个字高以上，匀速穿过首点的字推回来正落在首点上）、框和邻点一样大（贴着可视范围的边截短的框中心会挪）。
拐弯（`corner`）：弦两侧各有一段在动、方向差在 `CORNER_DEG` 到 `CORNER_MAX` 之间的，两条直线（带时刻）求最近的那一刻，
两线那时相距不到半个字高才认；弦的一头还在另一条直线上的不认（拐点在旁边那根弦里）。都只在外推的时刻落在那根弦里、
离推的起点不超过一个采样间隔时用。写回：在那根弦的两点之间插一个轨迹点（起动 / 停下用停着的那个框，拐弯用两线中点平移的框）；
事件的起止不动。
"""
from __future__ import annotations

import math
import statistics

from flowocr.analyze import edgeclip
from flowocr.artifacts import tracksio

AGREE = 0.25
"""首点和第二点、首点和第三点的速度各外推一次，两次的时刻差过这么多个采样间隔就不认（不是匀速）。"""

CLAMP = 0.5
"""外推超出一个采样间隔、但那个采样点上露出不到半个字高（读不出）时，超出不到这么多个间隔的夹到一个间隔（`within_step`）。
夹了的时刻离真值至多差这么多；出屏夹到的就是原来的采样级终点，进屏比首次读数早一个间隔。fx-real 片尾字幕有超出 0.26 的
（L074：那个采样点上露出 19.5 px，字高按读数框高的中位是 40，离半个字高只差 0.5 px）；慢的字超出一个间隔以上，不夹。"""

LEAD = {"L": 0, "R": 2, "U": 1, "D": 3}
"""主运动方向 → 前沿是框的哪一维（后沿是对面那一维）。"""

STILL = 0.2
"""相邻两个轨迹点的中心位移不到这么多个字高算停着（OCR 框 1–3 px 的抖动在这以内）。"""

CORNER_DEG = 15.0
"""拐弯：弦两侧两段运动的方向差过这么多度（和 text-fx 尺、生成器真值的拐弯同一个门）。"""

CORNER_MIN = 1.0
"""拐弯两侧那两段各要走过这么多个字高，方向才可信（抖动在短段上折出的角度不算拐弯）。"""

CORNER_MAX = 150.0
"""方向差过这么多度（几乎掉头）的不当拐弯：多半是中间一个点读偏了（ticker 的虚框量歪），不是字真的折回去。"""

AGREE_IN = 0.1
"""起动 / 停下：相邻两段在动的各推一次，两次的时刻差过这么多个采样间隔就不认（变速、缓动）。"""

REST_END = 0.5
"""轨迹首 / 末点没有停着的邻点、只靠外推认它停着时，外推的时刻离它要少走这么多个字高以上（抖动、贴边截短都到不了）。"""


def direction(a: list[float], b: list[float]) -> str | None:
    """框 a → b 中心位移的主方向。"""
    dx = (b[0] + b[2] - a[0] - a[2]) / 2
    dy = (b[1] + b[3] - a[1] - a[3]) / 2
    if not dx and not dy:
        return None
    if abs(dx) >= abs(dy):
        return "L" if dx < 0 else "R"
    return "U" if dy < 0 else "D"


def speed(p, q, k: int) -> float:
    """框的第 k 维从 p 到 q 每微秒挪多少（绝对值）。"""
    return abs(q[1][k] - p[1][k]) / abs(q[0] - p[0])


def axis_step(p, q, a: int, size: int, h: float, edge_ok: bool, strict: bool = True) -> float | None:
    """轨迹点 p → q 在第 a 维（0 横、1 竖）上整句平移了多少。两条边要挪得一样（差不到半个字高；不一样是框在长或读少了字），
    取均值。`edge_ok`（只给运动的主方向）时贴着画面边（`h` 的一半以内）的那条边算截出来的，取另一条；两条都贴的不知道，None。
    非主方向不认单边：靠边的字读少几个字、框高抖一下，贴边那侧不动、另一侧挪了，不是平移。
    `strict=False` 时两条边挪得不一样也取均值：只给核对匀速的第三个点用（平移已经由头两个点认定，一帧读歪的框交给 `AGREE`）。"""
    tol = 0.5 * h
    dl, dh = q[1][a] - p[1][a], q[1][a + 2] - p[1][a + 2]
    if edge_ok:
        lo, hi = min(p[1][a], q[1][a]) <= tol, max(p[1][a + 2], q[1][a + 2]) >= size - tol
        if lo and hi:
            return None
        if lo or hi:
            return dh if lo else dl
    return (dl + dh) / 2 if not strict or abs(dl - dh) <= 0.5 * h else None


def screen_dt(p, q, seen: list, head: bool, size: tuple[int, int], h: float, frame_us: int, main: int,
              only: int | None = None, strict: bool = True) -> tuple[float, float, int, list[float]] | None:
    """整句都露出来时，首读往前（末读往后）多久碰到画面边：横竖两个方向各按那一维的平移（`axis_step`）算离画面边的路程，
    取先碰到的（斜着走的字从哪条边出去由两维一起定）。这一维每个采样间隔挪不到 `STILL` 个字高的不算（抖动）。
    `p` 是首 / 末点，`q` 是往里的点，`main` 是运动的主方向（它的平移认不出来就不推），`only` 只算那一维（核对第三个点）。
    返回 (时长, 那一维每微秒挪的像素, 哪一维, 两维 p → q 的平移（不算的那维是 0）)。"""
    span = abs(q[0] - p[0])
    dts, steps = [], [0.0, 0.0]
    for a in (0, 1) if only is None else (only,):
        st = axis_step(p, q, a, size[a], h, a == main, strict)
        if st is None:
            if a == main:
                return None
            continue
        fwd = st if head else -st                            # 时间正向上这一维每 span 挪多少
        if abs(fwd) / span * frame_us < STILL * h:
            continue
        steps[a] = st
        lo, hi = min(b[a] for b in seen), max(b[a + 2] for b in seen)
        if head:                                             # 进屏：前沿从对面那条边进来
            d = size[a] - lo if fwd < 0 else hi
        else:                                                # 出屏：后沿走到前方那条边
            d = hi if fwd < 0 else size[a] - lo
        if d > 0:
            dts.append((d / abs(fwd) * span, abs(fwd) / span, a))
    return (*min(dts), steps) if dts else None


def within_step(dt: float, v: float, h: float, frame_us: int) -> float | None:
    """外推的时长要在一个采样间隔内：再远，上一个（下一个）采样点上就该露着、该读到。只超出一点（不到 `CLAMP` 个间隔）、
    那个采样点上露出不到半个字高的（读不出来，没读到不说明推错了），时长夹到一个间隔。"""
    if dt <= frame_us:
        return dt
    return frame_us if dt - frame_us <= CLAMP * frame_us and (dt - frame_us) * v < 0.5 * h else None


def one_end(r, head: bool, full: tuple, size: tuple[int, int], frame_us: int) -> tuple[int, list[float]] | None:
    """进屏（head）/ 出屏的外推时刻和那一刻的框；不认就 None。"""
    pts = r.boxes if head else r.boxes[::-1]
    p, q = pts[0], pts[1]
    t_read = r.times[0] if head else r.times[-1]
    if p[0] != t_read:                                       # 首 / 末点不是那一次读数（停着之后才起动、停下后才消失）
        return None
    d = direction(p[1], q[1]) if head else direction(q[1], p[1])
    if d is None:
        return None
    k = LEAD[d] if head else (LEAD[d] + 2) % 4               # 进屏看前沿，出屏看后沿
    ax = k % 2                                               # 0 = 横着走，1 = 竖着走
    seen = [b for t, b in zip(r.times, r.oboxes) if t == t_read]
    vis = max(b[ax + 2] for b in seen) - min(b[ax] for b in seen)
    h = statistics.median(b[3] - b[1] for b in r.oboxes)
    if full[ax] is None:
        return None
    whole = vis >= full[ax] - 0.5 * h                        # 没被截着、整句都露出来了：按离画面边的路程
    if whole:                                                # 平移由 `axis_step` 认（两条边挪得一样，主方向上贴边的那条除外）
        if len(pts) < 3:                                     # 只有两个点核对不了匀速：一步跳十几个字高的多是连错的两块 UI（验收 S1）
            return None
        got = screen_dt(p, q, seen, head, size, h, frame_us, ax)
        if got is None:
            return None
        raw, v, a, steps = got
        got2 = screen_dt(p, pts[2], seen, head, size, h, frame_us, ax, only=a, strict=False)
        if got2 is None or abs(got2[0] - raw) > AGREE * frame_us:
            return None
    else:
        o = (k + 2) % 4                                      # 对面那条边
        if abs((q[1][k] - p[1][k]) - (q[1][o] - p[1][o])) > 0.5 * h:
            return None                                      # 两条边挪得不一样：是框在长（打字机），不是整句在平移
        v = speed(p, q, k)
        if v * frame_us < STILL * h:
            return None
        raw = vis / v
        if len(pts) >= 3:
            v2 = speed(p, pts[2], k)
            if not v2 or abs(vis / v2 - raw) > AGREE * frame_us:
                return None
    dt = within_step(raw, v, h, frame_us)
    if dt is None:
        return None
    t = int(round(p[0] - dt if head else p[0] + dt))
    if t == p[0]:
        return None
    f = (t - p[0]) / (q[0] - p[0])                           # 首 / 末点整体平移（宽高不变）：截着的按前沿的速度，整句露出的按 `screen_dt` 认的两维
    if whole:
        sh = [steps[0] * f, steps[1] * f, steps[0] * f, steps[1] * f]
    else:
        step = (q[1][k] - p[1][k]) * f
        sh = [step if i % 2 == ax else 0.0 for i in range(4)]
    return t, [round(x + s, 1) for x, s in zip(p[1], sh)]


def center(b) -> tuple[float, float]:
    return (b[0] + b[2]) / 2, (b[1] + b[3]) / 2


def dist(p, q) -> float:
    """轨迹点 p、q 中心的距离。"""
    (ax, ay), (bx, by) = center(p[1]), center(q[1])
    return math.hypot(bx - ax, by - ay)


def vel(p, q) -> tuple[float, float]:
    """轨迹点 p、q 之间中心的速度（每微秒，按时刻先后定方向，p、q 谁在前都一样）。"""
    (ax, ay), (bx, by) = center(p[1]), center(q[1])
    dt = q[0] - p[0]
    return (bx - ax) / dt, (by - ay) / dt


def angle(u, v) -> float:
    nu, nv = math.hypot(*u), math.hypot(*v)
    c = (u[0] * v[0] + u[1] * v[1]) / (nu * nv)
    return math.degrees(math.acos(max(-1.0, min(1.0, c))))


def reach(a, v, c) -> tuple[float, float]:
    """过轨迹点 a、速度 v 的直线离点 c 最近的时刻，和那一刻离 c 多远。"""
    ax, ay = center(a[1])
    tau = ((c[0] - ax) * v[0] + (c[1] - ay) * v[1]) / (v[0] ** 2 + v[1] ** 2)
    return a[0] + tau, math.hypot(ax + v[0] * tau - c[0], ay + v[1] * tau - c[1])


def rest_edge(pts: list, i: int, s: int, h: float, frame_us: int) -> int | None:
    """pts[i] 停着，往 s 那边（+1 起动、−1 停下）接着三个在动的点 a、b、d：起动 / 停下的时刻（落不落在弦里由调用方管）；
    不认就 None。a→b 的直线推到停着的位置，b→d 单独再推一次核对：a→b 那段里还有停下、拐弯，或者变速、缓动，两次都对不上。"""
    n = len(pts)
    if not 0 <= i + 3 * s < n:
        return None
    j = i - s                                                # 停着那一侧的邻点：有就得也停着；没有（首 / 末点）要的证据更多
    end = not 0 <= j < n
    if not end and dist(pts[j], pts[i]) >= STILL * h:
        return None
    a, b, d = pts[i + s], pts[i + 2 * s], pts[i + 3 * s]
    if dist(a, b) < STILL * h or dist(b, d) < STILL * h:
        return None
    if end and any(abs((x1 - x0) - (y1 - y0)) > 0.25 * h
                   for x0, x1, y0, y1 in ((pts[i][1][0], pts[i][1][2], a[1][0], a[1][2]), (pts[i][1][1], pts[i][1][3], a[1][1], a[1][3]))):
        return None                                          # 首 / 末点的框比邻点的窄 / 矮：贴着可视范围的边截短了，不是停着
    v = vel(a, b)
    c = center(pts[i][1])
    t, off = reach(a, v, c)
    if off > 0.5 * h or abs(a[0] - t) > frame_us:
        return None
    if end and abs(t - pts[i][0]) * math.hypot(*v) < REST_END * h:
        return None                                          # 外推回来差不多落在首 / 末点上：匀速穿过它，不是在这里起动 / 停下
    t2, _ = reach(b, vel(b, d), c)
    if abs(t2 - t) > AGREE_IN * frame_us:                    # 两段推出来对不上：变速、缓动
        return None
    return int(round(t))


def corner(pts: list, k: int, h: float) -> tuple[int, list[float]] | None:
    """弦 pts[k] → pts[k+1] 两侧各一段在动、方向差过 `CORNER_DEG`：两条直线最近的时刻和那一刻的框（落不落在弦里由调用方管）；
    不认就 None。"""
    if k < 1 or k + 2 >= len(pts):
        return None
    p0, p1, q0, q1 = pts[k - 1], pts[k], pts[k + 1], pts[k + 2]
    if dist(p0, p1) < CORNER_MIN * h or dist(q0, q1) < CORNER_MIN * h:
        return None
    va, vb = vel(p0, p1), vel(q0, q1)
    if not CORNER_DEG < angle(va, vb) <= CORNER_MAX:
        return None
    (ax, ay), (bx, by) = center(p1[1]), center(q0[1])
    gap = q0[0] - p1[0]
    kx, ky = ax - bx + vb[0] * gap, ay - by + vb[1] * gap      # A(τ) − B(τ) = K + (va − vb)·τ，τ 从 p1 的时刻算
    dx, dy = va[0] - vb[0], va[1] - vb[1]
    tau = -(kx * dx + ky * dy) / (dx * dx + dy * dy)
    if math.hypot(kx + dx * tau, ky + dy * tau) > 0.5 * h:
        return None
    if math.hypot(kx + dx * gap, ky + dy * gap) < 0.5 * h or math.hypot(kx, ky) < 0.5 * h:
        return None                                          # 弦的一头还在另一条直线上：拐点在旁边那根弦里，这根弦只是挨着它
    mx = (va[0] * tau + bx - ax + vb[0] * (tau - gap)) / 2    # 两线在那一刻的中点相对 p1 的中心
    my = (va[1] * tau + by - ay + vb[1] * (tau - gap)) / 2
    b = p1[1]
    return int(round(p1[0] + tau)), [round(b[0] + mx, 1), round(b[1] + my, 1), round(b[2] + mx, 1), round(b[3] + my, 1)]


def inner_points(r, frame_us: int) -> list:
    """起动、停下、拐弯：[弦头的时刻, 弦尾的时刻, 插进去的时刻, 框, 种类] 的列表；推出来的时刻不在弦里（轨迹点自相矛盾）的不要。"""
    pts = r.boxes
    h = statistics.median(b[3] - b[1] for _, b in pts)
    out = []
    for i in range(len(pts)):
        for s, kind in ((1, "start"), (-1, "stop")):
            t = rest_edge(pts, i, s, h, frame_us)
            if t is not None:
                lo, hi = (pts[i][0], pts[i + 1][0]) if s > 0 else (pts[i - 1][0], pts[i][0])
                out.append([lo, hi, t, [round(x, 1) for x in pts[i][1]], kind])
    for k in range(1, len(pts) - 2):
        got = corner(pts, k, h)
        if got:
            out.append([pts[k][0], pts[k + 1][0], *got, "corner"])
    return [p for p in out if p[0] < p[2] < p[1]]


def run_keyframes(r, W: int, H: int, frame_us: int, span: tuple[int, int] | None = None) -> dict | None:
    """建轨时（run 还带着逐票的框 `oboxes`）算好进屏、出屏、起动、停下、拐弯；回抠结算之后由 `apply` 写回事件。
    `span` = 这段 obs 第一个、最后一个采样帧的时刻：首 / 末次读数就在那上面的不外推——"离读数不超过一个间隔"的门靠
    "再早 / 再晚一个采样点就该读到（或读不到）"，处理窗口的头尾外面没有采样点，外推出去会落到窗口外（负的 t_start）。"""
    if not r.moving or len(r.boxes) < 2:
        return None
    got = {"enter": None, "exit": None}
    if r.oboxes and not tracksio.vertical_line(r.box, r.text):   # 竖排的列不推进出屏：字高、整句长、贴边容差都是按横排的行定的（同 `edgeclip.virtualize`）
        full = (edgeclip.full_width(r, W), edgeclip.full_height(r, H))
        head_ok = r.clip_start is None and (span is None or r.times[0] - span[0] > frame_us / 2)
        tail_ok = r.clip_end is None and (span is None or span[1] - r.times[-1] > frame_us / 2)
        got = {"enter": one_end(r, True, full, (W, H), frame_us) if head_ok else None,
               "exit": one_end(r, False, full, (W, H), frame_us) if tail_ok else None}
        if span is not None:                                 # 采样点不等距时，离窗口头尾超过半个间隔的读数也可能外推到窗口外
            if got["enter"] and got["enter"][0] < span[0]:
                got["enter"] = None
            if got["exit"] and got["exit"][0] > span[1]:
                got["exit"] = None
    got["inner"] = inner_points(r, frame_us) if len(r.boxes) >= 4 else []
    return got if got["enter"] or got["exit"] or got["inner"] else None


KINDS = {"enter": "进屏", "exit": "出屏", "start": "起动", "stop": "停下", "corner": "拐弯"}
"""`apply` 数的几类。"""


def summary(n: dict[str, int]) -> str:
    return "、".join(f"{name} {n.get(k, 0)} 个" for k, name in KINDS.items())


def apply(doc: dict, kfs: dict[int, dict]) -> dict[str, int]:
    """把 `run_keyframes` 的结果（事件 id → {enter, exit, inner}）写回 `doc["events"]`，返回每类写了几个（`KINDS`）。
    调用方随后刷新 cue 的首尾（`tracksio.refresh_cue_bounds`）。"""
    n = dict.fromkeys(KINDS, 0)
    for e in doc["events"]:
        k = kfs.get(e["id"])
        if not k:
            continue
        pts = e["boxes"]
        for lo, hi, t, b, kind in k.get("inner") or ():       # 插在那根弦的两点之间（弦还在、时刻在弦里才插）
            j = next((j for j in range(len(pts) - 1) if pts[j][0] == lo and pts[j + 1][0] == hi), None)
            if j is not None:
                pts.insert(j + 1, [t, b])
                n[kind] += 1
        if k["enter"] and k["enter"][0] < pts[0][0]:
            t, b = k["enter"]
            e["t_start"] = t
            pts.insert(0, [t, b])
            if e.get("t_full") is not None and e["t_full"] < t:
                e["t_full"] = t
            e["t_full_how"] = {**(e.get("t_full_how") or {"full": "none"}), "first": "track"}
            n["enter"] += 1
        if k["exit"] and k["exit"][0] > pts[-1][0]:
            t, b = k["exit"]
            e["t_end"] = t
            pts.append([t, b])
            e["t_end_how"] = "track"
            e["t_full_end"] = None
            n["exit"] += 1
    return n
