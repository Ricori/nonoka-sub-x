"""倾斜的一块字：整块的角度与摆正的行框（阶段 3 的 tracks 条目、匹配器的叠加条目共用一把尺）。

角度来自事件的转过的框 `rbox`（建轨按检测的四点框写，`build_tracks.event_rbox`，逆时针为正、同 ASS `\\frz`）。
叠加按"摆正的行框 + 整块绕中心转 `roll` 度"画：阶段 3 写 `\\org(行框并集的中心)\\frz<roll>`，阶段 4 正文、底板一起转，阶段 5 抹转过的矩形与原文外接正框的交。

- **整块的角度**（`block_roll`）：成员事件的角度按长边平方加权平均——单次读数的角度误差约 atan(6 px / 长边)（p99），和长边成反比，权重取它的平方。
- **当 0 的门槛**（`snap`）：最长那行转出来的首尾高差（长边 × tan|角度|）不到 max(`TILT_PX`, `TILT_REL` × 行高) 的当 0。
  假倾斜来自字高不齐把检测的最小外接矩形带歪（大号首字的名牌、大写 G 和下伸的 y），歪出来的首尾高差只有行高的一小部分、和行长无关，
  所以短框上的假角可以很大、长行上的很小；真倾斜的首尾高差随行长涨。换成角度：长宽比 13 的字幕长行约 0.9°，6 约 1.9°，3 约 3.8°。
  当 0 的块底板画外接正框，不漏字；代价是 2.5–4° 的短场景字（衣服印花、包装）摆平、译文不跟着斜（倾斜块底板计划的读数）。
- **摆正的行框**（`upright_groups`）：有 `rbox` 的事件直接用它摆正时的宽高，中心绕整块中心转回；没有的（一两个字的方块框）由外接正框反解。
  转回用的中心取不动点：摆正的行框并集的中心正好是它，阶段 3 绕这个中心转回去，每个事件的中心就落回检测到的位置。
"""
from __future__ import annotations

import math

TILT_PX = 6.0
"""首尾高差至少这么多像素才转：已知 0° 的字幕带上单次读数的角度误差 p99 约是 atan(它 / 长边)（f5、原神、星铁切片）。"""

TILT_REL = 0.2
"""首尾高差至少是行高的这么多倍才转。单次读数上：假倾斜（f5 名牌、「Gallery」标题、字幕带，原神字幕带）在现行 6 px 门槛上会转的，
这一条摆平 82–100%；真倾斜（f5 辩论屏 ±4°、绝区零 3–35°）留下 96–100%。0.15 时 f5 长行的假倾斜还转一半，0.25 时辩论屏摆平 8%。"""

FLOOR = 0.3
"""外接正框反解出来的宽高（`solve`）不小于原框的这个比例：框里只有一两个字、宽高差不多时，反解会解出很小甚至负的数。"""

PIVOT_TOL = 0.01
"""不动点迭代停下的位移（px）：行框只留一位小数，这里再小一个量级。"""

PIVOT_ITERS = 60
"""不动点迭代的上限：±45° 里每次偏差至少缩到 0.77 倍，几百 px 的初始偏差 40 次左右到 `PIVOT_TOL`。"""


def block_roll(evs: list[dict]) -> float | None:
    """成员事件 `rbox` 的角度按长边平方加权平均；没有一个事件带 `rbox` 时是 None。"""
    num = den = 0.0
    for e in evs:
        rb = e.get("rbox")
        if rb:
            w = max(rb[2], rb[3]) ** 2
            num, den = num + w * rb[4], den + w
    return num / den if den else None


def line_height(evs: list[dict]) -> float:
    """整块的行高：成员事件里长边最长的那个 `rbox` 的短边（加权平均里占主导的就是它；竖列归到 ±45° 之后短边是列宽）；没有 `rbox` 是 0。"""
    rbs = [e["rbox"] for e in evs if e.get("rbox")]
    return min(max(rbs, key=lambda rb: max(rb[2], rb[3]))[2:4]) if rbs else 0.0


def snap(roll: float, rows: list[list[float]], height: float = 0.0) -> float:
    """最长那行（行框的长边 L）转 `roll` 度的首尾高差 L·tan|roll| 不到 max(`TILT_PX`, `TILT_REL` × `height`) 的当 0。"""
    longest = max((max(r[2] - r[0], r[3] - r[1]) for r in rows), default=0.0)
    if longest <= 0 or longest * math.tan(math.radians(abs(roll))) < max(TILT_PX, TILT_REL * height):
        return 0.0
    return roll


def roll_of(evs: list[dict], rows: list[list[float]]) -> float:
    """一块字按检测角该转多少度（`block_roll` 再按 `line_height` `snap`）；没有可信的角度就是 0。"""
    r = block_roll(evs)
    return 0.0 if r is None else snap(r, rows, line_height(evs))


def solve(box: list[float], roll: float) -> tuple[float, float]:
    """转过 `roll` 度的矩形的外接正框 -> 摆正时的宽高：`W = w·cos + h·sin`、`H = h·cos + w·sin` 解回去（除以 cos 2θ），不小于原框的 `FLOOR`。"""
    a = math.radians(roll)
    c, s, c2 = math.cos(a), abs(math.sin(a)), math.cos(2 * a)
    W, H = box[2] - box[0], box[3] - box[1]
    return max((W * c - H * s) / c2, FLOOR * W), max((H * c - W * s) / c2, FLOOR * H)


def upright_groups(groups: list[tuple[list[float], list[dict]]], roll: float) -> list[list[float]]:
    """一块字的各行 `(外接正框, 行内事件)` -> 摆正时的行框（整块转 `roll` 度之前的样子），顺序不变。`roll` 为 0 时原样返回行框。

    行框是行内各事件摆正的框的并集：带 `rbox` 的取它的中心和宽高，不带的由外接正框反解（`solve`）；行里一个事件都没有的反解行框本身。
    各中心绕整块中心转回 −roll。整块中心取不动点（迭代到挪不到 `PIVOT_TOL` px，每次偏差缩成 2·sin(roll/2) 倍，±45° 里不到 0.77）：摆正的行框并集的中心就是它，
    阶段 3 绕行框并集的中心写 `\\org`，转回去以后每个事件的中心正好落回检测到的位置。"""
    if not roll or not groups:
        return [list(b) for b, _ in groups]
    a = math.radians(roll)
    ca, sa = math.cos(a), math.sin(a)
    parts = []                                   # 每行：[(中心 x, 中心 y, 宽, 高)]，屏幕坐标
    for box, evs in groups:
        ps = []
        for e in evs or [{"box": box}]:
            rb = e.get("rbox")
            if rb:
                ps.append((rb[0], rb[1], rb[2], rb[3]))
            else:
                b = e["box"]
                ps.append(((b[0] + b[2]) / 2, (b[1] + b[3]) / 2, *solve(b, roll)))
        parts.append(ps)
    xs = [b[0] for b, _ in groups] + [b[2] for b, _ in groups]
    ys = [b[1] for b, _ in groups] + [b[3] for b, _ in groups]
    cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
    for _ in range(PIVOT_ITERS):
        rows = []
        for ps in parts:
            bs = []
            for px, py, w, h in ps:
                dx, dy = px - cx, py - cy
                # 画面 y 朝下，逆时针转 θ 是 (x, y) -> (x·cos + y·sin, −x·sin + y·cos)；转回去取逆
                ux, uy = cx + dx * ca - dy * sa, cy + dx * sa + dy * ca
                bs.append((ux - w / 2, uy - h / 2, ux + w / 2, uy + h / 2))
            rows.append([min(b[0] for b in bs), min(b[1] for b in bs), max(b[2] for b in bs), max(b[3] for b in bs)])
        nx = (min(r[0] for r in rows) + max(r[2] for r in rows)) / 2
        ny = (min(r[1] for r in rows) + max(r[3] for r in rows)) / 2
        if abs(nx - cx) < PIVOT_TOL and abs(ny - cy) < PIVOT_TOL:
            break
        cx, cy = nx, ny
    return [[round(v, 1) for v in r] for r in rows]


def groups_of(rows: list[list[float]], evs: list[dict]) -> list[tuple[list[float], list[dict]]]:
    """行框和一组事件 -> `upright_groups` 的输入：每个事件归到框中心所在（不在任何一行里时离得最近）的那一行。"""
    out: list[tuple[list[float], list[dict]]] = [(list(r), []) for r in rows]
    if not rows:
        return out
    for e in evs:
        b = e["box"]
        x, y = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
        k = min(range(len(rows)), key=lambda i: (max(rows[i][0] - x, 0, x - rows[i][2]) ** 2
                                                 + max(rows[i][1] - y, 0, y - rows[i][3]) ** 2))
        out[k][1].append(e)
    return out


def tilt(rows: list[list[float]], evs: list[dict]) -> tuple[list[list[float]], float]:
    """叠加条目的 `(行框, 事件)` -> `(摆正的行框, roll)`，角度按检测（`roll_of`）；不转时行框原样返回。"""
    roll = roll_of(evs, rows)
    return (upright_groups(groups_of(rows, evs), roll), roll) if roll else (rows, 0.0)
