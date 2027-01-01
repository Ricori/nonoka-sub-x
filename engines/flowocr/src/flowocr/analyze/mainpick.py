"""主轨挑 run 组合（`build_tracks`，main-runs 计划）：区域只给种子，主轨成员逐条 run 定。

`build_tracks` 先选种（`pick_main`，照旧按区域整块分挑）、取种子区域的核心定主带、给每条 run 判几何档
（`main_tiers`：标准档 `in` / 边缘档 `edge` / 出带 `out`），再交给这里的 `pick`：

1. 面板区域（`panel_regions`）：非种子区域落在带上的 run 过半同时有 ≥ `PANEL_ROWS` 行可见的（阅读界面、技能说明、社交动态、论坛帖），
   其中同时可见 ≥ `PANEL_ROWS` 行的 run 不进主轨、不另加标，照旧分组；
2. 落在带上（含边缘档）的 run 过"像台词"的门（`gate`）：强信号 → 确信是 UI（挡出、照旧分组，`group_why` 记信号名）；
   弱信号 ≥ 2 个 → 挡出、进 `near_main`；1 个 → 进主轨、打 `main_doubt`；0 个 → 进主轨；
3. 种子区域自己几何出带的成员按边缘档过强信号，过了的进 `ui`，其余进 `near_main`（原因 `off_band`）；
4. 前后同位救回（`momentum`）：门挡掉的短 run（`near`，或强信号只由 `SOFT` 凑成的 `ui`），前后各有一行主轨正文和它起笔同位的，
   进主轨、打 `main_doubt`（`main_why` 照记门给的信号）。门只看这一条 run 自己，位置的惯性要看前后。

门只用切 cue 之前就有、和主轨无关的信号（在框位上算，同 `uigate.footprints`，但不跳过字幕带上的框位）：
不读名牌标、框位 UI 标、注音标（它们在后面才算，名牌以后还要读主轨成员），也不读 `junk`（回抠之后才算、特征里有"在不在主轨上"）。
在屏时长、同时可见行数都用回抠之前的采样跨度。常数出自 P1 的离线读数（main-runs 计划的读数记录），没有另调。

结论只在内存里（`Pick`）；写进事件的 `main` / `main_doubt` / `main_why` 和 `near_main` 分组等主轨切好、回抠结算之后由 `build_tracks`、`offmain` 做。
"""
from __future__ import annotations

import bisect
import re
import statistics
from collections import defaultdict
from dataclasses import dataclass, field

from flowocr import textfold
from flowocr.artifacts import evalkit, tracksio
from flowocr.analyze import offmain, uigate

EDGE = (3.0, 0.6, 1.7)
"""边缘档：中心 y 差 ≤ 3 倍主带字高、字高比 0.6–1.7（`member_in_band` 照旧放宽贴着主带行的高字）。只过它、没过标准档的 run 带弱信号 `edge`。"""

SHORT = 2
"""弱信号 `short`：内容字（`evalkit.content_len`）≤ 这么多。"""

STATIC_WINS = 3
STATIC_WIN_US = 60_000_000
"""弱信号 `static`：同一框位里同一句（数字折成 0、去空白，`uigate._fold`）出现在 ≥ `STATIC_WINS` 个 `STATIC_WIN_US` 窗里。"""

BRIEF_US = 600_000
"""弱信号 `brief`：在屏（采样到的帧数 × 采样间隔，回抠之前）不到这么久。"""

HUD_DIG, HUD_CLEN = 0.3, 6
"""强信号 `hud`：所在框位数字占比的中位数 ≥ `HUD_DIG`、内容字的中位数 ≤ `HUD_CLEN`（`ui_footprints` 动态 HUD 那条去掉时间占比和带内放行）。"""

PANEL_ROWS = 5
"""面板：同时可见 ≥ 这么多行（对话框最多名字 + 3 行正文 = 4 行）。区域判定和区域里挡哪些 run 用同一个数。"""

PANEL_SHARE = 0.5
"""面板区域：区域里落在带上的 run 至少这么多是面板样（同时可见 ≥ `PANEL_ROWS` 行）。"""

NAME_OVERLAP = 0.5
"""名字豁免：和一行正文同时在场（时间重叠 ≥ 自己时长的这么多）、挂在它上面（`tracksio.name_over_body`）。"""

MOMENTUM_US = 10_000_000
MOMENTUM_X, MOMENTUM_Y = 1.0, 0.5
"""前后同位（momentum）：一条被门挡掉的短 run，前后 `MOMENTUM_US` 内各有一行进了主轨的正文（内容字 ≥ `uigate.BODY_CLEN`）
和它起笔同位——左上角（左对齐）或中心（居中）横向差 ≤ `MOMENTUM_X` 个字高、纵向差 ≤ `MOMENTUM_Y` 个字高，字高比在 `EDGE` 的范围里——
就救回主轨、打 `main_doubt`。字幕位置有惯性：同一处前一句、后一句都是台词，中间那条短的多半也是（《魔裁》对话框里的「え？」「ぐっ……！？」）。"""

TYPEWRITER_GAP = 2
"""救回时，收屏后这么多个采样间隔内上屏、开头就是它的同位正文，说明它是那一句打字机首帧的碎片（`momentum`）。"""

SOFT = frozenset(("edge", "short", "static", "brief"))
"""只由这几个信号凑成的强信号（`static` + `short`、闪字、`edge` + 短 / 常驻）可以被前后同位救回；`numeric`、`hud` 不救。"""

WHY = tracksio.MAIN_WHY
"""`main_why` 的封闭枚举（契约在 `tracksio`）。`junk` 是主轨切好、回抠之后事后补的（`junk_doubt`），门不出。"""

DIGIT = re.compile(r"\d")


def numeric(text: str) -> bool:
    """有数字、没有字母（同 `offmain` 的 `numeric`）。"""
    return bool(DIGIT.search(text)) and not offmain.LETTER.search(text)


def footprint_signals(runs: list) -> list[dict]:
    """全片 run 按 `uigate.footprints` 聚框位（同 `ui_footprints`：`w = n_obs`），每条 run 拿到所在框位的
    `clen` / `dig`（`uigate.text_stats`）和 `same_wins`：同一框位里同一句出现在多少个 `STATIC_WIN_US` 窗里。"""
    items = [uigate.Item(tuple(r.box), r.t_start, r.t_end, r.text, key=i, w=max(1, r.n_obs)) for i, r in enumerate(runs)]
    out: list[dict] = [{}] * len(runs)          # 每条 run 都落在某个框位里，下面逐个换成自己框位的那份
    for fp in uigate.footprints(items):
        clen, dig = uigate.text_stats([it.text for it in fp.items])
        wins: dict[str, set[int]] = defaultdict(set)
        for it in fp.items:
            wins[uigate._fold(it.text)].add(it.t0 // STATIC_WIN_US)
        for it in fp.items:
            out[it.key] = {"clen": clen, "dig": dig, "same_wins": len(wins[uigate._fold(it.text)])}
    return out


def hung_names(runs: list, cand: list[int]) -> set[int]:
    """`cand` 里"挂在一行正文上的名字"：自己不到正文长度（内容字 < `uigate.BODY_CLEN`），同时在场的某条正文长度的 run
    和它是 `tracksio.name_over_body` 的形状。只看几何和同屏，不看名牌标、不看主轨。"""
    bucket = 10_000_000
    bodies: dict[int, list[int]] = defaultdict(list)
    for j, r in enumerate(runs):
        if evalkit.content_len(r.text) >= uigate.BODY_CLEN:
            for k in range(r.t_start // bucket, r.t_end // bucket + 1):
                bodies[k].append(j)
    out = set()
    for i in cand:
        r = runs[i]
        if evalkit.content_len(r.text) >= uigate.BODY_CLEN:
            continue
        dur = max(1, r.t_end - r.t_start)
        seen: set[int] = set()
        for k in range(r.t_start // bucket, r.t_end // bucket + 1):
            for j in bodies.get(k, ()):
                if j == i or j in seen:
                    continue
                seen.add(j)
                b = runs[j]
                if min(r.t_end, b.t_end) - max(r.t_start, b.t_start) >= NAME_OVERLAP * dur and tracksio.name_over_body(r.box, b.box):
                    out.add(i)
                    break
            if i in out:
                break
    return out


def co_rows(runs: list, ids: list[int], skip: set[int]) -> dict[int, int]:
    """区域里每条 run 同时可见的行数（含自己）：同区域、时间重叠 ≥ 自己时长一半的 run（`skip` 里的挂着的名字除外），
    按 cy 以区域中位字高的一半聚行。起止用回抠之前的（建轨时 run 上的就是采样级的）。"""
    if not ids:
        return {}
    hs = statistics.median(runs[i].h for i in ids) or 1
    span = 10_000_000                                  # 比它长的 run 另列，按起点二分只看 [起点 - span, 终点) 里开始的
    order = sorted(ids, key=lambda i: runs[i].t_start)
    starts = [runs[i].t_start for i in order]
    long = [i for i in order if runs[i].t_end - runs[i].t_start > span]
    out = {}
    for i in ids:
        a0, a1 = runs[i].t_start, runs[i].t_end
        dur = max(1, a1 - a0)
        near = order[bisect.bisect_left(starts, a0 - span):bisect.bisect_left(starts, a1)]
        near += [j for j in long if runs[j].t_start < a0 - span]
        ys = [runs[i].cy]
        for j in near:
            if j == i or j in skip:
                continue
            b0, b1 = runs[j].t_start, runs[j].t_end
            if b1 > a0 and min(a1, b1) - max(a0, b0) >= 0.5 * dur:
                ys.append(runs[j].cy)
        ys.sort()
        out[i] = 1 + sum(1 for a, b in zip(ys, ys[1:]) if b - a > 0.5 * hs)
    return out


def panel_regions(runs: list, cand: list[int], region_of: list[int], region_ids: dict[int, list[int]], seed: int,
                  names: set[int]) -> tuple[set[int], dict[int, int]]:
    """非种子区域的面板判定，只看落在带上的 run（`cand`）：其中 ≥ `PANEL_SHARE` 的同时可见 ≥ `PANEL_ROWS` 行就是面板区域。
    返回 (面板区域, 这些 run 的同时可见行数)。"""
    by: dict[int, list[int]] = defaultdict(list)
    for i in cand:
        if region_of[i] != seed:
            by[region_of[i]].append(i)
    out, crow = set(), {}
    for ri, band in by.items():
        cr = co_rows(runs, region_ids[ri], names)
        crow.update({i: cr[i] for i in band})
        if sum(cr[i] >= PANEL_ROWS for i in band) >= PANEL_SHARE * len(band):
            out.add(ri)
    return out, crow


def gate(r, tier: str, m: dict, name: bool, frame_us: int) -> tuple[str, list[str]]:
    """"像台词"的门（P1 的 E_ex）。返回 (结果, 原因)：`ui`（确信是 UI，原因是强信号）/ `near`（弱信号 ≥ 2）/ `doubt`（弱信号 1 个）/ `in`。
    `name`：挂在一行正文上的名字（`hung_names`），不吃 `short` / `static`。"""
    is_short = evalkit.content_len(r.text) <= SHORT and not name
    is_static = m["same_wins"] >= STATIC_WINS and not name
    is_brief = r.n_obs * frame_us < BRIEF_US
    if numeric(r.text):
        return "ui", ["numeric"]
    if m["dig"] >= HUD_DIG and m["clen"] <= HUD_CLEN:
        return "ui", ["hud"]
    if is_static and is_short:
        return "ui", ["static", "short"]
    if is_short and is_brief:                         # 闪字（纯标点也算：真台词的「…！！！」靠前后同位救回，不放进 near_main 弄脏副轨）
        return "ui", ["short", "brief"]
    if tier == "edge" and (is_short or is_static):
        return "ui", ["edge", "short" if is_short else "static"]
    weak = [w for w, on in (("edge", tier == "edge"), ("short", is_short), ("static", is_static), ("brief", is_brief)) if on]
    if len(weak) >= 2:
        return "near", weak
    return ("doubt", weak) if weak else ("in", [])


@dataclass
class Pick:
    """挑选的结论（只在内存里）。`outcome` 的键是 run 下标：落在带上（含边缘档）的 run 和种子区域出带的成员，
    值是 `in` / `doubt`（进主轨）、`near`（挡出、进 `near_main`）、`ui`（确信是 UI）、`panel`（面板区域里的面板样 run）。"""
    outcome: dict[int, str] = field(default_factory=dict)
    why: dict[int, list[str]] = field(default_factory=dict)
    panel: set[int] = field(default_factory=set)
    rescued: set[int] = field(default_factory=set)
    """门挡掉、又被前后同位（`momentum`）救回主轨的 run（结果已改成 `doubt`，`why` 留着门给的信号）。"""

    @property
    def members(self) -> set[int]:
        return {i for i, o in self.outcome.items() if o in ("in", "doubt")}

    def of(self, kind: str) -> dict[int, list[str]]:
        """结果是 `kind` 的 run → 原因。"""
        return {i: self.why[i] for i, o in self.outcome.items() if o == kind}


def same_anchor(a, b) -> bool:
    """两条横排 run 起笔同位：字高比在 `EDGE` 的范围里，左上角或中心横向差 ≤ `MOMENTUM_X`、纵向差 ≤ `MOMENTUM_Y` 个字高（按 `a` 的字高）。
    有一条是竖排的列（`tracksio.vertical_line`）就不算：竖排的"字高"是列宽，这套几何对它没有意义。"""
    if tracksio.vertical_line(a.box, a.text) or tracksio.vertical_line(b.box, b.text):
        return False
    ha, hb = a.box[3] - a.box[1], b.box[3] - b.box[1]
    if ha <= 0 or hb <= 0 or not EDGE[1] <= ha / hb <= EDGE[2]:
        return False
    dx, dy = MOMENTUM_X * ha, MOMENTUM_Y * ha
    left = abs(a.box[0] - b.box[0]) <= dx and abs(a.box[1] - b.box[1]) <= dy
    mid = (abs((a.box[0] + a.box[2]) - (b.box[0] + b.box[2])) <= 2 * dx
           and abs((a.box[1] + a.box[3]) - (b.box[1] + b.box[3])) <= 2 * dy)
    return left or mid


def leads_into(short: str, body: str) -> bool:
    """`short` 是不是 `body` 的开头（打字机首帧的碎片）：`short` 的内容字（`textfold.content_chars`）和 `body` 开头的同样多个
    逐位比，至少一半对得上（1 字要相同；2 字容一个 OCR 读错，`八ハ` / `ハハッ…`）。没有内容字的不算。"""
    a, b = textfold.content_chars(short), textfold.content_chars(body)
    return bool(a) and 2 * sum(x == y for x, y in zip(a, b)) >= len(a)


def momentum(runs: list, p: Pick, cand: list[int], frame_us: int, skip: set[int] = frozenset()) -> set[int]:
    """前后同位救回（模块说明第 4 步）：结果是 `near`、或强信号全在 `SOFT` 里的 `ui` 的 run（`skip` 里的除外），
    前后 `MOMENTUM_US` 内各有一行进了主轨的正文和它 `same_anchor`。正文 = 门判 `in` / `doubt`、内容字 ≥ `uigate.BODY_CLEN`；起止用回抠之前的。

    "前一句" 要在它上屏之前收屏、"后一句" 要在它收屏之后上屏（各容一个采样间隔 `frame_us`），间隔不超过 `MOMENTUM_US`：
    和它同时在屏的正文是同一处同一句的另一份读数，不是前后句。
    **紧接着（`TYPEWRITER_GAP` 个采样间隔内）上屏、开头就是它的那行正文（`leads_into`）在的话不救**：它是那一句打字机首帧的碎片
    （「ん」→「んだから、報告する…」），不是夹在两句中间的短台词（peer 审 P2：G3 用途 2 十四段 83 个救回里 71 个是这类）。"""
    body = sorted((i for i in cand if p.outcome[i] in ("in", "doubt")
                   and evalkit.content_len(runs[i].text) >= uigate.BODY_CLEN), key=lambda i: runs[i].t_start)
    starts = [runs[i].t_start for i in body]
    span = MOMENTUM_US                                  # 比这长的正文另列（同 `co_rows`），按起点二分只看附近开始的
    long = [i for i in body if runs[i].t_end - runs[i].t_start > span]
    out = set()
    for i in cand:
        o = p.outcome[i]
        if i in skip or not (o == "near" or (o == "ui" and set(p.why[i]) <= SOFT)):
            continue
        r = runs[i]
        lo, hi = r.t_start + frame_us, r.t_end - frame_us   # 前一句收屏不晚于 lo、后一句上屏不早于 hi
        # ⚠ 已知缺口（Neon 外审，没修）：只读到一个采样点的 run（`t_end = t_start + frame_us`）上 `lo == t_end`、`hi == t_start`，
        # 那一刻同时在屏、起笔同位的正文也会被当成前一句 / 后一句，违背上面的约定。修要夹紧到 run 自己的跨度里、重跑用途 2 和《魔裁》的尺（后续事项）
        k = bisect.bisect_left(starts, r.t_start)
        before = body[bisect.bisect_left(starts, r.t_start - MOMENTUM_US - span):k]
        before += [j for j in long if runs[j].t_start < r.t_start - MOMENTUM_US - span]
        if not any(r.t_start - MOMENTUM_US <= runs[j].t_end <= lo and same_anchor(r, runs[j]) for j in before):
            continue
        after = [j for j in body[bisect.bisect_left(starts, hi):bisect.bisect_right(starts, r.t_end + MOMENTUM_US)]
                 if j != i and same_anchor(r, runs[j])]
        if after and not any(runs[j].t_start <= r.t_end + TYPEWRITER_GAP * frame_us and leads_into(r.text, runs[j].text)
                             for j in after):
            out.add(i)
    return out


def pick(runs: list, tier: list[str], region_of: list[int], region_ids: dict[int, list[int]], seed: int, frame_us: int) -> Pick:
    """逐条定主轨成员（模块说明的四步；面板在救回之前判，面板行不当救回的参照、面板样的 run 也不救）。
    `tier`：每条 run 的几何档（`build_tracks.main_tiers`）；`region_of`：run 所在区域（不在任何区域的是 -1，不参加）。"""
    cand = [i for i, t in enumerate(tier) if t != "out" and region_of[i] >= 0]
    seed_out = [i for i in region_ids[seed] if tier[i] == "out"]
    fp = footprint_signals(runs)
    names = hung_names(runs, cand + seed_out)
    p = Pick()
    for i in cand:
        p.outcome[i], p.why[i] = gate(runs[i], tier[i], fp[i], i in names, frame_us)
    for i in seed_out:                                 # 种子区域出带的成员：按边缘档过强信号，其余进 near_main；不参加救回
        o, w = gate(runs[i], "edge", fp[i], i in names, frame_us)
        p.outcome[i], p.why[i] = ("ui", w) if o == "ui" else ("near", ["off_band"])
    p.panel, crow = panel_regions(runs, cand, region_of, region_ids, seed, names)
    panel_like = {i for i in cand if region_of[i] in p.panel and crow[i] >= PANEL_ROWS}
    for i in panel_like:
        if p.outcome[i] in ("in", "doubt", "near"):
            p.outcome[i], p.why[i] = "panel", []
    p.rescued = momentum(runs, p, cand, frame_us, panel_like)
    for i in p.rescued:
        p.outcome[i] = "doubt"
    return p


def junk_doubt(doc: dict) -> int:
    """主轨成员（带 `main` 标）里"不是字"的分高的（`junk` ≥ `offmain.JUNK_T`，`textscore`）补打 `main_doubt`、`main_why` 加 `junk`。
    只打标、不改成员。返回补了几个事件。"""
    n = 0
    for ev in doc["events"]:
        fl = ev.get("flags") or []
        if "main" not in fl or ev.get("junk", 0.0) < offmain.JUNK_T:
            continue
        if "main_doubt" not in fl:
            fl.append("main_doubt")
        why = set(ev.get("main_why") or ()) | {"junk"}
        ev["main_why"] = [w for w in WHY if w in why]
        n += 1
    return n
