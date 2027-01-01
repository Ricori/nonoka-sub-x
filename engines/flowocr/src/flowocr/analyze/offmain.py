"""非主轨分组：主轨上看不见的字按事件归进几组，每组一条 `kind="group"` 的轨、一份 `<tag>-offmain-<组>.srt`。

为什么（offmain-groups 计划，owner 2026-12-04 定"区域不动，加分组"）：主轨漏了一句时，人要能在少数几处找到它——
按区域找的话 hikaru 是 41 个区域、41 份 SRT，18 份只有 1 条噪声。聚类照旧、每个区域照旧一条轨；分组只是同一批事件的另一种投影，
不删、不改任何事件和别的轨。

**按事件分，不按区域分**：一个区域里可以既有底部字幕又有黑板菜单（跨窗缝合把它们缝进了同一个区域），区域标签说明不了单条。

只分**不在主轨上看得见**的事件：主轨 cue 里看得见的不分；名牌（`nameplate` 标）不分（`default_main` 已经画）；
只当半截行（cue 的 `partial`）出现的不分（同一行的代表已经在别处）。判的先后见 `annotate` / `classify`，第一条命中的就是它的组。

`near_main`（疑似主轨，main-runs 计划）最先判：在主带上、被"像台词"的门按弱信号挡出主轨的，和种子区域里几何出带、
没有强信号的成员（`flowocr.analyze.mainpick`）。它只装这一类，噪声少：主轨漏了一句时先翻它。框位 UI、注音标了的不进它，照旧进 `ui`；
门的强信号（确信是 UI）挡出的进 `ui`，`group_why` 记 `gate:<信号名>`。
"""
from __future__ import annotations

import re
import statistics
from typing import NamedTuple

from flowocr.artifacts import tracksio

GROUPS = ("near_main", "ui", "speech", "noise", "scene")
"""组名（组轨按这个顺序排）：疑似主轨、疑似 UI / 常驻字、疑似台词、疑似识别噪声（不是字）、画面字。判的先后：near_main（`annotate`），然后 `classify` 的 ui、noise、speech、scene。"""

UI_LABELS = ("ui-static", "static-overlay", "clock")
"""区域标签是这几个的，事件归 `ui`（区域标签只在这里和 `speech` 的无主轨回退里当判据，别处只当标签）。"""

SPEECH_LABELS = ("subtitle", "dialogue-or-caption")
"""没有主轨时 `speech` 的回退判据：区域标签是能当正文轨的那两个（同 `build_tracks.MAIN_LABELS`）。"""

BAND_Q = 0.05
"""字幕带的范围取主轨上看得见的行框的分位数：上沿取 `BAND_Q` 分位、下沿取 `1 - BAND_Q` 分位（左右同理），挡住主轨里零星的错行把带撑大。"""

SPEECH_H = (0.25, 3.5)
"""`speech` 的字高比门（相对主轨行的中位字高）。

为什么不用主带的判据（`build_tracks.in_band`：中心 y 差 ≤ 3 倍字高、字高比 0.7–1.4）：主带要严，错进主轨的代价高；分组要的是"在字幕带上"的都在。
hikaru 上（2026-12）：
- 字高比门挡掉了 3 倍字高的强调字 `は` / `よ`，和读成 `08` / `000000` 的 `……`（点很矮，0.3–0.44 倍）。
- 把字高比放宽、y 仍按 3 倍字高的话，hikaru 主轨字高是画面高的 11%，带有下半屏 43% 那么宽：抽 10 条只有 2 条是台词，其余是菜单、名牌、聊天界面、碗上的字。

所以带的范围改成主轨行实际占的纵横范围（`band_of`），字高比放宽到这里。
2026-12（main-runs 计划）起范围取主轨的主带（`band_of_track`：种子区域全部 run 的框，同一种分位），不再取主轨上看得见的行：
主轨成员逐条定之后，看得见的行跟着成员变，带就跟着漂（zzz-s2「それはエンドロール！」从 `speech` 掉进 `scene`）。
代价：比带高出一截的花体字幕误读（`MAM` / `MM`，2.4 倍字高）在带外，进 `noise` / `scene`。"""


class Band(NamedTuple):
    """字幕带：主轨上看得见的行框占的范围（像素，`BAND_Q` 分位）和中位字高。"""
    y0: float
    y1: float
    x0: float
    x1: float
    h: float

    def holds(self, box) -> bool:
        """框的中心在带里、字高比在 `SPEECH_H` 里。"""
        cx, cy, h = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2, box[3] - box[1]
        return self.y0 <= cy <= self.y1 and self.x0 <= cx <= self.x1 and SPEECH_H[0] <= h / self.h <= SPEECH_H[1]


def band_of(boxes: list) -> Band | None:
    """主轨上看得见的行框 → 字幕带；没有行是 None（`speech` 退回按区域标签判）。"""
    if not boxes:
        return None

    def q(vals, p):
        vals = sorted(vals)
        return vals[min(len(vals) - 1, int(p * len(vals)))]
    return Band(q([b[1] for b in boxes], BAND_Q), q([b[3] for b in boxes], 1 - BAND_Q),
                q([b[0] for b in boxes], BAND_Q), q([b[2] for b in boxes], 1 - BAND_Q),
                max(1e-6, statistics.median(b[3] - b[1] for b in boxes)))


def band_of_track(doc: dict) -> Band | None:
    """主轨的主带（`band`，`tracksio.MAIN_BAND_KEYS`，画面比例）→ 字幕带（像素）；没有主轨是 None（`speech` 退回按区域标签判）。"""
    mt = tracksio.main_track(doc)
    if mt is None:
        return None
    b = mt["band"]
    W, H = doc["size"]
    return Band(b["y0"] * H, b["y1"] * H, b["x0"] * W, b["x1"] * W, max(1e-6, b["h"] * H))


LETTER = re.compile(r"[^\W\d_]")
"""字母、假名、汉字（Unicode 的字母类，不含数字）。有数字、没有它的事件是 `numeric`，归 `ui`。

战斗 HUD 的血量、伤害数、计数（`5057/5057`、`13381`、`1`）落在字幕带的范围里、又一直在变、过不了框位门和文本门，
不单列的话整场游戏直播的 `speech` 里纯数字占多数（2026-12，og2 臂：gi1 657 个事件里 302 个、gi2 891 个里 613 个）。
代价：`……` 读成 `08` / `000000` 的那几条也从 `speech` 挪进 `ui`（hikaru 17 个里 5 个；纯标点档，owner 定过不强求）。"""

JUNK_T = 0.5
"""事件"不是字"的概率（`textscore` 写的 `junk`）到这个门就归 `noise`，在字幕带上也一样（字幕带上被读成 `o` / `E` / `Aa` 的图标原来进 `speech`）。

原来的判据是区域标签 `noise`、置信度 < `0.7`、没有内容字，三条各管一处：在 22 段素材 777 个看图标注的事件上，
三条并起来抓"不是字"的精确率 0.55、召回率 0.76，真字判成噪音 171 条（hikaru 的 `あのさ` 在 `noise` 区域里、置信度 1.0；
`おばけやしきト` 这种读歪了的真字置信度 0.6 上下）。`textscore` 的模型留一视频是 0.87 / 0.92、39 条（noise-score 计划）。
纯标点、低置信度、区域标签 `noise` 只作为模型的特征，屏上真有的 `……` / `！` 按它自己的分数走。"""


def main_visible(doc: dict) -> tuple[set[int], set[int], set[str]]:
    """主轨上看得见的事件、在主轨 cue 里但被藏掉的事件（`hide` 里、不是半截行）、主轨的 `ui_lines`。没有主轨是三个空集。"""
    mt = tracksio.main_track(doc)
    if mt is None:
        return set(), set(), set()
    seen: set[int] = set()
    hidden: set[int] = set()
    for cue in mt["cues"]:
        seen.update(e["id"] for e in tracksio.cue_lines(doc, mt, cue))
        hidden.update(set(cue.get("hide") or ()) - set(cue.get("partial") or ()))
    return seen, hidden - seen, set(mt.get("ui_lines") or ())


def whole_somewhere(doc: dict) -> set[int]:
    """在某条区域轨的某条 cue 里**不是**半截行的事件（只当半截行出现的不分组）。"""
    out: set[int] = set()
    for tr in doc["tracks"]:
        if tr.get("kind") == "region":
            for cue in tr["cues"]:
                part = set(cue.get("partial") or ())
                out.update(i for i in cue["events"] if i not in part)
    return out


def classify(ev: dict, label: str, band: Band | None, main_ui: set[str], main_hidden: set[int]) -> tuple[str, list[str]]:
    """一个事件归哪组、带哪些标签（`group_why`）。`band`：主轨的字幕带（`band_of`）；`None` = 没有主轨，`speech` 退回按区域标签判。

    `noise` 排在 `speech` 前面：判据是"不是字"的概率（`JUNK_T`），不是置信度——字幕带上读歪了的真字（`すみ` 读成 `す好`）分数低、照旧进 `speech`。"""
    flags = set(ev.get("flags") or ())
    why = []
    if "ui_footprint" in flags:
        why.append("ui-footprint")
    if "ui_filtered" in flags or ev["text"].strip() in main_ui:
        why.append("ui-text")
    if "ruby" in flags:
        why.append("ruby")
    if label in UI_LABELS:
        why.append(f"label:{label}")
    if re.search(r"\d", ev["text"]) and not LETTER.search(ev["text"]):   # 只有符号的（`♪`、`〜`、`·`）不算
        why.append("numeric")
    if why:
        return "ui", why
    if ev["junk"] >= JUNK_T:
        return "noise", ["junk"]
    hid = ["main-hidden"] if ev["id"] in main_hidden else []
    if band is not None and band.holds(ev["box"]):
        return "speech", ["band", *hid]
    if band is None and label in SPEECH_LABELS:
        return "speech", [f"label:{label}", *hid]
    return "scene", [f"label:{label}"]


def annotate(doc: dict, near: dict[int, list[str]] | None = None, strong: dict[int, list[str]] | None = None) -> dict[str, int]:
    """给该分组的事件写 `group` / `group_why`，返回各组的事件数。就地改 `doc`；重跑前先清掉旧的字段。

    `near`（事件 id → `main_why` 原因）：主轨挑选挡进 `near_main` 的事件（`mainpick`），最先判、`group_why` 和事件的 `main_why` 都记原因；
    带框位 UI 标、注音标的不进 `near_main`（照 `classify` 进 `ui`）。`strong`（事件 id → 强信号）：门判成确信是 UI 的事件，
    照 `classify` 分到别的组时改进 `ui`，`group_why` 追加 `gate:<信号名>`。两个都不给时就是没有主轨挑选结论的分组（没挑出主轨）。"""
    near, strong = near or {}, strong or {}
    seen, hidden, main_ui = main_visible(doc)
    band = band_of_track(doc)
    whole = whole_somewhere(doc)
    label = {r["index"]: r["label"] for r in doc["regions"]}
    n: dict[str, int] = {}
    for ev in doc["events"]:
        ev.pop("group", None)
        ev.pop("group_why", None)
        flags = set(ev.get("flags") or ())
        if "main_doubt" not in flags:
            ev.pop("main_why", None)
        if ev["id"] in seen or ev["id"] not in whole or "nameplate" in flags:
            continue
        if ev["id"] in near and not {"ui_footprint", "ruby"} & flags:
            g, why = "near_main", list(near[ev["id"]])
            ev["main_why"] = list(why)
        else:
            g, why = classify(ev, label.get(ev["region"], ""), band, main_ui, hidden)
            if ev["id"] in strong:
                sig = [f"gate:{w}" for w in strong[ev["id"]]]
                g, why = ("ui", why + sig) if g == "ui" else ("ui", sig)
        ev["group"], ev["group_why"] = g, why
        n[g] = n.get(g, 0) + 1
    return n


def group_tracks(doc: dict, tag: str) -> list[dict]:
    """每组一条轨（没有事件的组不出）。cue 取自区域轨的 cue：一条区域 cue 里属于这一组的事件（按原行序、半截行不要）成一条，
    起止是那条区域 cue 的起止和这些事件一生（最早起点、最晚终点）的交集：
    - 不超出区域 cue：区域轨在每个边界都切一刀，只按成员的生命期算会把常驻行撑满整段（`tracksio.refresh_cue_bounds` 同理）；
    - 不超出成员的一生：同句合并会把几段并成一条区域 cue，在里面被当杂行藏掉的短台词只占其中一小段，照抄 cue 的起止会让它在组 SRT 里挂得比实际长一倍以上。
    同一条区域轨里前后相接、成员相同的几条合成一条（别的组的字换了句才切出来的那些刀，在这一组里不该看见）。
    组里不同区域的 cue 可以时间重叠（SRT 允许）。一条区域 cue 里同组、一生不重叠的几个成员（同句合并并进去的两句短台词）照样成一条，组 SRT 里同屏挂着。"""
    ev = doc["events"]
    by_group: dict[str, list[dict]] = {}
    for tr in doc["tracks"]:
        if tr.get("kind") != "region":
            continue
        last: dict[str, tuple[dict, int]] = {}             # 组 → (这一组上一条 cue, 它取自的区域 cue 的终点)
        for cue in tr["cues"]:
            part = set(cue.get("partial") or ())
            mine: dict[str, list[int]] = {}
            for i in cue["events"]:
                g = ev[i].get("group")
                if g and i not in part:
                    mine.setdefault(g, []).append(i)
            for g, ids in mine.items():
                s = max(cue["t_start"], min(ev[i]["t_start"] for i in ids))
                e = min(cue["t_end"], max(ev[i]["t_end"] for i in ids))
                if s >= e:                                   # 成员的一生和 cue 不相交（不该有）：退回 cue 的起止
                    s, e = cue["t_start"], cue["t_end"]
                prev, prev_cue_end = last.get(g, (None, None))
                if prev is not None and prev["events"] == ids and prev_cue_end == cue["t_start"]:
                    prev["t_end"] = e
                    last[g] = (prev, cue["t_end"])
                    continue
                last[g] = ({"t_start": s, "t_end": e, "events": ids}, cue["t_end"])
                by_group.setdefault(g, []).append(last[g][0])
    out = []
    for g in GROUPS:
        cues = sorted(by_group.get(g, []), key=lambda c: (c["t_start"], c["t_end"], c["events"][0]))
        if not cues:
            continue
        tid = f"g-{g}"
        out.append({"id": tid, "kind": "group", "group": g, "label": g, "srt": f"{tag}-offmain-{g}.srt", "ui_lines": [],
                    "cues": [{"id": f"{tid}c{k:05d}", **c} for k, c in enumerate(cues)]})
    return out


def apply(doc: dict, tag: str, near: dict[int, list[str]] | None = None, strong: dict[int, list[str]] | None = None) -> dict[str, int]:
    """`annotate` + 换掉 `doc` 里的组轨。返回各组的事件数。"""
    n = annotate(doc, near, strong)
    doc["tracks"] = [t for t in doc["tracks"] if t.get("kind") != "group"] + group_tracks(doc, tag)
    return n
