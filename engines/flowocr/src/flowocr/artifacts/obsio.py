"""阶段 1 的 obs（`run_ocr2` 写的 jsonl：首行 `{"_meta": …}`，之后一行一个观测）整份读进来的入口。

**逐行解析、只留要的字段**（resource 计划第 2 步，2026-10-05）：原来 `read_text` + `splitlines` + 全量 `json.loads`，
整份文本、行列表、字典三份同时在内存里；`poly`、`edge`、`frame` 这几个键阶段 2 建 run 用不到，却占了字典的大头。
zzz 整片 523 k 条时读入就要 1.48 GB（文本 0.23 + 行 0.23 + 字典 1.0）。

只读部分时刻、或只要 `edge` 的读法（`refine_boundaries`、`gamescript.obs_texts`、`ptsclock`）本来就是自己流式读，不走这里。
"""
from __future__ import annotations

import json
import math
from pathlib import Path

RUN_FIELDS = ("t_us", "box", "text", "conf", "reused", "probe")
"""`build_tracks.build_runs`（连同它调的 `rejoin_split_lines` / `estimate_shift`）读的字段（`reused` 和 `probe` 只在为真时出现，缺了就是假；`probe` 是阶段 1 按旧框补读的行，只当续接证据）。
那边多读一个键要加在这里，不然投影把它丢掉、`.get` 静默拿到 None——守卫从源码扫这几个函数读的键，必须是它的子集。"""


RBOX_RATIO = 2.0
"""转过的框只认长短边比 ≥ 这个数的（倾斜角计划的读数）：方块框（一两个字）上边可能是任一条边，角度差整 90° 或乱跳；
比 2–3 的单次读数误差 p99 约 4°，再长就快速收窄（p99 ≈ atan(6 px / 长边)）。
读数还要有 ≥ 2 个非空白字（`read_rboxes`）：一个字的框长短边比再大也说明不了行往哪走——f5 上一处 UI 的斜杠被读成「A」「1」「一」，测出 45°。"""


def poly_rbox(poly) -> tuple[float, float, float, float, float] | None:
    """检测的四点框（`extract.detpost.get_mini_boxes` 的顺序：左上、右上、右下、左下）-> `(cx, cy, w, h, deg)`：
    中心、摆正时的宽高（`w` 是上边长，竖排的一列 `w < h`）、角度（上边相对水平，**逆时针为正**，同 ASS `\\frz`；
    竖条也取上边，短边的倾斜就是整列的倾斜）。长短边比不到 `RBOX_RATIO` 的返回 None。

    角度归到 ±45° 里（超出的宽高对调、角度差 90°，是同一个矩形）：`get_mini_boxes` 先按 x 排序再定哪条是上边，
    长短边比 k 的竖条一斜过 atan(1/k)（k = 10 时约 6°）就把长边当成上边，读成 `(长, 短, ∓84°)`，下游会把整列当横排再转 84°。
    代价是真的斜过 45° 的横排会被读成斜着的竖排：几何上分不出，按竖排的列、横排的行都不会斜过 45° 算（f5 整片 1.4 万个带角度的事件里只有 1 个过 45°）。"""
    if not poly or len(poly) != 4:
        return None
    (x0, y0), (x1, y1), (x2, y2), (x3, y3) = poly
    w, h = math.hypot(x1 - x0, y1 - y0), math.hypot(x3 - x0, y3 - y0)
    if min(w, h) <= 0 or max(w, h) < RBOX_RATIO * min(w, h):
        return None
    deg = -math.degrees(math.atan2(y1 - y0, x1 - x0))
    if abs(deg) > 45:
        w, h, deg = h, w, deg - math.copysign(90, deg)
    return ((x0 + x1 + x2 + x3) / 4, (y0 + y1 + y2 + y3) / 4, w, h, deg)


def read_rboxes(path: str | Path, min_conf: float = 0.0) -> dict[int, list[tuple[str, tuple, tuple]]]:
    """逐行读 obs，只留**转过的框可信**的读数（`poly_rbox`，且 ≥ 2 个非空白字，见 `RBOX_RATIO`）：`{t_us: [(text, box, rbox)]}`，补读行不要。
    `read_obs` 为省内存不留 `poly`；建轨出事件时按 run 的逐票时刻和文字回来查（`build_tracks.event_rbox`）。"""
    out: dict[int, list[tuple[str, tuple, tuple]]] = {}
    with open(path, encoding="utf-8") as f:
        f.readline()
        for line in f:
            if not line.strip():
                continue
            o = json.loads(line)
            if o["conf"] < min_conf or is_probe(o) or len("".join(o["text"].split())) < 2:
                continue
            rb = poly_rbox(o.get("poly"))
            if rb is not None:
                out.setdefault(o["t_us"], []).append((o["text"], tuple(o["box"]), rb))
    return out


def is_probe(o: dict) -> bool:
    """阶段 1 按旧框补读的行（`run_ocr2 --reuse-probe`）：不是 det 框出来的读数，只给建轨的事后续接当"字还在"的证据。
    **读 obs 当读数用的地方都要跳过它**（匹配器取 OCR 原文、疑似漏字幕判断器搜读数、回抠的读数点）；建 run 的输入由 `build_runs` 自己分开。"""
    return bool(o.get("probe"))


def read_obs(path: str | Path, min_conf: float = 0.0,
             fields: tuple[str, ...] = RUN_FIELDS) -> tuple[dict, list[dict]]:
    """`(_meta, 观测列表)`：观测按文件顺序，只留 `fields` 里出现过的键，`conf < min_conf` 的不要。"""
    obs: list[dict] = []
    with open(path, encoding="utf-8") as f:
        meta = json.loads(f.readline())["_meta"]
        for line in f:
            if not line.strip():
                continue
            o = json.loads(line)
            if o["conf"] >= min_conf:
                obs.append({k: o[k] for k in fields if k in o})
    return meta, obs
