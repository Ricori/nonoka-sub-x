"""inpainting 路线要抹哪里：从叠加 ASS 读阶段 4 打了标的矩形，给出每一帧在屏的矩形和要抹的部分（视频像素）。

* 新路（阶段 4 按 `plate_src=erase` 出的稿，`FlowOCR Typeset` 里有裸词 `erase`）：读擦除标记（`Comment:` 行，Effect `fo-fx|erase`），
  画出来的底板（`fo-fx|plate`，译文的薄底）留在要烧的行里照常画。
* 旧路（别的稿，含改版之前的阶段 4 出的）：把画出来的底板（`fo-fx|plate`）当擦除范围，不画它们。

* 矩形：绘图的宽高加 `\\pos` / `\\move` 的位置，`\\move` 按它的时段线性插值（行解析和插值用 `typeset.platecolor.Ev`）；
  转过的行的打字机底板靠 `\\fscx` 从左沿拉长（`typeset.grow.scale_parts`），宽按这一刻的 `\\fscx` 算。
* 转过的行（`\\org(…)\\frz…`）：矩形绕转轴转过去，是一个凸四边形（`Poly`）；没转的照旧是整数矩形 `(x0, y0, x1, y1)`。
* 要抹的部分：矩形（或四边形）∩ 那一刻的 `\\clip`。没转的打字机靠 `\\t(a,b,\\clip(…))` 把裁剪框一段段拉宽，`\\t` 里线性插值；
  `\\clip` 是屏幕坐标、不随 `\\move` 走。没有 `\\clip` 就是整块，裁剪框是空的、`\\fscx` 是 0 就这一刻不抹。
  转过的行的 `\\clip` 是静态的外接框上限（`typeset.core.turn_limit`，抹"转过的矩形 ∩ 外接框"），在屏的整块也按它裁。
* 提前量 `LEAD`：底板出现前这么多秒就算在屏、消失后多算这么多秒（底板的时间来自 OCR 采样，原文可能比底板早出、晚消；多抹的只是还没出字的背景）。
  在屏的底板（分组、推理、沿用）和要抹的部分用同一个在屏时段，但**裁剪框、`\\fscx` 和位置一律取当前时刻**：
  * 裁剪框：阶段 4 的打字机底板已经领先原文一个行高（`typeset.core.GROW_LEAD`），采样级的时刻也已往前放过一个采样间隔（阶段 3 `grow_times`）；
    再按 `LEAD` 之后的裁剪框展开会让涂抹区跑在原文前面一大截（gi-s2 20.0 s：一行 1.1 s 打完 1226 px，涂抹区右沿 1473、原文右沿 1184），
    多抹的那截背景被修补器换掉、看得出来（owner 2026-11-04 看烧片）。底板出现之前那段（`ms < 0`）是起始的裁剪框，打字机一般是空的、不抹。
  * 位置（`\\move`）：要抹的部分必须落在这一刻的矩形里，不然移动的底板会抹到原文前面去、把原文留下。
* 坐标：ASS 的 PlayRes 按比例换成视频像素（阶段 3 写的 PlayRes 就是视频尺寸，比例一般是 1），四舍五入到整数。
* 只认标，不按长相认：扩展效果画的框也是绘图，不该抹。稿里没有标却有绘图（旧阶段 4 出的）、或者标着的行不是一整块矩形
  （阶段 4 的底板取色把底板换成了小格）都报错，不静默地什么都不抹。
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from flowocr.typeset import assfile, core, platecolor

LEAD = 0.25

SCALE_INIT = re.compile(r"\\fscx([\d.]+)")
SCALE_STEP = re.compile(r"\\t\((\d+),(\d+),\\fscx([\d.]+)\)")
"""转过的行的打字机底板的 `\\fscx` 链（`typeset.grow.scale_parts`；百分比可以带小数）。"""


@dataclass(frozen=True)
class Poly:
    """转过的行要抹的范围：凸多边形的顶点（视频像素，整数），按顺序。`box` 是外接矩形（右、下沿不含）。"""
    pts: tuple[tuple[int, int], ...]

    @property
    def box(self) -> tuple[int, int, int, int]:
        xs, ys = [p[0] for p in self.pts], [p[1] for p in self.pts]
        return min(xs), min(ys), max(xs) + 1, max(ys) + 1


def box_of(r) -> tuple[int, int, int, int]:
    """矩形本身，或多边形的外接矩形。"""
    return r.box if isinstance(r, Poly) else r


def scale_at(text: str, ms: float) -> float:
    """这一行 `ms` 毫秒（相对行起点）时的 `\\fscx`（比例，1 是原宽）：起始值再按 `\\t(a,b,\\fscx…)` 逐段线性插值；没写是 1。"""
    m = SCALE_INIT.search(text)
    if not m:
        return 1.0
    v = float(m[1])
    for tm in SCALE_STEP.finditer(text):
        a, b, dst = float(tm[1]), float(tm[2]), float(tm[3])
        if ms >= b:
            v = dst
        elif ms > a:
            v += (dst - v) * (ms - a) / (b - a)
            break
        else:
            break
    return v / 100


def clip_at(text: str, ms: float) -> list[float] | None:
    """这一行 `ms` 毫秒时的 `\\clip` 矩形（`\\t` 里线性插值）；没写是 None。"""
    m = platecolor.CLIP_INIT.search(text)
    if not m:
        return None
    c = [float(v) for v in m.groups()]
    for tm in platecolor.CLIP_STEP.finditer(text):
        a, b, *dst = (float(v) for v in tm.groups())
        if ms >= b:
            c = dst
        elif ms > a:
            u = (ms - a) / (b - a)
            c = [x + (y - x) * u for x, y in zip(c, dst)]
        else:
            break
    return c


def cut(pts: list[tuple[float, float]], r) -> list[tuple[float, float]]:
    """凸多边形裁到矩形 `r` 里（逐条边 Sutherland–Hodgman）；裁空了（含零面积的 `r`、只在边上相切）是空列表。"""
    if r[2] <= r[0] or r[3] <= r[1]:
        return []
    for k, lim, keep in ((0, r[0], 1), (0, r[2], -1), (1, r[1], 1), (1, r[3], -1)):
        out = []
        for i, p in enumerate(pts):
            q = pts[i - 1]
            pin, qin = (p[k] - lim) * keep >= 0, (q[k] - lim) * keep >= 0
            if pin != qin:
                u = (lim - q[k]) / (p[k] - q[k])
                out.append((q[0] + (p[0] - q[0]) * u, q[1] + (p[1] - q[1]) * u))
            if pin:
                out.append(p)
        pts = out
        if not pts:
            return []
    area = sum(p[0] * q[1] - q[0] * p[1] for p, q in zip(pts, pts[1:] + pts[:1]))
    return pts if abs(area) > 1e-6 else []


def region_at(ev: platecolor.Ev, t: float, shown: bool):
    """t 秒时这块底板的范围（ASS 坐标）：`shown` 是这一刻实际画出来的部分（按 `\\fscx`、`\\clip`），否则是在屏的整块；画不出来是 None。
    没转的是矩形 `(x0, y0, x1, y1)`：整块是 `rect_at(t)`，画出来的部分再 ∩ 这一刻的 `\\clip`。
    转过的是四边形的顶点列表：整块是满宽的矩形转过去，画出来的部分按这一刻的 `\\fscx` 取宽；两样都 ∩ `\\clip`（转过的行只有静态的外接框上限）。
    `\\clip` 是屏幕坐标、不随 `\\frz` 转，所以先转再裁。"""
    r = ev.rect_at(t)
    ms = (t - ev.start) * 1000
    tp = core.turn_params(ev.text)
    if tp is None:
        if not shown:
            return r
        c = clip_at(ev.text, ms)
        if c is None:
            return r
        x0, y0, x1, y1 = max(r[0], c[0]), max(r[1], c[1]), min(r[2], c[2]), min(r[3], c[3])
        return (x0, y0, x1, y1) if x1 > x0 and y1 > y0 else None
    if shown:
        k = scale_at(ev.text, ms)
        if k <= 0:
            return None
        r = (r[0], r[1], r[0] + (r[2] - r[0]) * k, r[3])
    pts = core.turned_corners(r, *tp)
    c = clip_at(ev.text, ms)
    pts = cut(pts, c) if c is not None else pts
    return pts if len(pts) >= 3 else None


def shown_at(ev: platecolor.Ev, t: float):
    """t 秒时这块底板实际画出来的部分（`region_at` 的 `shown`）。"""
    return region_at(ev, t, True)


class Plates:
    """按帧序取在屏的底板：事件按"开始 − 提前量"排好，`at(t)` 只往前滑（t 不减），不每帧扫全部底板。
    给出的顺序是稿里的行序（修补器的分组按顺序合并，顺序不同结果可能不同）。"""

    def __init__(self, evs: list[platecolor.Ev], scale: tuple[float, float] = (1.0, 1.0), lead: float = LEAD,
                 modes: frozenset[str] = frozenset(), erase: bool = False):
        self.evs, self.sx, self.sy, self.lead = evs, scale[0], scale[1], lead
        self.erase = erase                      # 新路：按擦除标记抹（`load`）
        # 阶段 4 画了哪几种底板（`[Script Info]` 的 FlowOCR Typeset：行上另写了样式时是 plates_used=…，否则是整份的 plate=…）；读不到是空
        self.modes = modes
        self.sweep = platecolor.Sweep([((ev.start - lead, ev.end + lead), (i, ev)) for i, ev in enumerate(evs)])

    def px(self, r):
        """ASS 坐标 → 视频像素：矩形是整数矩形，顶点列表是 `Poly`。"""
        if isinstance(r, list):
            return Poly(tuple((int(round(x * self.sx)), int(round(y * self.sy))) for x, y in r))
        return (int(round(r[0] * self.sx)), int(round(r[1] * self.sy)), int(round(r[2] * self.sx)), int(round(r[3] * self.sy)))

    def at(self, t: float) -> tuple[list, list]:
        """(在屏底板的范围, 要抹的部分)，视频像素；没转的是整数矩形，转过的是 `Poly`。"""
        on = [ev for _, ev in sorted(self.sweep.at(t), key=lambda x: x[0])]
        rects = [self.px(r) for r in (region_at(ev, t, False) for ev in on) if r is not None]
        shown = [self.px(r) for r in (region_at(ev, t, True) for ev in on) if r is not None]
        return rects, shown


def typeset_words(text: str) -> list[str]:
    """叠加 ASS 的 `[Script Info]` 里 `FlowOCR Typeset` 那一行按空格切开的各项（没有是空）。裸词（`erase`、`tidy`…）精确匹配，别做子串匹配。"""
    info = assfile.loads(text).section("Script Info")
    ts = next((ln.split(":", 1)[1] for ln in (info.lines if info is not None else []) if ln.startswith(core.INFO_KEY + ":")), "")
    return ts.split()


def load(text: str, size: tuple[int, int], lead: float = LEAD) -> tuple[Plates, list[str]]:
    """读叠加 ASS 的全文：返回要抹的矩形（按 PlayRes 换成 `size` 的像素），和要烧的其余各行。
    新路（`erase`）读擦除标记、其余各行去掉擦除标记；旧路读底板、其余各行去掉底板。"""
    doc = assfile.loads(text)
    info = doc.section("Script Info")
    res = {k: float(ln.split(":", 1)[1]) for ln in (info.lines if info is not None else [])
           for k in ("PlayResX", "PlayResY") if ln.startswith(k + ":")}
    pw, ph = res.get("PlayResX", 1920), res.get("PlayResY", 1080)          # 没写时按阶段 4 的口径（libass 自己的默认是 384×288；阶段 4 总会写）
    ws = typeset_words(text)
    words = dict(w.split("=", 1) for w in ws if "=" in w)
    used = words.get("plates_used") or words.get("plate")
    modes = frozenset(used.split(",")) if used else frozenset()
    if "erase" in ws:
        evs, rest = [], []
        for ln in text.splitlines():
            ev = platecolor.parse("Dialogue:" + ln[len("Comment:"):]) if ln.startswith("Comment:") else None
            if ev is not None and ev.fields[8] == core.EFFECT_ERASE:
                evs.append(ev)
            else:
                rest.append(ln)
        return Plates(evs, (size[0] / pw, size[1] / ph), lead, modes, erase=True), rest
    evs, rest, drawn = [], [], 0
    for ln in text.splitlines():
        ev = platecolor.parse(ln)
        if ev is None or ev.fields[8] != core.EFFECT_PLATE:
            rest.append(ln)
            drawn += ev is not None and "\\p1" in ev.text
            continue
        if not platecolor.DRAW.search(ev.text):
            raise ValueError("叠加 ASS 的底板取过色（换成了小格），inpainting 读不出底板的矩形：阶段 4 去掉 --opt plate_color=on、加 --opt plate_src=erase 重出")
        evs.append(ev)
    if not evs and drawn:
        raise ValueError(f"叠加 ASS 里没有打了标（Effect {core.EFFECT_PLATE}）的底板，却有 {drawn} 条绘图：多半是旧版阶段 4 出的，用现在的阶段 4 加 --opt plate_src=erase 重出")
    return Plates(evs, (size[0] / pw, size[1] / ph), lead, modes), rest
