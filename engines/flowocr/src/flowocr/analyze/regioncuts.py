"""自选范围（`--regions`）的时间切点在阶段 2 的查询：建轨（`build_runs`）、横滚拼接（`marquee`）、出入屏截断（`edgeclip`）
判"这两次读数之间有没有切点切到这个框"共用它。切点本身由阶段 1 的 `extract.regions.cuts_us` 从 obs 记的范围重建；
查询放在阶段 2，改它不动阶段 1 的代码身份（obs 复用按整棵 `extract` 校验）。"""
from __future__ import annotations


def cut_hit(cuts, box, lo: int, hi: int) -> int | None:
    """`cuts`（`[(t_us, 那一刻遮罩变了的像素 H×W bool)]`）里，(lo, hi] 中第一个切到这个框的切点（变了的像素落在框里）；没有是 None。"""
    for tc, area in cuts:
        if lo < tc <= hi:
            x0, y0 = max(0, int(box[0])), max(0, int(box[1]))
            if area[y0:max(y0, int(box[3])), x0:max(x0, int(box[2]))].any():
                return tc
    return None
