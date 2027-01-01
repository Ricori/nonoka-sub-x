"""阶段 4：打字机行的底板跟着字长（owner 2026-10-05）。

打字机行在 t 时刻的底板 = **原文已出现的部分 ∪ 译文已显出的部分**（`text` 方案只算译文），一个字都还没出现时不画。
每一段会长的东西从一个左沿往右长，右沿随时间是一条折线（`Front`）。几何先算成四条边随时间的折线（`Edges`，摆正的坐标），再按两种画法写出来：
* 没转的行（`clip_tags`）：底板画成静态矩形，外加一个随时间变的矩形 `\\clip`。libass 里 `\\t(a,b,\\clip(…))` 四个坐标一起线性插值，
  所以右沿的匀速段直接是一个 `\\t`；跳变（逐字显出、新的一段出现、左 / 上 / 下沿变）放进 `\\t(t,t+1,…)`，分段在每个跳变时刻切开，不然会被插值拖出斜边。
* 转过的行（`scale_parts`）：`\\clip` 是屏幕坐标、不随 `\\frz` 转，改成把底板本身沿自己的方向拉长——`\\an7` 的绘图按 `\\fscx` 从左沿往右缩放，
  转过之后照样左端不动、沿斜的方向长（libass 探针）。`\\fscx` 只管右沿，左、上、下沿跳变的地方按时间切成几段，每段一条和源行同起止的绘图，
  自己时段以外是 `\\fscx0`（什么都不画）：不按时间截短，淡入淡出、`\\t` 的时刻、阶段 5 的提前量都和整条一样相对源行起点。
这里只有几何和时间，不碰 ASS 行的其余部分；谁调它、怎么拼生成行在 `core`。"""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from itertools import combinations


Front = list[tuple[float, float]]
"""随时间变的一个坐标：(毫秒, 值) 按时刻排。第一个时刻之前还不存在（None）；相邻两点之间线性；
同一时刻的两个点是跳（先左极限、后右值）；最后一点之后不变。"""

SAME_LEFT = 12
"""两段的左沿差不超过这么多像素就当成同一个左沿、不切块（原来写成两倍底板边距，边距加到 14 之后和它脱钩）：原文重画在原文上时两边只差一两个像素，
切出来的左块只有几像素宽，白多一条生成行。多盖的这一条在边距以内。"""

EMPTY = (0, 0, 0, 0)
"""还没出现时的 clip：零面积，什么都不画。"""

Edges = tuple["Front", "Front", "Front", "Front"]
"""一块底板随时间的四条边（左、上、右、下），摆正的坐标；某条边还没出现时整块不画。"""


def const(t: float, v: float) -> Front:
    """从 `t` 起一直是 `v`。"""
    return [(t, v)]


def ramp(s: float, f: float, v0: float, v1: float) -> Front:
    """`s` 时出现在 `v0`，匀速到 `f` 时的 `v1`，之后不变；`f <= s` 就是 `s` 时直接到 `v1`。"""
    return [(s, v0), (f, v1)] if f > s else [(s, v1)]


def steps(points: list[tuple[float, float]]) -> Front:
    """逐个跳上去的右沿：`points` 是（时刻, 跳到的值）。只往上跳（后显出的字不会让右沿往回缩），同一时刻取最大的。"""
    out: Front = []
    for t, v in sorted(points):
        if out and out[-1][0] == t:
            out[-1] = (t, max(out[-1][1], v))
            continue
        if out:
            if v <= out[-1][1]:
                continue
            out.append((t, out[-1][1]))
        out.append((t, v))
    return out


def at(fr: Front, t: float) -> float | None:
    """`t` 时的值（右值：同一时刻跳了就是跳之后的）；还没出现是 None。"""
    if not fr or t < fr[0][0]:
        return None
    times = [p[0] for p in fr]
    i = bisect_right(times, t) - 1
    if i == len(fr) - 1:
        return fr[i][1]
    (t0, v0), (t1, v1) = fr[i], fr[i + 1]
    return v0 + (v1 - v0) * (t - t0) / (t1 - t0)


def before(fr: Front, t: float) -> float | None:
    """`t` 之前一瞬的值（左极限）；`t` 时才出现的是 None。"""
    if not fr or t <= fr[0][0]:
        return None
    times = [p[0] for p in fr]
    i = bisect_left(times, t) - 1
    if i == len(fr) - 1:
        return fr[i][1]
    (t0, v0), (t1, v1) = fr[i], fr[i + 1]
    return v0 + (v1 - v0) * (t - t0) / (t1 - t0)


def envelope(fronts: list[Front], op=max) -> Front:
    """几条折线逐时刻取 `op`（max / min），只算已经出现的；结果仍是折线（相邻两点之间线性）。
    两两在一段里交叉的时刻补成节点，不然交叉处会被当成直线拉过去。"""
    fronts = [f for f in fronts if f]
    times = sorted({t for f in fronts for t, _ in f})
    cross = set()
    for a, b in zip(times, times[1:]):
        segs = [(at(f, a), before(f, b)) for f in fronts if at(f, a) is not None]
        for (p0, p1), (q0, q1) in combinations(segs, 2):
            d0, d1 = p0 - q0, p1 - q1
            if d0 * d1 < 0:
                cross.add(a + (b - a) * d0 / (d0 - d1))
    out: Front = []
    for t in sorted(set(times) | cross):
        left = [v for f in fronts if (v := before(f, t)) is not None]
        right = [v for f in fronts if (v := at(f, t)) is not None]
        lv, rv = (op(left) if left else None), op(right)
        if lv is not None and lv != rv:
            out.append((t, lv))
        out.append((t, rv))
    return simplify(out)


def simplify(fr: Front, tol: float = 0.5) -> Front:
    """去掉落在前后两点连线上的中间点（误差 `tol` 像素以内）：交叉补的节点在另一条线没赢的地方是多余的，
    留着会把一段匀速拆成一串 `\\t`。跳（同一时刻两个点）不动。"""
    out: Front = []
    for p in fr:
        if len(out) >= 2:
            (t0, v0), (t1, v1) = out[-2], out[-1]
            if t0 < t1 < p[0] and abs(v0 + (p[1] - v0) * (t1 - t0) / (p[0] - t0) - v1) <= tol:
                out.pop()
        out.append(p)
    return out


def chain(fronts: list[Front], value, tag) -> str:
    """几条折线 → 起始的 tag + 一串 `\\t(a,b,tag)`（时刻是相对这一行起点的毫秒）：`value(get, t)` 用 `at` / `before` 取 t 时（或之前一瞬）的值，
    `tag(值)` 写成 tag。值变了的跳变写成 `\\t(t,t+1,…)`，两个节点之间写成一段匀速的 `\\t`（值相同就不写）。"""
    times = sorted({t for f in fronts for t, _ in f if t >= 0})
    cur = value(at, 0)
    out = [tag(cur)]
    for i, t in enumerate(times):
        ti, jumped = round(t), False
        r = value(at, t)
        if r != cur and t > 0:
            out.append("\\t(%d,%d,%s)" % (ti, ti + 1, tag(r)))
            cur, jumped = r, True
        if i + 1 < len(times):
            nxt = value(before, times[i + 1])
            if nxt != cur:
                a = ti + jumped
                out.append("\\t(%d,%d,%s)" % (a, max(a + 1, round(times[i + 1])), tag(nxt)))
                cur = nxt
    return "".join(out)


def clip_tags(x0: Front, y0: Front, x1: Front, y1: Front) -> str:
    """四条边 → `\\clip(…)` + 一串 `\\t(…,\\clip(…))`（`chain`）。四条边都出现之前是零面积的 clip。
    边上的值取整（两块底板拼接时共用同一个整数坐标，不留缝）；右沿小于左沿（底板外的一段）按零宽算。"""
    edges = (x0, y0, x1, y1)

    def rect(get, t):
        v = [get(f, t) for f in edges]
        if any(c is None for c in v):
            return EMPTY
        a, b, c, d = (round(c) for c in v)
        return a, b, max(a, c), max(b, d)
    return chain(list(edges), rect, lambda r: "\\clip(%d,%d,%d,%d)" % r)


SCALE_DIGITS = 2
"""`\\fscx` 写到小数后这么多位：2000 px 宽的一块反推回来的右沿差 0.1 px 以内（取整数百分比的话 1500 px 宽的量化步长 15 px）。"""


def scale_parts(edges: Edges) -> list[tuple[list[float], str]]:
    """转过的行的一块底板（四条边的折线）→ 几块（静态矩形, `\\fscx` 链）：左、上、下沿在跳变处切开，每块画在这一段的左、上、下沿上，
    宽是这一段右沿的最大值减左沿，右沿用 `\\fscx` 从左沿缩放出来（夹在 0–100，写到 `SCALE_DIGITS` 位小数）；这一段之外 `\\fscx0`。
    左沿以外的三条边只往外跳（新的一段出现、修整齐的贴满），右沿只往右长，所以前一段的满宽范围落在后一段里；前一段晚 1 ms 收回，
    跳变那 1 ms 里两段的并集不比前后窄（画出来的底板那 1 ms 两层叠着）。最终宽为 0 的段不画。"""
    x0, y0, x1, y1 = edges
    if not all(edges):
        return []
    start = max(f[0][0] for f in edges)
    bounds = [start] + sorted({t for f in (x0, y0, y1) for t, _ in f
                               if t > start and any(at(g, t) != before(g, t) for g in (x0, y0, y1))})
    out = []
    for k, ta in enumerate(bounds):
        tb = bounds[k + 1] if k + 1 < len(bounds) else None
        # 四条边取整（同 `core.plate_el` 画绘图的取整），比例按取整后的宽算
        left, top, bottom = round(at(x0, ta)), round(at(y0, ta)), round(at(y1, ta))
        inside = [v for t, v in x1 if ta < t and (tb is None or t < tb)] + [at(x1, ta)] + ([before(x1, tb)] if tb is not None else [])
        width = round(max(inside)) - left
        if width <= 0 or bottom <= top:
            continue

        def pct(v, width=width, left=left):
            return min(100.0, max(0.0, 100 * (v - left) / width))
        seg: Front = [(ta, pct(at(x1, ta)))] + [(t, pct(v)) for t, v in x1 if ta < t and (tb is None or t < tb)]
        if tb is not None:           # 晚 1 ms 收回：下一段在 (tb, tb+1) 里从 0 长到位，这一段那时还满着，两段的并集不会窄一下（下一段盖住这一段的满宽）
            seg += [(tb + 1, pct(before(x1, tb))), (tb + 1, 0.0)]

        def val(get, t, seg=seg):
            v = get(seg, t)
            return 0.0 if v is None else round(v, SCALE_DIGITS)
        out.append(([left, top, left + width, bottom], chain([seg], val, lambda v: "\\fscx%s" % fmt(v))))
    return out


def fmt(v: float) -> str:
    """`\\fscx` 的值：写到 `SCALE_DIGITS` 位、去掉多余的 0 和小数点。"""
    return ("%.*f" % (SCALE_DIGITS, v)).rstrip("0").rstrip(".")


Piece = tuple[float, float, float, Front]
"""一段会长的东西：（左沿, 上沿, 下沿, 右沿）。右沿第一次出现的时刻就是它出现的时刻。"""


def row_clips(static: list[float], parties: list[tuple[float, Front]], fill_at: float | None = None) -> list[str]:
    """没转的行：`row_edges` 的每块写成 `\\clip` 链（每块都画 `static` 这个矩形，靠 clip 裁）。"""
    return [clip_tags(*e) for e in row_edges(static, parties, fill_at)]


def row_edges(static: list[float], parties: list[tuple[float, Front]], fill_at: float | None = None, split: bool = True) -> list[Edges]:
    """逐行摆的一行（`rows` / `text` 方案）：`parties` 是这一行会长的几段（原文、译文；`text` 方案只有译文），各自（左沿, 右沿）。
    返回这一行要画的几块底板各自的四条边。

    两段的左沿一般不在一处（居中行、两边宽度不同），一个矩形 clip 会把两段之间的空档也盖上，所以在**靠右的那个左沿**处切成两块：
    左块 `[靠左的左沿, 切点]` 只有左沿靠左的那段长得进来；右块 `[切点, …]` 两段都从切点往右长（靠左那段要先长过切点）。
    两块不重叠（半透明不会叠成更黑），拼起来正好是并集；左沿相同（或只有一段）时只有一块。
    `fill_at`：修整齐过的底板（`layout.tidy` 把边扩出了各段的并集）到这一刻（这一行全字出现）贴满 `static`：
    左块变成 `[static 左沿, 切点]`、右块变成 `[切点, static 右沿]`，仍不重叠；只有一块时它变成整个 `static`。
    `split=False`（转过的行，`scale_parts`）：不切，一块从最靠左的左沿长起——转过的两块拼缝会被抗锯齿描出一条亮线；
    代价是两个左沿之间那截（差过 `SAME_LEFT` 时）从首字起就盖着。"""
    parties = [(lft, f) for lft, f in parties if f]
    if not parties:
        return []
    y0, y1, right = static[1], static[3], static[2]

    def snap(fr: Front, t: float, v: float) -> Front:
        """`fr` 到 `t` 时跳到 `v`（之后不变）；没有 `fill_at` 就原样。"""
        if fill_at is None:
            return fr
        t = max(t, fr[0][0])
        return [p for p in fr if p[0] < t] + [(t, at(fr, t)), (t, v)]

    def grown(x1: Front) -> Front:
        """右沿限在 `static` 里；修整齐过的到 `fill_at` 贴满。"""
        x1 = envelope([x1, const(0, right)], min)
        return envelope([x1, const(fill_at, right)], max) if fill_at is not None else x1
    if not split:
        # 左沿取已经出现的几段里最靠左的（后出现的段左沿更靠左时跳过去）；各段的右沿不低于自己的左沿（还没长过左沿的段不把别段的空档带出来）
        t0 = min(f[0][0] for _, f in parties)
        x0 = envelope([const(f[0][0], lft) for lft, f in parties], min)
        return [(snap(x0, fill_at or 0, static[0]), const(t0, y0),
                 grown(envelope([envelope([f, const(f[0][0], lft)], max) for lft, f in parties], max)), const(t0, y1))]
    cut = max(lft for lft, _ in parties)
    if cut - min(lft for lft, _ in parties) <= SAME_LEFT:
        parties = [(min(lft for lft, _ in parties), f) for _, f in parties]
        cut = parties[0][0]
    out: list[Edges] = []
    lefty = [(lft, f) for lft, f in parties if lft < cut]
    if lefty:
        lft, f = min(lefty, key=lambda p: p[0])
        t0 = f[0][0]
        out.append((snap(const(t0, lft), fill_at or 0, static[0]), const(t0, y0), envelope([f, const(t0, cut)], min), const(t0, y1)))
    reach = envelope([const(0, cut)] + [f for _, f in parties], max)
    out.append((const(0, cut) if lefty else snap(const(0, cut), fill_at or 0, static[0]), const(0, y0), grown(reach), const(0, y1)))
    return out


def bbox_clip(static: list[float], pieces: list[Piece]) -> str:
    """没转的行：`bbox_edges` 写成 `\\clip` 链。"""
    return clip_tags(*bbox_edges(static, pieces))


def bbox_edges(static: list[float], pieces: list[Piece]) -> Edges:
    """整块画的底板（`box` 方案、`single` / `free`）：已出现的各段的外接矩形，限在 `static` 里；四条边都跟着走。一段都没有时四条边都是空的。"""
    pieces = [p for p in pieces if p[3]]
    if not pieces:
        return [], [], [], []

    def started(v, p):
        return const(p[3][0][0], v)
    t0 = min(p[3][0][0] for p in pieces)            # 限在 static 里的那几条也从第一段出现时才有，之前是零面积
    x0 = envelope([envelope([started(p[0], p) for p in pieces], min), const(t0, static[0])], max)
    y0 = envelope([envelope([started(p[1], p) for p in pieces], min), const(t0, static[1])], max)
    x1 = envelope([envelope([p[3] for p in pieces], max), const(t0, static[2])], min)
    y1 = envelope([envelope([started(p[2], p) for p in pieces], max), const(t0, static[3])], min)
    return x0, y0, x1, y1
