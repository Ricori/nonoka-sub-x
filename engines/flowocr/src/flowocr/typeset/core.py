"""阶段 4 的实现：读一份字幕稿（或它自己的输出），按源行生成最终的叠加行。

方案：script-fx 计划。约定（script-ass.md，字幕稿与阶段 4 排版契约）：

* 源行 = `[Events]` 里 Effect 是 `fo:…`（阶段 3 写的参数）或空的 `Dialogue:`。处理过的源行改成 `Comment:`、
  Effect 前面加 `fo-src|`；生成行 Effect 标 `fo-fx`（底板标 `fo-fx|plate`，阶段 5 按它认出要抹的区域）、样式用派生的 `<Style>.fo-fx`。
  别的行（用户自己注释掉的、别人的 `fx`、`Banner;`…）原样留着。
* `restore` 删掉 `fo-fx` / `fo-fx|…` 行和派生样式、把 `fo-src|` 行恢复成源行，得到逐字节相同的字幕稿；处理之前先自动 `restore`，
  所以可以反复重跑。
* 带 `fo` 参数的源行按参数生成，**固定顺序**：排版（分行、字号、每行锚点、量文字边界）→ 元素（正文、底板、编号，
  外加扩展的元素）→ 运动（所有元素一起按 `path` 逐段展开）→ 时间效果（逐字 `\\alpha`、`\\fad`、配色）。
  不带 `fo` 的源行（手补的）照主流 tag 原样生成一条，只换样式。
* 谁说了算（owner 2026-09-27）：`fo` 的 `was` 记着阶段 3 写下的、归阶段 4 管的 tag 的值；源行里的值不一样就是人改过，
  这一项以人为准、管它的参数在这一行上作废，打一行提示。
* 占位（owner 2026-10-05）：正文里的 `` [`编号:值] ``（阶段 3 标的，图例在 `[Script Info]` 的 `FlowOCR Placeholder <编号>`）先换成值、
  值是空的删掉并收拾标点（`flowocr.placeholders.apply`），后面的排版都按换好的正文算；人已经把标记改成文字的就没什么可换。
* 打字机：`fo` 的 `tw`（首字出现到全字出现的毫秒数）逐字匀速显出；人在正文里写了 `\\k` 族 tag 的行按人写的节奏，`tw` 不用。
  打字机行的底板跟着字长（`grow`）：只盖原文已出现的部分 ∪ 译文已显出的部分，原文各行的出现时刻是 `fo` 的 `grow`。
* Ruby（owner 2026-10-23）：正文里的 `{ruby:读音}正文{/ruby}` 画成正文上方单独的一条小字（`ruby`），正文元素里不再写标记；
  阅读面板不画，整块画在 `\\move` 上的不画。
"""
from __future__ import annotations

import itertools
import math
import os
import re
import unicodedata
from dataclasses import dataclass, field, replace
from pathlib import Path

import numpy as np

from flowocr import extensions, placeholders, provenance, richtext
from flowocr.output import export, layout
from flowocr.output import script as draft
from flowocr.typeset import assfile, grow, platecolor, ruby, vertical

EFFECT_SRC, EFFECT_FX = "fo-src|", "fo-fx"
"""处理过的源行 Effect 的前缀（后面是原来的 Effect，`restore` 去掉它）；生成行的 Effect。"""
EFFECT_PLATE = EFFECT_FX + "|plate"
"""画出来的底板行的 Effect（底板取色的小格也是）；扩展效果画的绘图仍是 `fo-fx`。阶段 5 的旧路（稿不是按抹原文出的）把它当擦除范围。"""
EFFECT_ERASE = EFFECT_FX + "|erase"
"""擦除标记的 Effect（`plate_src=erase`）：和 `src` 画法的底板同样的几何，写成 `Comment:` 行、不渲染，阶段 5 的 `--inpaint` 按它抹原文。"""
FX_STYLE_SUFFIX = ".fo-fx"
"""派生样式名的后缀。`restore` 按它删派生样式，所以要一个用户不会自己起的名字（`.fx` 会撞上手起的 `Sign.fx`）。"""
INFO_KEY = "FlowOCR Typeset"
VIDEO_KEY = "FlowOCR Video"
"""`[Script Info]` 里源视频的路径（阶段 3 照产物的 provenance 写，`provenance.portable` 的写法）：底板取色要读它。"""

OVERLAY_COLOR = "101010"
"""底板颜色的默认值（ASS 的 BBGGRR）：近黑。用户用 `plate_fill` 改（写 RRGGBB），不透明度另给（`plate_opacity`）。"""
PLATE_SRC = ("cover", "keep", "erase")
"""`plate_src`：原文用底板遮住 / 不管 / 抹掉（阶段 4 写擦除标记，阶段 5 `--inpaint` 抹）。"""
PLATE_SHAPES = ("rows", "tidy", "block")
"""`plate_shape`：画出来的底板逐行 / 修整齐（`layout.tidy`）/ 每条字幕一整块。"""
LEGACY_PLATE = {"rows": ("cover", "on", "rows"), "box": ("cover", "on", "block"), "text": ("keep", "on", "rows"),
                "textbox": ("keep", "on", "block"), "src": ("cover", "off", "rows")}
"""旧的 `plate=` 值 → (`plate_src`, `plate_tr`, `plate_shape`)：照旧能用，不写进手册（owner 2026-12-12）。"""
ERASE_OPACITY = 30
"""`plate_src=erase` 且没给不透明度时译文底板的不透明度（%）：抹过的地方不用遮，薄薄一层衬字（owner 2026-12-12）。"""
OFFMAIN_COLOR = "FFD773"
"""`dev` 里非主轨聚类的字色（BBGGRR）：#73d7ff 浅蓝（owner 2026-09-25：原来的淡红和白字区别不够明显）。"""
UI_COLOR = "33E0FF"
"""`dev` 里被判成常驻 UI 的字色（BBGGRR）：#ffe033 黄（owner 2026-09-25，原来是灰）。"""
LABEL_SCALE, LABEL_MIN = 0.6, 18
"""`dev` 的聚类编号：正文字号的这么多倍，不小于这个字号（ASS 的 Fontsize）。"""
LABEL_COLOR, LABEL_INSET = "2D2DFF", 3
"""`dev` 的聚类编号：字色 #ff2d2d（BBGGRR），画在这条字幕底板外接矩形的**内侧**右上角、离边这么多像素
（owner 2026-09-25：原来在底板外侧、太小，看不清也分不清属于哪条）。"""

FX_STYLE = {"OutlineColour": "&H00101010", "BackColour": "&H00000000", "BorderStyle": "1", "Outline": "2", "Shadow": "0"}
"""派生样式 `<Style>.fo-fx` 覆盖源样式的这几项：字幕稿的样式用 `BorderStyle=3` 出预览底框（没有描边），
生成行要的是现在叠加的样子（近黑描边 2、没有框、没有阴影）。字体、颜色、字号这些跟着源样式走。"""

TYPEWRITER_MODES = ("off", "on", "dim")
FONT_PROBE = "Hamburgefonstiv 0123"
MISSING_FONT = "FlowOCR No Such Font"
"""核 `latin_font` 找不找得到：`FONT_PROBE` 在它和一个不存在的字体名（libass 换的替身）下量出来的宽、留白、高都一样，就打提示。"""
FO_PARAMS = {"ev", "key", "box", "va", "pitch", "em", "bw", "le", "syn", "fit", "rows", "cap", "plate", "plate_tr", "plate_shape", "path", "scroll", "tw", "grow", "rowt", "wrap",
             "off", "grp", "why", "was", "spk", "col", "flow"}
"""内置认得的 `fo` 参数；扩展效果的名字另加。不认识的当场报错（`unknown=ignore` 才跳过）。"""
ACTOR_REGION = r"(?:[^/]*/)?r(\d+)"
"""从字幕稿的 Name 取区域号：阶段 3 写 `r<区域号>`，`default_all` 里分了组的写 `<组>/r<两位区域号>`（`script.actor_of`）。"""
KIND_OF_STYLE = {"Panel": "block", "Choice": "choice", "Offmain": "offmain", **dict.fromkeys(draft.NAME_STYLES, "name")}
GROW_LEAD = 1.0
"""底板跟着原文长时，原文的右沿往前领先这么多个行高（约一个字宽）：原文实际比匀速快时不露出一截。"""
TURN_PAD = 2
"""转过的行（`turn`）的底板和擦除标记比 `layout.plate_pad` 再多扩这么多像素：摆正的框转过去比外接正框紧，多扩 2 px 漏字就和外接正框一样
（倾斜块底板计划的读数，1080p 上量的；别的分辨率 PlayRes 等于视频尺寸，相对量跟着变）。"""


@dataclass(frozen=True)
class Look:
    """阶段 4 的一个预设：长什么样。`label`：底板内侧右上角画区域号；`colors`：UI 黄字、非主轨浅蓝；
    `plate_color`：底板颜色取自画面（`platecolor`，要读源视频）；`flow`：竖排列（`col` 行）的摆法，`auto` 按译文内容选（`vertical.flow_of`）；
    `latin_font`：竖排列横排时用的拉丁字体，默认随包的窄体 `export.FONT_LATIN`（空是跟着样式的字体；量字宽、行高照它现量，
    别的字体文件不在系统字体目录里时设 `FLOWOCR_FONTS`）。"""
    alpha: int
    plate: str
    """画出来的底板的画法（`layout.INNER_MODES`）：由 `plate_src` / `plate_tr` / `plate_shape` 推出来（`inner_plate`）。"""
    typewriter: str
    fade: str
    label: bool
    colors: bool
    plate_color: str = "off"
    flow: str = "auto"
    latin_font: str = export.FONT_LATIN
    erase: bool = False
    """`plate_src=erase`：另写擦除标记（`EFFECT_ERASE`），阶段 5 按它抹原文。"""
    tidy: bool = False
    """`plate_shape=tidy`：画出来的逐行底板修整齐（`layout.tidy`）。"""
    block: bool = False
    """`plate_shape=block`。整份的画法里一般看得出（`layout.whole`），只有不画（`none`）时看不出，行上 `plate_tr=on` 要靠它画成一整块。"""
    fill: str = OVERLAY_COLOR
    """底板颜色（BBGGRR）。"""


LOOKS = {
    # owner 2026-10-31：底板默认不取色、只用近黑底（取色留作 --opt plate_color=on）
    # owner 2026-12-12：不透明度 94%（原来 α 0x20 ≈ 87%，白字透出原文字形；看 100–85% 的阶梯定的）
    "default": Look(0x0F, "rows", "on", "on", False, False),
    # owner 2026-09-24：开发看——底板 50%、UI 黄字、非主轨浅蓝、底板内侧右上角红字区域号（颜色与编号位置 09-25 改）；
    # 底板不取色：半透明的近黑底板看得见底下的原文
    "dev": Look(0x80, "rows", "on", "on", True, True),
}


@dataclass
class Element:
    """一条生成行的内容：行首 tag 块是 `head` + 位置 + `tail` + 淡入淡出 + `tail2`，后面接 `body`。
    位置由 `(x, y)` 按轨迹算（`layout.pos_tag`），`where` 给了就直接用它（人改过位置的行）。
    `fade`：这个元素跟着源行淡入淡出；`tokens`：逐字显出的正文记号（`body` 由它按段重算）——
    在动的行按轨迹拆成几段时，时间效果按**源行**的时间算、换成各段的相对时间，不在每段从头放一遍。"""
    layer: int
    x: float
    y: float
    head: str
    tail: str
    body: str
    kind: str
    where: str | None = None
    tail2: str = ""
    fade: bool = False
    tokens: list | None = None
    effect: str = EFFECT_FX
    """这一行的 Effect：阶段 4 自己画的底板是 `EFFECT_PLATE`（`plate_el`），别的都是 `fo-fx`——扩展效果自称底板（kind 写 plate）的不打标。"""
    t0: int = 0
    """这个元素从源行起点后多少毫秒才出现（竖排的列各自从自己的首字时刻起，`col_elements`）；0 是和源行一起。"""
    still: bool = False
    """不跟着轨迹走：在动的行里也画在 `(x, y)` 上（横滚那条不动的底板）。"""
    group: int | None = None
    """底板取色时这个元素归源行里的哪一块（`col` 行逐字行的字色按它所在那块底板定，`platecolor.blocks_of`）；None 是整条源行一块。"""


@dataclass
class Line:
    """一条源行排好版的样子，扩展效果的挂点读它（只读）。"""
    style: str
    actor: str
    params: dict
    start_us: int
    end_us: int
    region: int
    kind: str
    rows: list[list[float]]
    lines: list[str]
    size: int
    align: str
    plates: list[list[float]] = field(default_factory=list)
    look: Look | None = None


# ---- 还原 ----

def source_video(info: assfile.Section | None, given: str | None = None) -> str:
    """源视频的本机路径：给了就是它，否则 `[Script Info]` 的 `FlowOCR Video`（`provenance.local` 换成本机路径）；都没有是空串。
    不核文件在不在：阶段 4 取色、阶段 5 烧录各自报各自的错。"""
    if given:
        return given
    v = next((ln.split(":", 1)[1].strip() for ln in (info.lines if info is not None else []) if ln.startswith(VIDEO_KEY + ":")), "")
    return str(provenance.local(v)) if v else ""


def is_fx(effect: str) -> bool:
    """阶段 4 的生成行：Effect 是 `fo-fx` 或 `fo-fx|<种类>`（如底板的 `EFFECT_PLATE`）。"""
    e = effect.strip()
    return e == EFFECT_FX or e.startswith(EFFECT_FX + "|")


def restore(doc: assfile.Doc, origin: list[int] | None = None) -> int:
    """删掉 `fo-fx` 行、派生样式和阶段 4 写的 `[Script Info]` 键，把 `fo-src|` 行恢复成源行（去掉前缀）。返回恢复的源行数。
    `origin` 给了就填上 `[Events]` 里留下的每一行原来是这一节的第几行（报提示时按用户打开的那份文件报行号）。"""
    n = 0
    ev = doc.section("Events")
    if ev is not None:
        names = assfile.format_of(ev) or []
        kept = []
        for i, ln in enumerate(ev.lines):
            r = assfile.parse_row(ln, names, assfile.EVENT_KINDS) if names else None
            if r is not None and is_fx(r.get("Effect")):
                continue
            if r is not None and r.kind == "Comment" and r.get("Effect").startswith(EFFECT_SRC):
                r.kind = "Dialogue"
                r.set("Effect", r.get("Effect")[len(EFFECT_SRC):])
                ln = str(r)
                n += 1
            kept.append(ln)
            if origin is not None:
                origin.append(i)
        ev.lines = kept
    st = doc.section("V4+ Styles")
    if st is not None:
        names = assfile.format_of(st) or []
        st.lines = [ln for ln in st.lines
                    if not ((r := assfile.parse_row(ln, names, ("Style",))) and r.get("Name").endswith(FX_STYLE_SUFFIX))]
    info = doc.section("Script Info")
    if info is not None:
        info.lines = [ln for ln in info.lines if not ln.startswith(INFO_KEY + ":")]
    return n


# ---- 读源行 ----

def cs_of(t: str) -> int:
    h, m, s = t.strip().split(":")
    return (int(h) * 3600 + int(m) * 60) * 100 + round(float(s) * 100)


def parse_was(v) -> dict[str, str]:
    if not isinstance(v, str):
        return {}
    return dict(x.split(":", 1) for x in v.split("|") if ":" in x)


def box4(s: str) -> list[float]:
    b = assfile.numbers(s)
    if len(b) != 4:
        raise ValueError(f"框要 4 个数（x0 y0 x1 y1），给的是 {s!r}")
    return b


def rows_of(v) -> list[list[float]]:
    return [box4(r) for r in str(v).split("|") if r]


def path_of(v) -> list:
    out = []
    for p in str(v).split("|"):
        t, b = p.split(":", 1)
        out.append([int(t), box4(b)])
    return out


def grow_of(v) -> list[tuple[int, int]]:
    """`grow=<首字>+<全字>|…`（毫秒，相对源行起点，和 `box` 的行一一对应）→ [(首字, 全字)]；全字早于首字的按首字算。"""
    out = []
    for seg in str(v).split("|"):
        s, f = seg.split("+")
        out.append((max(0, int(s)), max(0, int(s), int(f))))
    return out


def body_params(p: dict) -> dict:
    """正文译文的摆行参数（阶段 3 的 `script.body_fo` 写的）→ {va, pitch, em, bw, le, synth}。没写的（旧字幕稿、人手加的行）按缺省：
    `va` 取 `top`，`pitch` 是 None（`layout.place_rows` 按 `box` 现算），没有 `em` 字号用 `fit_line`，没有 `bw` 以画面宽为上限，没有 `le` 按全角字换算（不是英文），没有 `syn` 就是整块都是真实的框。"""
    def num(k: str) -> float | None:
        return float(p[k]) if p.get(k) not in (None, True) else None
    va = p["va"] if p.get("va") not in (None, True) else "top"
    if va not in layout.VALIGNS:
        raise ValueError(f"va 只能是 {' / '.join(layout.VALIGNS)}：{va!r}")
    syn = {int(v) for v in str(p["syn"]).split()} if p.get("syn") not in (None, True) else set()
    return {"va": va, "pitch": num("pitch"), "em": num("em"), "bw": num("bw"), "le": num("le"), "synth": syn}


def turn_of(frz: str | None, org: str | None, box: list, pos: str | None) -> str:
    """源行行首块的 `\\frz`（整行转角）落成每个生成行都带的 `\\org(…)\\frz…`：正文、底板、编号绕同一个点一起转。
    转轴取人 / 阶段 3 写的 `\\org`；没写就取原文框并集的中心，再没有取 `\\pos`。角度是 0 或没有转轴是空串（不转）。
    阶段 3 给倾斜的整块（`analyze.tilt`）写这两个 tag，`box` 是摆正时的行框，所以排版照常（竖排列逐字摆好）、最后整块转。"""
    a = float(frz) if frz else 0.0
    if not a:
        return ""
    if org:
        c = assfile.numbers(org)[:2]
    elif box:
        c = [(min(r[0] for r in box) + max(r[2] for r in box)) / 2, (min(r[1] for r in box) + max(r[3] for r in box)) / 2]
    elif pos:
        c = assfile.numbers(pos)[:2]
    else:
        return ""
    return "\\org(%.0f,%.0f)\\frz%g" % (c[0], c[1], a)


TURN = re.compile(r"\\org\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)\\frz?(-?[\d.]+)")
"""`turn_of` 写出去的转轴和转角（阶段 5 读擦除范围也用它）。"""


def turn_params(text: str) -> tuple[float, float, float] | None:
    """一行里的 `\\org(x,y)\\frz<角度>` → (x, y, 角度)；没有或角度是 0 是 None。"""
    m = TURN.search(text)
    return (float(m[1]), float(m[2]), float(m[3])) if m and float(m[3]) else None


def turned_corners(rect, ox: float, oy: float, deg: float) -> list[tuple[float, float]]:
    """矩形 `[x0, y0, x1, y1]` 绕 (ox, oy) 逆时针转 `deg` 度（同 `\\frz`，画面 y 朝下）之后的四个角：左上、右上、右下、左下。"""
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return [((x - ox) * c + (y - oy) * s + ox, -(x - ox) * s + (y - oy) * c + oy)
            for x, y in ((rect[0], rect[1]), (rect[2], rect[1]), (rect[2], rect[3]), (rect[0], rect[3]))]


def turn_limit(rect, pad: float, turn: str, rows=()) -> str:
    """转过的行的擦除标记的静态 `\\clip`（倾斜块底板计划第 3 项，owner 提的交集）：这块擦除矩形 `rect` 盖着的原文框（`rows` 里和它相交的）
    各自绕写出去的转轴转过去，取外接正框，再外扩不含 `TURN_PAD` 的边距；坐标往外取整（阶段 5 的 `\\clip` 只认整数）。
    阶段 5 抹"转过的擦除矩形 ∩ 它"：转过去伸出外接正框的四个角不抹。按原文框算、不从 `rect` 反减边距：上下挨着的两行外扩后会在中间劈开
    （`layout.plate_rects`），劈开的那一边减去整个边距会切进原文。`rows` 里没有相交的（不该发生）按 `rect` 去掉边距算。"""
    tp = turn_params(turn)
    if tp is None:
        return ""
    cores = [r for r in rows if min(r[2], rect[2]) > max(r[0], rect[0]) and min(r[3], rect[3]) > max(r[1], rect[1])] \
        or [[rect[0] + pad, rect[1] + pad, rect[2] - pad, rect[3] - pad]]
    pts = [p for r in cores for p in turned_corners(r, *tp)]
    m = pad - TURN_PAD
    return "\\clip(%d,%d,%d,%d)" % (math.floor(min(p[0] for p in pts) - m), math.floor(min(p[1] for p in pts) - m),
                                    math.ceil(max(p[0] for p in pts) + m), math.ceil(max(p[1] for p in pts) + m))


def plate_pad_of(x: dict, size: float) -> float:
    """这一行底板的边距：`layout.plate_pad`，转过的行（`turn`）再加 `TURN_PAD`。"""
    return layout.plate_pad(size) + (TURN_PAD if x["turn"] else 0)


OWN_FRZ = re.compile(r"\\frz(-?[\d.]+)")
PAIR = re.compile(r"\((-?[\d.]+),(-?[\d.]+)")


def own_turn(turn: str, where: str, tail: str) -> tuple[str, str, str] | None:
    """整行要转（`turn` 是 `turn_of` 的 `\\org(…)\\frz…`）、这个元素自己又带 `\\frz` 的（竖排里侧躺的字，`vertical` 的 `\\frz-90`，绕自己的 `\\pos` 转）：
    后写的 `\\frz` 会盖掉整行的，`\\org` 又会把它的转轴挪到整块中心。两次转合成一次——锚点绕整块中心转过去、角度相加、不写 `\\org`（转轴回到自己的锚点）。
    返回新的 `(turn, where, tail)`；锚点不是 `\\pos` 的（`\\move`）返回 None，照原样写。"""
    org, pos = PAIR.search(turn[turn.index("\\org"):]), PAIR.match(where[len("\\pos"):]) if where.startswith("\\pos(") else None
    if org is None or pos is None:
        return None
    c, a = (float(org[1]), float(org[2])), float(turn.rsplit("\\frz", 1)[1])
    px, py = float(pos[1]), float(pos[2])
    r = math.radians(a)
    dx, dy = px - c[0], py - c[1]
    x, y = c[0] + dx * math.cos(r) + dy * math.sin(r), c[1] - dx * math.sin(r) + dy * math.cos(r)
    return "", "\\pos(%.1f,%.1f)" % (x, y), OWN_FRZ.sub(lambda m: "\\frz%g" % round(float(m[1]) + a, 3), tail)


def text_rows(text: str) -> tuple[list[list[tuple]], list[str], str, int | None]:
    """去掉 `fo` 之后的正文 → (逐行的记号, 逐行的纯文字, 行首块里不归阶段 4 管的 tag, 全字出现的时刻毫秒)。
    记号是 ("tags", 块内容) / ("ch", 字, 出现时刻毫秒或 None) / ("nl",)（行里的软换行 `\\n` 不算分行）。
    卡拉OK（人手写的节奏）：每个 `\\k` 族 tag 开一个音节，音节里的字在音节起点出现（音节起点 = 前面各音节时长之和，厘秒）；
    全字出现 = 最后一个音节的起点；没有卡拉OK是 None。
    Ruby 的标记块（`{ruby:读音}` / `{/ruby}`，`richtext.RUBY_BLOCK`）不是行首块，在正文开头也是行内的 ("tags", …)：
    `generate` 从记号里认出各处 Ruby（`ruby.rubies_of`）画成单独的元素，再把标记去掉。"""
    rows: list[list[tuple]] = [[]]
    t_cs, cur, has_k = 0, None, False
    lead = ""
    parts = assfile.blocks(text)
    for i, (kind, s) in enumerate(parts):
        if kind == "tags" and richtext.RUBY_BLOCK.fullmatch(s):
            rows[-1].append(("tags", s))
            continue
        if kind == "tags":
            kept = []
            for t in assfile.split_tags(s):                    # 顶层的 tag：\t(…,\fs80) 里面的不单算
                got = assfile.tag_of(t)
                if got and got[0] == "k":                      # 卡拉OK 计时换成逐字 \alpha，不留
                    cur = t_cs
                    t_cs += int(got[1])
                    has_k = True
                    continue
                if got and i == 0:                             # 行首块里归阶段 4 管的（\an \pos \move \fs \fad \bord）由阶段 4 重写
                    continue
                kept.append(t)                                 # 其余（行内的 \fs80、\1c、\t(…)…）原样留着
            rest = "".join(kept)
            if i == 0:
                lead = rest
            elif rest.strip():
                rows[-1].append(("tags", rest))
            continue
        j = 0
        while j < len(s):
            if s.startswith("\\N", j):
                rows.append([])
                j += 2
                continue
            if s.startswith("\\n", j):
                rows[-1].append(("nl",))
                j += 2
                continue
            ch = "\\h" if s.startswith("\\h", j) else s[j]              # 硬空格 \h 是一个字：逐字 \alpha 不能插进它中间
            rows[-1].append(("ch", ch, None if cur is None else cur * 10))
            j += len(ch)
    plain = ["".join(PLAIN.get(t[1], t[1]) for t in r if t[0] == "ch") for r in rows]
    return rows, plain, lead, cur * 10 if has_k else None


PLAIN = {"\\h": " "}
"""纯文字（量字宽、折行、给扩展效果看）里转义换成的字：`\\h` 是不断行的空格。"""


def with_tw(rows: list[list[tuple]], tw_ms: int, nl_slot: bool) -> list[list[tuple]]:
    """`tw` 匀速逐字：几行合起来的第 k 个位置（从 0 数）在 `tw_ms * k // (n - 1)` 毫秒出现——首字在起点、末字正好在全字出现。
    `nl_slot`：行里的换行（整块画在一条里的几行）也占一个位置（和拆之前逐字 `\\alpha` 的算法一样：tracks 事件本身带的换行算一个字）；
    按原框逐行摆的几行之间不占。"""
    kinds = ("ch", "nl") if nl_slot else ("ch",)
    n = sum(t[0] in kinds for r in rows for t in r)
    last, k, out = max(1, n - 1), 0, []
    for r in rows:
        row = []
        for t in r:
            if t[0] == "ch":
                row.append(("ch", t[1], tw_ms * k // last))
            else:
                row.append(t)
            k += t[0] in kinds
        out.append(row)
    return out


def with_rowt(rows: list[list[tuple]], rowt: list[tuple[int, int]], typing: bool) -> list[list[tuple]]:
    """逐行显字（`fo` 的 `rowt`，一行一段 `(首字, 全字)`）：每行在自己的 `[首字, 全字]` 里匀速逐字；
    这一行不打字（全字 = 首字），或阶段 4 关了打字机（`typing=False`），整行在首字时刻出现——按行起显是正确性，不是效果：
    一句一条之后，晚出现的行不能从条目起点就画出来。"""
    out = []
    for r, (f, full) in zip(rows, rowt):
        n = sum(t[0] == "ch" for t in r)
        last, k, row = max(1, n - 1), 0, []
        for t in r:
            if t[0] == "ch":
                row.append(("ch", t[1], f + (full - f) * k // last if typing and full > f else f))
                k += 1
            else:
                row.append(t)
        out.append(row)
    return out


def body_of(tokens: list[tuple], mode: str, full_ms: int | None = None, first_ms: int | None = None) -> str:
    """一行的正文：`on` 逐字 `\\alpha`（没出现的字全透明但照样占位置，居中的行不会边打边挪）；
    `dim` 全字出现（`full_ms`）之前整行半透明，给了 `first_ms`（逐行显字）时首字出现之前全透明；`off` 直接显出。"""
    if mode == "dim":
        plain = body_of(tokens, "off")
        if full_ms is None:
            return plain
        head = "\\alpha&HFF&\\t(%d,%d,\\alpha&H80&)" % (first_ms, first_ms + 1) if first_ms else "\\alpha&H80&"
        return "{%s\\t(%d,%d,\\alpha&H00&)}" % (head, full_ms, full_ms + 1) + plain
    out = []
    for t in tokens:
        if t[0] == "tags":
            out.append("{" + t[1] + "}")
        elif t[0] == "nl":
            out.append("\\N")
        elif mode == "on" and t[2] is not None:
            out.append("{\\alpha&HFF&\\t(%d,%d,\\alpha&H00&)}" % (t[2], t[2] + 1) + t[1])
        else:
            out.append(t[1])
    return "".join(out)


def rows_joined(rows: list[list[tuple]]) -> list[tuple]:
    """几行并成一行（行间 `\\N`）：一个原文框、译文却有几行时，整块画在这个框里。"""
    out: list[tuple] = []
    for k, r in enumerate(rows):
        if k:
            out.append(("nl",))
        out += r
    return out


@dataclass
class Src:
    """一条要处理的源行。"""
    no: int                                    # 文件里的行号（从 1 数），报提示用
    row: assfile.Row
    fo: dict | None
    text: str

    @property
    def style(self) -> str:
        return self.row.get("Style").strip()

    @property
    def actor(self) -> str:
        return self.row.get("Name")


# ---- 生成 ----

def derive_style(r: assfile.Row, name: str) -> str:
    """源样式 `r` → 派生样式 `<name>.fo-fx`（`FX_STYLE` 那几项换掉，其余照抄）。"""
    d = replace(r, fields=list(r.fields))
    d.set("Name", name + FX_STYLE_SUFFIX)
    for k, v in FX_STYLE.items():
        if k in r.names:
            d.set(k, v)
    return str(d)


def plate_el(rect: list[float], back: str, clip: str = "", erase: bool = False) -> Element:
    """一块底板：矩形 `[x0, y0, x1, y1]` 画成一条绘图（左上角锚点），`back` 是颜色和透明度；跟着源行淡入淡出。
    `clip`：跟着字长的底板的 `\\clip` 和它的 `\\t`（`grow`），静态的是空。
    `erase`：擦除标记（kind `erase`、Effect `EFFECT_ERASE`，`emit` 写成 `Comment:` 行）：取色、区域号都不把它当底板。"""
    x0, y0, x1, y1 = (round(v) for v in rect)     # 四条边各自取整再算宽高：位置和宽高分开取整，上下相邻的两块之间会空一像素的缝
    w, h = x1 - x0, y1 - y0
    return Element(0, x0, y0, "\\an7", "\\p1\\bord0\\shad0" + back + clip,
                   "m 0 0 l %.0f 0 %.0f %.0f 0 %.0f{\\p0}" % (w, w, h, h), "erase" if erase else "plate", fade=True,
                   effect=EFFECT_ERASE if erase else EFFECT_PLATE)



def carry_rows(rows: list[list[tuple]]) -> list[list[tuple]]:
    """按原框逐行摆时每行是一条单独的 Dialogue；前面几行里的行内 tag（`A{\\1c&H0000FF&}B\\NCD` 的颜色）在源行里对下一行照样生效，
    所以按顺序补到下一行开头（后出现的覆盖先出现的，和 libass 读一整行时一样）。Ruby 的标记块不是状态、不补（`richtext.RUBY_BLOCK`）。"""
    out, carried = [], []
    for r in rows:
        out.append(([("tags", "".join(carried))] if carried else []) + r)
        carried += [t[1] for t in r if t[0] == "tags" and not richtext.RUBY_BLOCK.fullmatch(t[1])]
    return out


def runs_of(tokens: list[tuple]) -> list[list[tuple[str, float | None]]]:
    """一条的记号 → 看得见的每一行（行里的 `\\n` / 并起来的几行分开）按行内 `\\fs` 切成的几段 (文字, 字号；None = 整行字号)。
    `\\r` 回到样式的字号。`\\t(…,\\fs80)` 这种渐变不算（量的是起始的样子）。"""
    lines: list[list[tuple[str, float | None]]] = [[]]
    size, cur = None, ""
    for t in tokens:
        if t[0] == "tags":
            new = size_after(t[1], size)
            if new != size:
                if cur:
                    lines[-1].append((cur, size))
                cur, size = "", new
        elif t[0] == "nl":
            if cur:
                lines[-1].append((cur, size))
            cur = ""
            lines.append([])
        else:
            cur += PLAIN.get(t[1], t[1])
    if cur:
        lines[-1].append((cur, size))
    return lines


def size_after(block: str, size: float | None) -> float | None:
    """一个行内 tag 块之后的字号：`\\fs` 改字号，`\\r` 回到样式的（None）。`\\t(…,\\fs80)` 这种渐变不算。"""
    for tag in assfile.split_tags(block):
        got = assfile.tag_of(tag)
        if got and got[0] == "fs":
            size = float(got[1])
        elif re.fullmatch(r"\\r[^\\]*", tag.rstrip()):
            size = None
    return size


def cells_of(tokens: list[tuple]) -> list[list[tuple[str, int | None, float | None]]]:
    """一条的记号 → 看得见的每一行里逐字的 (字, 出现时刻毫秒或 None, 字号；None = 整行字号)。底板跟着译文长时按它算右沿。"""
    lines: list[list[tuple[str, int | None, float | None]]] = [[]]
    size = None
    for t in tokens:
        if t[0] == "tags":
            size = size_after(t[1], size)
        elif t[0] == "nl":
            lines.append([])
        else:
            lines[-1].append((PLAIN.get(t[1], t[1]), t[2], size))
    return lines


def inked(tokens: list[tuple]) -> bool:
    """这一条（一行）有没有看得见的字：空行、只有 `\\h` / 空格的行没有。`textbox` 的底板只盖有字的行。"""
    return any(s.strip() for ln in runs_of(tokens) for s, _ in ln)


def tokens_width(tokens: list[tuple], size: int, font: str, widths: dict) -> float:
    """一条正文画出来的宽（像素）：看得见的每一行里各段的墨迹宽 × 各自的字号，取最宽的那行。行内没有 `\\fs` 时就是整行 × 字号。"""
    return max((sum(widths.get((font, s), 0.0) * (sz or size) for s, sz in ln) for ln in runs_of(tokens)), default=0.0)


def shift_times(block: str, a: int, dur: int) -> str:
    """一个 tag 块里人写的 `\\t(…)` / `\\fade(…)` 的时刻（相对源行起点）改成相对这一段的起点（源行起点后 `a` 毫秒）：
    段接段连起来和一整条相同，不在每段从头变一遍。`\\t` 没写时刻或结束时刻写 0 的是整条 `[0, dur]`（libass 把结束 0 读成到行尾）；
    时刻减完可以是负的（libass 照算进度），但段开始前已经变完的 `\\t` 换成里面的 tag 本身——结束时刻减到正好 0 会被当成到段尾。"""
    out = []
    for tag in assfile.split_tags(block):
        m = re.fullmatch(r"\\(t|fade)\((.*)\)\s*", tag, re.S)
        if not m:
            out.append(tag)
            continue
        args = split_args(m[2])
        if m[1] == "fade" and len(args) == 7:
            out.append("\\fade(%s,%s,%s,%d,%d,%d,%d)" % (*args[:3], *(int(float(v)) - a for v in args[3:])))
            continue
        if m[1] == "t":
            nums = [x for x in args if not x.lstrip().startswith("\\")]
            rest = ",".join(x for x in args if x.lstrip().startswith("\\"))
            t1, t2 = (float(nums[0]), float(nums[1]) or float(dur)) if len(nums) >= 2 else (0.0, float(dur))
            if t2 - a <= 0:
                out.append(rest)
                continue
            accel = nums[2] if len(nums) >= 3 else nums[0] if len(nums) == 1 else None
            out.append("\\t(%d,%d,%s%s)" % (t1 - a, t2 - a, accel + "," if accel else "", rest))
            continue
        out.append(tag)
    return "".join(out)


def split_args(s: str) -> list[str]:
    """tag 参数按顶层逗号切（`\\t(0,500,\\clip(1,2,3,4))` 里 clip 的逗号不切）。"""
    out, cur, depth = [], "", 0
    for c in s:
        if c == "," and depth == 0:
            out.append(cur)
            cur = ""
            continue
        cur += c
        depth += (c == "(") - (c == ")")
    out.append(cur)
    return out


def shift_move(where: str | None, a: int, dur: int) -> str | None:
    """人写的 `\\move(x0,y0,x1,y1[,t1,t2])`（时刻相对源行起点）改成相对从 `a` 毫秒开始的这一段：没写时刻是整条 `[0, dur]`；
    这一段开始前已经走完的换成终点的 `\\pos`（libass 把两个时刻都 ≤ 0 读成整条）。别的原样。"""
    m = re.fullmatch(r"\\move\((.*)\)", where or "")
    if not m or not a:
        return where
    v = assfile.numbers(m[1])
    t1, t2 = (v[4], v[5]) if len(v) >= 6 else (0, dur)
    if t2 - a <= 0:
        return "\\pos(%g,%g)" % (v[2], v[3])
    return "\\move(%g,%g,%g,%g,%d,%d)" % (v[0], v[1], v[2], v[3], t1 - a, t2 - a)


def cut_seg(seg: tuple, at: int) -> tuple:
    """运动的一段 `(起, 止, 起点, 止点)` 从 `at`（µs）切开、只留后半：起点按时间插值。"""
    a, z, p0, p1 = seg
    if p0 is None:
        return (at, z, None, None)
    f = (at - a) / (z - a) if z > a else 1.0
    return (at, z, (p0[0] + (p1[0] - p0[0]) * f, p0[1] + (p1[1] - p0[1]) * f), p1)


def shift_tokens(tokens: list[tuple], off_ms: int, dur: int) -> list[tuple]:
    """逐字显出的时刻改成从这一段的起点（源行起点后 `off_ms`）算，在这之前已经出现的字直接显出；
    行内人写的 `\\t` / `\\fade` 也换算（`shift_times`）。"""
    out = []
    for t in tokens:
        if t[0] == "ch" and t[2] is not None:
            out.append(("ch", t[1], t[2] - off_ms if t[2] - off_ms > 0 else None))
        elif t[0] == "tags":
            out.append(("tags", shift_times(t[1], off_ms, dur)))
        else:
            out.append(t)
    return out


def fade_tag(fin: int, fout: int, dur: int, a: int, whole: bool) -> str:
    """源行 `[0, dur]` 毫秒上的淡入 `fin` / 淡出 `fout`，落在从 `a` 开始的这一段里的样子。整条就一段（`whole`）时是原样的 `\\fad`；
    在动的行按轨迹拆成几段时用七参数的 `\\fade`（透明度 255 = 全透明），段接段连起来和一整条淡入淡出相同，不在每段从头淡一遍。"""
    if not fin and not fout:
        return ""
    if whole:
        return "\\fad(%d,%d)" % (fin, fout)
    t3 = dur - fout - a if fout else dur - a + 1                       # 没有淡出：透明度到行尾都是 0
    if fin and a < fin:
        return "\\fade(%d,0,255,0,%d,%d,%d)" % (round(255 * (1 - a / fin)), fin - a, t3, max(t3, dur - a))
    if not fout:
        return ""
    if a < dur - fout:
        return "\\fade(0,0,255,0,0,%d,%d)" % (t3, dur - a)
    x = round(255 * (a - (dur - fout)) / fout)                         # 这一段从淡出中间开始
    return "\\fade(%d,%d,255,0,0,0,%d)" % (x, x, dur - a)


def text_hs(x: dict, size: int, tok: list[list[tuple]]) -> float | list[float]:
    """`text_h`，原文逐行字号（`x["sizes"]`）时逐行给：矮行（称号、并排的小标签）的底板不撑到大字那行的高。"""
    if x["mode"] == "rows" and x.get("sizes"):
        return [text_h(x, sz, tok) for sz in x["sizes"]]
    return text_h(x, size, tok)


def text_h(x: dict, size: int, tok: list[list[tuple]]) -> float:
    """正文画出来大约多高（底板竖直方向至少盖到这么高）：一行是字形高（字号 / `export.h_ratio`）；
    整块画的几行按 libass 的行距（`layout.line_centers`：有字的行一个字号、空行半个，末尾的换行不算）。"""
    gh = size / export.h_ratio(x["font"])
    if x["mode"] == "rows":
        return gh
    runs = drawn_runs(tok[0]) if tok else []
    return sum(size * (layout.EMPTY_LINE if not ln else 1.0) for ln in runs) - size + gh if runs else gh


def ink_shift(tokens: list[tuple], size: int, font: str, widths: dict, align: str) -> float:
    """这一行墨迹相对"按墨迹宽、以锚点对齐"算出来的位置偏了多少（像素，右为正）：libass 按字格（步进宽）对齐，
    墨迹在字格里不一定居中——居中偏 (左留白 − 右留白) / 2，左对齐偏左留白，右对齐偏 −右留白（`export.ink_side`）。
    几个可见行（整块画的）取最宽那行（其余行在长底板里差几像素，多盖不露）；行内改过字号的按各段自己的字号。
    底板、长底板的译文左沿按它挪，字不动。"""
    lines = [ln for ln in runs_of(tokens) if ln]
    if not lines:
        return 0.0
    ln = max(lines, key=lambda r: sum(widths.get((font, s), 0.0) * (sz or size) for s, sz in r))
    (s0, z0), (s1, z1) = ln[0], ln[-1]
    lsb = export.ink_side(font, s0, widths)[0] * (z0 or size)
    rsb = export.ink_side(font, s1, widths)[1] * (z1 or size)
    return (lsb - rsb) / 2 if align == "center" else lsb if align == "left" else -rsb


def drawn_runs(tokens: list[tuple]) -> list[list[tuple[str, float | None]]]:
    """`runs_of`，去掉末尾的一个空行：libass 不画末尾的换行（`Hello\\N` 和 `Hello` 一样高）。"""
    runs = runs_of(tokens)
    return runs[:-1] if len(runs) > 1 and not runs[-1] else runs


def free_lines(tokens: list[tuple], axis: float, y: float, valign: str, size: int, font: str, widths: dict, align: str
               ) -> list[tuple[int, float, float, float, float]]:
    """整块画在 `\\pos` 上（`free`）的几行译文画在哪：竖直按锚点 `y`、锚法 `valign` 排行（`layout.line_centers`），
    每行的墨迹中心在行框中心往下 `export.ink_dy` 个字号、高一个字形高；横向按墨迹的锚轴 `axis` 和这一行画出来的宽。
    返回有字的行 (行号, 左沿, 宽, 上沿, 下沿)，不含边距；空行、只有 `\\h` 的行不在里面（空行照样占半行高）。底板跟着字长时用它。"""
    runs = drawn_runs(tokens)
    gh, dy = size / export.h_ratio(font, widths), export.ink_dy(font, widths) * size
    out = []
    for j, (rn, cy) in enumerate(zip(runs, layout.line_centers([not rn for rn in runs], y, valign, size))):
        w = sum(widths.get((font, s), 0.0) * (sz or size) for s, sz in rn)
        if w > 0 and any(s.strip() for s, _ in rn):
            out.append((j, layout.text_span(axis, w, align)[0], w, cy + dy - gh / 2, cy + dy + gh / 2))
    return out


def text_front(cells: list[tuple[str, int | None, float | None]], left: float, w: float, size: int, pad: float,
               dim_from: int | None) -> grow.Front:
    """一行译文显出到哪：逐字跳，右沿按字宽权重（全角 1、半角 0.5，乘这个字的字号）折算到这一行画出来的宽 `w` 上，再外扩底板的边距。
    宽度不定的（`east_asian_width` 是 `A`：`“ ” … — ·`）按全角算：叠加用的是中文字体，libass 实测引号、省略号、破折号都约一个字宽，
    按半个算刚显出的字会露一截；`·` 只有四分之一宽，多算是多盖、不露。
    没有逐字时刻的字（None）从 0 起就在；`dim_from` 不是 None 时是 `dim`：整行从这个时刻起就半透明地画着（逐行显字时是这一行的首字，
    不然是 0）——不能一律当 0：晚出现的那行在首字之前全透明，底板先出来就是一块没字的暗框。"""
    ws = [(1.0 if unicodedata.east_asian_width(c[:1]) in "WFA" else 0.5) * (sz or size) for c, _, sz in cells]
    tot, acc, pts = sum(ws), 0.0, []
    if tot <= 0:
        return []
    for (_, t, _), wt in zip(cells, ws):
        acc += wt
        pts.append((dim_from if dim_from is not None else 0 if t is None else t, left + w * acc / tot + pad))
    return grow.steps(pts)


def dialogue(layer: int, s_us: int, e_us: int, style: str, actor: str, text: str, effect: str = EFFECT_FX) -> str:
    return (f"Dialogue: {layer},{export.ass_time(s_us)},{export.ass_time(e_us)},"
            f"{style}{FX_STYLE_SUFFIX},{actor},0,0,0,{effect},{text}")


class Typesetter:
    """一次处理：`look` + 选项 + 扩展效果。`notes` 收提示（行号, 话），`counts` 收计数。"""

    def __init__(self, look: Look, fx_mods: tuple = (), unknown: str = "error", widths: dict | None = None,
                 video: str | None = None, window: tuple[float, float] | None = None):
        self.look = look
        self.video = video                      # 底板取色读的视频；None 就按字幕稿 [Script Info] 的 FlowOCR Video
        self.window = window                    # 底板只给和这段时间 [s, e)（秒）有交集的行取色（预览只出一段时）；None 是全部
        self.fx = {m.NAME: m for m in fx_mods}
        self.unknown = unknown
        self.widths = widths                    # 已经量好的字宽（连跑时阶段 3 交过来的），量过的不再起 ffmpeg
        self.H = 1080                           # 画面高（run 时从 PlayResY 读）：扩出行时别扩出画面
        self.notes: list[tuple[int, str]] = []
        self.plates_used: set[str] = set()      # 实际画了底板的样式（行上写的 `plate=…` 会和整份的不同），记进 `FlowOCR Typeset` 给阶段 5 提示
        self.white: set[str] = set()            # 主色是默认白的样式（`run` 填）：浅色底色时只给它们改深色字（`fill_tag`）
        lab = platecolor.bgr_to_lab(np.array([[int(look.fill[i:i + 2], 16) for i in (0, 2, 4)]], np.uint8))[0]
        # 浅色、不透明度 ≥ 50% 的底色；取色时底板换成画面色、正文色由 `platecolor.recolor_text` 定，底色不起作用
        self.light = bool(look.plate_color != "on" and lab[0] > platecolor.DARK_L and look.alpha <= alpha_of(50))
        self.counts: dict[str, int] = {}
        self.fills: dict[tuple[str, str], int] = {}  # （占位, 换成的值）-> 处数

    def plate_mode_of(self, src, p: dict) -> tuple[str, bool]:
        """这一行画出来的底板的（画法, 修不修整齐）。只管画出来的底板，擦除标记总按整份的 `plate_src`。
        - 默认用整份的；
        - 行上写了 `plate=<旧值>`（字符串；阶段 3 普通行写的是不带值的 `;plate`，读出来是 True）：先按它展开成原文 / 译文 / 形状；
        - 行上的 `plate_tr=on|off`、`plate_shape=rows|tidy|block` 再逐项覆盖；原文一项照整份（抹原文时译文垫底就是 `text`），写了旧值的照旧值。
        只写了旧值、没写这两项的，画法就是旧值、不修整齐（几何同以前）。写的不认识就打提示、那一项按整份的。"""
        look = self.look
        src_, tr, shape = ("erase" if look.erase else "cover" if look.plate in ("rows", "box", "src", "srcbox") else "keep",
                           "on" if look.plate in ("rows", "box", "text", "textbox") else "off",
                           "block" if layout.whole(look.plate) or look.block else "tidy" if look.tidy else "rows")
        v = p.get("plate")
        legacy = isinstance(v, str) and v in layout.PLATE_MODES
        if isinstance(v, str) and not legacy:
            self.notes.append((src.no, f"plate 只能取 {list(layout.PLATE_MODES)}，这一行写的是 {v!r}：按整份的画"))
        own_tr, own_shape = p.get("plate_tr"), p.get("plate_shape")
        if own_tr is not None and own_tr not in ("on", "off"):
            self.notes.append((src.no, f"plate_tr 只能是 on / off，这一行写的是 {own_tr!r}：按整份的画"))
            own_tr = None
        if own_shape is not None and own_shape not in PLATE_SHAPES:
            self.notes.append((src.no, f"plate_shape 只能取 {list(PLATE_SHAPES)}，这一行写的是 {own_shape!r}：按整份的画"))
            own_shape = None
        if legacy and own_tr is None and own_shape is None:
            return v, False
        if legacy:                                   # 行上的旧值连原文一项一起定（plate=rows 在抹原文的稿里也照样盖原文）
            src_, tr, shape = LEGACY_PLATE[v]
        tr, shape = own_tr or tr, own_shape or shape
        return inner_plate(src_, tr, shape), shape == "tidy"

    def used(self, mode: str, plate_els: list) -> None:
        """记下这一行实际生成了底板事件的样式（阶段 5 按它提示抹的范围，`FlowOCR Typeset` 的 `plates_used`）：一条底板事件都没生成的不记。
        面板（整框盖原文那块）不记：它抹的就是原文。提示按样式说"大致"抹到哪：人挪过、整块画的行退回原框时实际范围和样式的本意有出入。"""
        if plate_els:
            self.plates_used.add(mode)

    def count(self, k: str, n: int = 1) -> None:
        self.counts[k] = self.counts.get(k, 0) + n

    def run(self, doc: assfile.Doc) -> None:
        ev0 = doc.section("Events")
        base = (sum(len(s.lines) + (s.name is not None) for s in doc.sections[:doc.sections.index(ev0)]) + 1
                if ev0 is not None else 0)                       # 按输入文件数行号：restore 之前算
        origin: list[int] = []
        restore(doc, origin)
        info = doc.section("Script Info")
        def play_res(key: str, default: int) -> int:
            return int(next((ln.split(":", 1)[1] for ln in info.lines if ln.startswith(key + ":")), default)) if info else default
        W = play_res("PlayResX", 1920)
        self.H = play_res("PlayResY", 1080)
        st_sec, ev_sec = doc.section("V4+ Styles"), doc.section("Events")
        if ev_sec is None:
            raise ValueError("没有 [Events] 节，不是字幕稿")
        st_names = assfile.format_of(st_sec) or [] if st_sec else []
        styles = {r.get("Name").strip(): r for ln in (st_sec.lines if st_sec else [])
                  if (r := assfile.parse_row(ln, st_names, ("Style",)))}
        ev_names = assfile.format_of(ev_sec)
        if not ev_names or ev_names[-1] != "Text":
            raise ValueError("[Events] 的 Format 不对（最后一个字段要是 Text）")
        legend = placeholders.legend_of(info.lines) if info else {}
        srcs: dict[int, Src] = {}
        for i, ln in enumerate(ev_sec.lines):
            r = assfile.parse_row(ln, ev_names, assfile.EVENT_KINDS)
            if r is None or r.kind != "Dialogue":
                continue
            no = base + origin[i] + 1
            fo = assfile.parse_fo(r.get("Effect"))
            if fo is None and r.get("Effect").strip():
                self.notes.append((no, f"Effect 列是 {r.get('Effect').strip()[:40]!r}，不是源行，原样保留"))
                continue
            text, got = placeholders.apply(r.get("Text"), legend)
            for k, v in got:
                self.fills[(legend[k], v)] = self.fills.get((legend[k], v), 0) + 1
            if placeholders.MARK_RE.search(text):
                self.notes.append((no, "正文里有图例里没有的占位标记，原样留着"))
            srcs[i] = Src(no, r, fo, text)
        self.check_params(srcs.values())
        used = sorted({s.style for s in srcs.values()})
        fallback = styles.get("Default") or next(iter(styles.values()), None)
        base_style = {s: styles.get(s) or fallback for s in used}
        self.white = {s for s, r in base_style.items()
                      if r is not None and s in draft.STYLES and r.get("PrimaryColour").strip().upper() == draft.STYLE_FILL}
        for s in used:
            if s not in styles:
                self.notes.append((0, f"样式 {s!r} 不存在，派生样式照 {fallback.get('Name').strip() if fallback else '（无）'} 生成"))
        fonts = {s: r.get("Fontname").strip() if r else export.FONT_CN for s, r in base_style.items()}
        for s, f in fonts.items():
            if f not in export.FONT_H_RATIO:
                self.notes.append((0, f"样式 {s!r} 的字体 {f!r} 没有量过框高换算（export.FONT_H_RATIO），字号适配按 {export.FONT_CN} 的比例"))
        laid, bad = {}, []
        for i, src in srcs.items():
            if src.fo is None:
                continue
            try:
                laid[i] = self.lay_out(src, fonts[src.style], W)
            except (ValueError, KeyError, IndexError) as e:        # 人手改坏的参数值（tw=1.5s、box 少一个数…）
                bad.append(f"第 {src.no} 行：{type(e).__name__}: {e}")
        if bad:
            raise ValueError(f"fo 参数的值读不了 {len(bad)} 处：" + "；".join(bad[:12]) + ("…" if len(bad) > 12 else ""))
        pairs = [(f, "\n".join(keys)) for x in laid.values() for f, keys in x["measure"]]
        hz = self.look.latin_font and any(x["mode"] == "col" and x["flow"] == "h" for x in laid.values())
        if hz:                                         # 拉丁字体找不找得到：libass 找不到会静默换替身，量出来和替身一样
            pairs += [(f, FONT_PROBE) for f in (self.look.latin_font, MISSING_FONT)]
        widths = export.ink_widths(pairs, known=self.widths)

        def probe(f: str) -> tuple:
            return tuple(widths.get(k) for k in ((f, FONT_PROBE), (export.SIDE, f, FONT_PROBE), (export.TALL, f, FONT_PROBE)))
        if hz and probe(self.look.latin_font) == probe(MISSING_FONT):
            env = os.environ.get(export.FONTS_ENV, "").strip()
            if self.look.latin_font != export.FONT_LATIN:
                why = f"字体文件不在系统字体目录里时设 {export.FONTS_ENV} 指到它所在的目录；量字宽和阶段 5 烧字幕都要设"
            elif env:
                why = f"设了 {export.FONTS_ENV} 时 libass 不看随包的字体目录：把 {export.FONTS_BUNDLED} 里的字体文件也放进 {export.FONTS_ENV} 指的目录"
            elif export.fonts_dir() is None:
                why = (f"随包的字体目录 {export.FONTS_BUNDLED} 不在，或路径里有单引号（ffmpeg 滤镜参数写不进），libass 拿不到它："
                       f"把里面的字体装进系统，或拷到不含单引号的目录并设 {export.FONTS_ENV} 指到那里")
            else:
                why = f"随包的字体目录 {export.FONTS_BUNDLED} 里没有可用的 {export.FONT_LATIN}：重装 flowocr"
            self.notes.append((0, f"拉丁字体 {self.look.latin_font!r} 量出来和找不到字体时的替身一样：多半 libass 找不到它（{why}）"))
        for x in laid.values():
            self.fit(x, widths, W)
        self.same_size(laid)
        self.stack_axes(laid, widths, W)
        out, kinds = [], []                     # kinds：逐行的种类（源行 "src"、生成行是元素的 kind、其余 None），底板取色按它认行
        for i, ln in enumerate(ev_sec.lines):
            if i not in srcs:
                out.append(ln)
                kinds.append(None)
                continue
            src = srcs[i]
            gen = self.generate(laid[i], widths, W) if i in laid else [("plain", self.plain(src))]
            c = replace(src.row, fields=list(src.row.fields))
            c.kind = "Comment"
            c.set("Effect", EFFECT_SRC + src.row.get("Effect"))
            out.append(str(c))
            kinds.append("src")
            out += [g for _, g in gen]
            kinds += [k for k, _ in gen]
            self.count("源行")
            self.count("生成行", len(gen))
        derived = [derive_style(r, s) for s, r in base_style.items() if r is not None]
        if self.look.plate_color == "on" and any(k is not None and k.split("#")[0] == "plate" for k in kinds):
            base = next((r for r in base_style.values() if r is not None), None)
            taken = {ln.split(":", 1)[1].split(",", 1)[0].strip() for ln in derived + (st_sec.lines if st_sec else [])
                     if ln.startswith("Style:")}
            pstyle = next(n for n in (f"{platecolor.STYLE}{k or ''}{FX_STYLE_SUFFIX}" for k in itertools.count())
                          if n not in taken) if base is not None else None
            # 主色不是默认白的样式（人改过的、阶段 3 写了游戏名牌色的 `Name` / `Title`，或第 3 步没有的样式）：正文照它，不自动改色
            mine = {s + FX_STYLE_SUFFIX for s, r in base_style.items()
                    if r is not None and (s not in draft.STYLES or r.get("PrimaryColour").strip().upper() != draft.STYLE_FILL)}
            got = platecolor.apply(out, kinds, self.video_of(info), W, self.H, window=self.window, style=pstyle, keep=mine)
            out = got.lines
            self.count("底板取色", got.sampled)
            self.count("底板小格", got.cells)
            self.count("底板取色·硬解" if got.hw else "底板取色·软解")
            if got.plates > got.sampled:
                self.notes.append((0, f"{got.plates - got.sampled} 块底板在视频结尾之后、没取到样，保留近黑底板"))
            if got.cells and base is not None:
                derived.append(platecolor.plate_style(base, pstyle))
        ev_sec.lines = out
        if st_sec is not None:
            last = max((k for k, ln in enumerate(st_sec.lines) if ln.startswith("Style:")), default=len(st_sec.lines) - 1)
            st_sec.lines[last + 1:last + 1] = derived
        if info is not None:
            lk = self.look
            val = f"plate={lk.plate} alpha=0x{lk.alpha:02X} typewriter={lk.typewriter} fade={lk.fade} flow={lk.flow}" \
                  f"{' erase' if lk.erase else ''}{' tidy' if lk.tidy else ''}{f' fill={rgb_of(lk.fill)}' if lk.fill != OVERLAY_COLOR else ''}" \
                  f"{' label' if lk.label else ''}{' colors' if lk.colors else ''}" \
                  f"{f' plate_color={platecolor.VERSION}' if lk.plate_color == 'on' else ''}" \
                  f"{f' latin_font={lk.latin_font}' if hz or lk.latin_font != export.FONT_LATIN else ''}" \
                  f"{f' plates_used={chr(44).join(sorted(self.plates_used))}' if {ERASES[m] for m in self.plates_used} - {ERASES[lk.plate]} else ''}"
            last = max((k for k, ln in enumerate(info.lines) if ln.strip()), default=-1)
            info.lines.insert(last + 1, f"{INFO_KEY}: {val}")

    def video_of(self, info) -> str:
        """底板取色读的视频：`--video` 给的，否则字幕稿 `[Script Info]` 的 `FlowOCR Video`（阶段 3 照产物记的）。找不到就报错——
        静默退回近黑底板会让人以为取过色。"""
        v = source_video(info, self.video)
        if not v or not Path(v).is_file():
            raise ValueError(f"底板取色要读源视频，{'找不到 ' + repr(v) if v else '字幕稿里没有 ' + VIDEO_KEY}："
                             "用 --video 指定，或 --opt plate_color=off 不取色")
        return v

    def check_params(self, srcs) -> None:
        known = FO_PARAMS | set(self.fx)
        bad = [(s.no, k) for s in srcs if s.fo for k in s.fo if k not in known]
        if bad and self.unknown != "ignore":
            where = "、".join(f"第 {no} 行 {k}" for no, k in bad[:12]) + ("…" if len(bad) > 12 else "")
            raise ValueError(f"不认识的 fo 参数 {len(bad)} 处：{where}。扩展效果用 --fx 加载；要跳过加 --opt unknown=ignore")
        for no, k in bad:
            self.notes.append((no, f"不认识的 fo 参数 {k!r}，跳过"))

    # -- 第 1 步：排版 --

    def lay_out(self, src: Src, font: str, W: int) -> dict:
        """解析一条带 `fo` 的源行，定下哪些参数有效（谁说了算）、要量哪些字宽。字号在 `fit` 里定。"""
        p = src.fo
        text = src.text
        rows_tok, plain, lead, full_ms = text_rows(text)
        if p.get("scroll") and len(rows_tok) > 1:
            # 横滚只有一行：人在字幕稿里加的换行并成一行（不然排版扩出第二行、横滚换算只用第一行，后面的字静默丢掉）
            self.notes.append((src.no, f"横滚的行（scroll）只画一行：{len(rows_tok)} 行并成一行"))
            one = rows_tok[0]
            for r in rows_tok[1:]:
                a, b = (plain[0] or " ")[-1:], next((t[1] for t in r if t[0] == "ch"), " ")
                if one and r and unicodedata.east_asian_width(a) not in "WF" and unicodedata.east_asian_width(b[0]) not in "WF" \
                        and a != " " and b != " ":
                    one = [*one, ("ch", " ", None)]
                one = [*one, *r]
                plain = ["".join(PLAIN.get(t[1], t[1]) for t in one if t[0] == "ch")]
            rows_tok = [one]
        was = parse_was(p.get("was"))
        pos, move, an, fad = (assfile.first_tag(text, k) for k in ("pos", "move", "an", "fad"))
        fs = assfile.first_tag(text, "fs", lead_only=True)      # 整行的字号；行内的 A{\fs80}B 只管后面几个字，不算
        frz, org = (assfile.first_tag(text, k, lead_only=True) for k in ("frz", "org"))   # 整行的转角、转轴（`turn_of`）

        def same(tag_args, recorded):                  # tag 的参数用逗号，fo 里记的用空格
            return tag_args is not None and assfile.numbers(tag_args) == assfile.numbers(recorded)
        moved = ("pos" in was and not same(pos, was["pos"])) or ("move" in was and not same(move, was["move"])) \
            or ("pos" in was and move is not None) or ("move" in was and pos is not None)
        if moved and p.get("col") and pos is None and move is None:   # 竖排列的位置只用来算位移：删掉了就是没挪
            self.notes.append((src.no, "竖排列的行（col）没有 \\pos / \\move：按原列摆"))
            moved = False
        realigned = "an" in was and not same(an, was["an"])
        if realigned and p.get("col"):                 # 竖排列的行没有对齐可言：不用，也不算挪过
            self.notes.append((src.no, f"对齐改过（\\an{an}）：竖排列的行（col）不用对齐，照原样摆"))
            realigned = False
        elif realigned:
            self.notes.append((src.no, f"对齐改过（\\an{an}）：以人为准，这一行按人给的锚点和位置画"))
        moved = moved or realigned
        resized = "fs" in was and not same(fs, was["fs"])
        box = rows_of(p["box"]) if p.get("box") else []
        kind = KIND_OF_STYLE.get(src.style, "line")
        if kind == "block" and not p.get("wrap"):
            kind = "line"
        if moved and not realigned:
            self.notes.append((src.no, "位置改过：以人为准，这一行不按原框逐行摆、不按轨迹走"))
        if resized:
            self.notes.append((src.no, f"字号改过（\\fs{fs}）：以人为准，不再适配"))
        mode = "free"
        fit = p.get("fit")
        cap = max(len(box), int(p["cap"]) if p.get("cap") not in (None, True) else 0)   # 原文框本来装几行（阶段 3 记的）
        base = tuple(box[0][:2]) if box else (0, 0)     # 轨迹 path 记的是原文框的位置：扩出行只改排版，不改这个基准
        src_box = [list(r) for r in box]                 # 扩行之前的原文框：底板跟着字长时原文只在这几行
        reflow = None
        if kind == "line" and fit == "tr" and p.get("rows") and box and not moved and not p.get("scroll"):
            # 正文译文：`box` 是原文整块，译文按它摆行（阶段 3 的 `view_rows` 同一函数、同一组参数）；人改过行数照样走这里
            reflow = body_params(p)
            box, mode = layout.place_rows(src_box, len(plain), reflow["va"], reflow["pitch"], self.H), "rows"
        elif kind != "block" and p.get("rows") and box and not moved:
            n = len(plain)
            if n == len(box):
                mode = "rows"
            elif n > cap == len(box):                      # 多出来的行按原来一行的高度扩出去，逐行摆
                box, mode = layout.expand_rows(box, n - cap, self.H), "rows"
            elif n > cap and len(box) == 1:                # 一个框本来装着几行：框按一行的高度长出去
                box, mode = [layout.expand_box(box[0], cap, n - cap, self.H)], "single"
            elif len(box) == 1:
                mode = "single"
            else:
                self.notes.append((src.no, f"正文 {n} 行、原文框 {len(box)} 个（装 {cap} 行）对不上：不按原框逐行摆"))
            if n > cap and mode != "free":
                self.notes.append((src.no, f"正文 {n} 行、原文框装 {cap} 行：按原来一行的高度扩出 {n - cap} 行（压到别的字不管）"))
        m = re.fullmatch(ACTOR_REGION, src.actor.strip())
        s0, e0 = cs_of(src.row.get("Start")) * 10_000, cs_of(src.row.get("End")) * 10_000
        tw = int(p["tw"]) if p.get("tw") not in (None, True) and full_ms is None else None
        # 逐行显字（阶段 3 的句条目）：人写了 \k 节奏以人为准；行数和段数对不上（人改了行）退回整条匀速
        # 普通行写了 \k 时 rowt 整个不用、也不解析（人改坏的 rowt 不该让整份稿失败）；col 行仍要它定原文各列的起点
        rowt_given = grow_of(p["rowt"]) if p.get("rowt") not in (None, True) and (p.get("col") or full_ms is None) else None
        rowt = rowt_given if full_ms is None else None
        if rowt is not None and not p.get("col") and (mode != "rows" or len(rowt) != len(plain)):
            self.notes.append((src.no, f"rowt 有 {len(rowt)} 段、正文 {len(plain)} 行（{mode}），对不上：按整条的打字机节奏显字"))
            rowt = None
        x = {"src": src, "font": font, "rows_tok": rows_tok, "plain": plain, "lead": lead,
             "has_k": full_ms is not None or bool(tw) or bool(rowt), "tw": tw, "rowt": rowt,
             "full_ms": full_ms if full_ms is not None else max(b for _, b in rowt) if rowt else tw,
             "an": int(an) if an else 5, "pos": pos, "move": move, "fs": float(fs) if fs else None, "fad": fad,
             "box": box, "src_box": src_box, "grow": grow_of(p["grow"]) if p.get("grow") not in (None, True) else None,
             "base": base, "cap": cap, "kind": kind, "mode": mode, "moved": moved, "resized": resized, "reflow": reflow,
             "fit": (fit if fit in ("src", "tr") else "src") if fit and not resized else None,
             "translated": fit == "tr", "path": path_of(p["path"]) if p.get("path") and not moved else None,
             "scroll": box4(p["scroll"]) if p.get("scroll") not in (None, True) and p.get("path") and not moved else None,
             "region": int(m[1]) if m else -1, "start_us": s0, "end_us": e0}
        x["turn"] = turn_of(frz, org, box, pos)
        if x["turn"] and x["path"]:
            self.notes.append((src.no, "按轨迹走的行不转（\\frz 不用）"))
            x["turn"] = ""
        if p.get("col"):
            x["src_rowt"] = rowt_given             # 原文各列的首字时刻：人写了 \k 也照它（底板、src 擦除），见 `vertical.col_timing`
            return self.col_lay_out(x)
        if p.get("flow") is not None:
            self.notes.append((src.no, "flow 只管竖排列的行（col）：这一行没有 col，不用"))
        if kind == "block":
            paras = [re.sub(r"\\N", "", q) for q in re.split(r"\\N\\N", "\\N".join(plain))] if plain else []
            x["paras"], x["wrap"], x["latin"] = paras, int(p["wrap"]), p.get("le") not in (None, True)
            x["measure"] = [(font, layout.width_keys(paras, True))]
        else:
            lines = plain if mode != "single" else ["\n".join(plain)]
            x["lines"] = lines
            # 底板要按画出来的宽：行内 \fs 切开的几段各量各的（tokens_width）；字号适配按整行（fit_line）
            tok_rows = carry_rows(rows_tok) if mode == "rows" else [rows_joined(rows_tok)]
            runs = [s for r in tok_rows for ln in runs_of(r) for s, _ in ln]
            marks = [k for r in tok_rows for k in ruby.keys(ruby.rubies_of(r))]       # Ruby 的位置和读音的宽
            x["measure"] = [(font, runs + layout.width_keys(lines, False) + marks + (list(layout.EM_KEYS) if reflow else [])
                             + (layout.scroll_keys(lines) if x["scroll"] else []))]
        return x

    def fit(self, x: dict, widths: dict, W: int) -> None:
        if x["mode"] == "col":
            self.col_fit(x, widths, W)
            return
        if x["kind"] == "block":
            box = x["box"][0] if x["box"] else [0, 0, W, 0]
            keep = int(x["fs"]) if x["resized"] and x["fs"] is not None else None
            x["size"], x["wrapped"] = layout.block_layout(box, x["paras"], x["wrap"], x["font"], widths, size=keep, latin=x["latin"])
            return
        x["sizes"] = None
        if x["scroll"] and x["box"] and not x["resized"]:
            x["size"] = layout.scroll_size(x["box"][0], x["font"], None if x["translated"] else x["lines"][0], widths)
        elif x["fit"] == "src" and x["mode"] == "rows" and len(x["box"]) > 1 and len(x["lines"]) == len(x["box"]):
            # 原文按原框逐行摆：每行按自己的框适配字号（一句一条之后，名牌下的称号、并排的小标签和正文高度不同，
            # 统一一个字号会把小字撑出框——魔裁存档界面的 `[142] Empty`）；译文整条一个字号
            x["sizes"] = [layout.fit_line([b], [ln], x["font"], widths, False, W) for b, ln in zip(x["box"], x["lines"])]
            x["size"] = max(x["sizes"])
        elif x["fit"] and x["reflow"]:
            # 正文译文（D1）：一字宽跟原文的 `em`，宽过文本框（`bw`，没有就画面）才缩，整条一个字号；没有 `em` 退回 `fit_line`
            x["size"] = layout.body_size(x["box"], x["lines"], x["font"], widths, x["reflow"]["em"], x["reflow"]["bw"], W, x["reflow"]["le"])
        elif x["fit"] and x["box"] and x["mode"] != "free":
            x["size"] = layout.fit_line(x["box"], x["lines"], x["font"], widths, x["fit"] == "tr", W)
        elif x["fit"] and x["box"]:
            # 不按原框逐行摆（行数对不上 / 人挪过）：整块在几个框合起来的范围里适配，但正文行数比原文框装的少时
            # 行高按原来一行的高度算——两行并成一行不该把字放大到两行那么高（owner 2026-09-27 改字幕稿时撞到：\fs51 → \fs102）
            bx, n = x["box"], len(x["lines"])
            y0, y1 = bx[0][1], bx[-1][3]
            union = [min(r[0] for r in bx), y0, max(r[2] for r in bx), y0 + (y1 - y0) * n / max(n, x["cap"])]
            x["size"] = layout.fit_line([union], ["\n".join(x["lines"])], x["font"], widths, x["fit"] == "tr", W)
        else:
            x["size"] = int(x["fs"]) if x["fs"] is not None else 48

    def same_size(self, laid: dict) -> None:
        """同栏同时在屏的选项按钮字号取中位数（`layout.same_size`）；只算还在适配字号的那些。"""
        idx = [i for i, x in laid.items() if x["kind"] in ("choice", "offmain") and x["fit"] and x["box"] and x["mode"] != "col"]
        got = layout.same_size([(laid[i]["start_us"], laid[i]["end_us"], laid[i]["box"][0]) for i in idx],
                               [laid[i]["size"] for i in idx])
        for i, s in zip(idx, got):
            laid[i]["size"] = s
        # 竖排列横排时，同时在屏、原文字号相近的几条取同一字号（`vertical.size_groups`；不按"同一栏"）：
        # 地图上的小标签和画面另一头的大字说明各是各的字号。组字号同时让每块的最长单词放得下（`vertical.shared_size`）。人改过字号的不参加
        hz = [i for i, x in laid.items() if x["mode"] == "col" and x["flow"] == "h" and not x["fixed"]]
        for g in vertical.size_groups([(laid[i]["start_us"], laid[i]["end_us"], laid[i]["src_size"]) for i in hz]):
            xs = [laid[hz[k]] for k in g]
            size, fits = vertical.shared_size([x["size"] for x in xs], [x["word_cap"] for x in xs])
            for x, ok in zip(xs, fits):
                x["size"] = size
                if not ok:
                    self.notes.append((x["src"].no, f"横排块最长的词在最小字号（{size}）下也比块宽上限宽：块按这个词的宽画"))

    def body_tokens(self, x: dict) -> tuple[list, list, list[int]]:
        """普通条目逐行摆的正文元素：（各行的 Ruby 标记、去掉标记的各行元素、各行字号）。排版（`generate`）和共用锚轴的测宽（`stack_axes`）都用这一份，
        行内 `\\fs` 改过的字宽两处一样算。"""
        tok = x["rows_tok"] if x["mode"] == "rows" else [rows_joined(x["rows_tok"])]
        if x["rowt"]:
            tok = with_rowt(tok, x["rowt"], self.look.typewriter != "off")
        elif x["tw"]:
            tok = with_tw(tok, x["tw"], x["mode"] != "rows")
        if x["mode"] == "rows":
            tok = carry_rows(tok)
        marks = [ruby.rubies_of(t) for t in tok]                  # 各处 Ruby（带正文首字的出现时刻）
        tok = [ruby.strip(t) for t in tok]                         # 正文元素里去掉标记（落单、读音空的也去掉）
        sizes = x["sizes"] if x["mode"] == "rows" and x["sizes"] else [x["size"]] * len(tok)
        return marks, tok, sizes

    def stack_axes(self, laid: dict, widths: dict, W: int) -> None:
        """名牌下面的称号和名字共用一根锚轴（`layout.stacked_axes`）：居中、不在动、人没挪过、只有一个原文框的名牌行参加，
        和阶段 3 的 `script.stacks` 同一判据。定下的轴放进 `x["axis"]`，逐行摆时代替这一行自己的框中心；避画面边按一组里最宽的字宽一起推。"""
        idx = [i for i, x in laid.items() if x["kind"] == "name" and x["an"] == layout.ANCHOR["center"] and not x["moved"]
               and not x["path"] and len(x["src_box"]) == 1 and x["mode"] in ("rows", "single")]
        got = layout.stacked_axes([(laid[i]["start_us"], laid[i]["end_us"], laid[i]["src_box"][0]) for i in idx],
                                  [max((tokens_width(t, sz, laid[i]["font"], widths) for _, t, sz in zip(*self.body_tokens(laid[i]))),
                                       default=0.0) for i in idx], W)
        for i, a in zip(idx, got):
            laid[i]["axis"] = a

    # -- 第 2–4 步：元素、运动、时间效果 --

    def generate(self, x: dict, widths: dict, W: int) -> list[tuple[str, str]]:
        """第 2 步（元素）按种类摆好，其余（编号、扩展挂点、第 3 步运动、第 4 步时间效果）面板和普通条目走同一条路。"""
        src, look, p = x["src"], self.look, x["src"].fo
        back = "\\1c&H%s&\\1a&H%02X&" % (look.fill, look.alpha)
        erase = look.erase and bool(p.get("plate"))         # 行上删了 `;plate` 的既不画也不抹（同旧的 plate=src）
        x["erase_rects"] = []
        fad = assfile.numbers(x["fad"]) if x["fad"] and look.fade == "on" else []
        x["fad_ms"] = (int(fad[0]), int(fad[1])) if len(fad) == 2 else (0, 0)
        if any(x["fad_ms"]):
            self.count("fade")
        actor, style = src.actor, src.style
        s_us, e_us, size = x["start_us"], x["end_us"], x["size"]
        x["pad"] = pad = plate_pad_of(x, size)
        user_where = "\\move(%s)" % x["move"] if x["move"] else "\\pos(%s)" % x["pos"] if x["pos"] else ""
        segs, base = [(s_us, e_us, None, None)], (0, 0)
        els: list[Element] = []
        if x["mode"] == "col":
            align, lines = "center", x["lines"]
            box, plates, size = x["box"], *self.col_elements(x, els, back, widths, W)
            if x["path"]:
                segs = layout.motion_segments(x["path"], s_us, e_us)
            base = x["base"]
        elif x["kind"] == "block":
            box = [x["box"][0]] if x["box"] else []
            # 面板按整份的画法门控，不读行上的 `plate`（阶段 3 给每个面板都写了 `plate=box`，不是人写的覆盖）
            if p.get("plate_tr") is not None or p.get("plate_shape") is not None:
                self.notes.append((src.no, "面板的底板按整份画，行上的 plate_tr / plate_shape 不起作用"))
            frame = layout.plate_rects(box, [], None, "box", pad) if p.get("plate") and box else []
            plates = frame if look.plate != "none" else []
            els += [plate_el(pl, back) for pl in plates]
            if erase:
                x["erase_rects"] = frame
                els += [plate_el(pl, back, turn_limit(pl, pad, x["turn"], box), erase=True) for pl in frame]
            body = "\\N".join(x["wrapped"])
            if box and not x["moved"]:                         # 正文整块落在面板的底板里：浅色底时改深色字
                dark = self.fill_tag(style, "box", False) if plates else ""
                els.append(Element(1, box[0][0], box[0][1], "\\an7", "\\fs%d%s" % (size, dark), body, "text", tail2=x["lead"], fade=True))
            else:                                              # 人挪过（\pos / \move）或改过锚点：照人给的画
                els.append(Element(1, 0, 0, "\\an%d" % x["an"] if x["moved"] else "\\an7", "\\fs%d" % size, body, "text",
                                   where=user_where, tail2=x["lead"], fade=True))
            align, lines = "left", x["paras"]
            x["mode_tw"] = "off"
        else:
            align = layout.ALIGN_OF.get(x["an"], {1: "left", 7: "left", 3: "right", 9: "right"}.get(x["an"], "center"))
            ctag = self.color_tag(style, p)
            x["mode_tw"] = look.typewriter if x["has_k"] else "off"
            if x["rowt"]:                     # 逐行起显不受打字机开关管：关了就整行在首字时刻出现（with_rowt）
                x["mode_tw"] = "dim" if look.typewriter == "dim" else "on"
                self.count("rowt")
            if x["has_k"] and (x["tw"] or not x["rowt"] or any(b > a for a, b in x["rowt"])):
                self.count("typewriter")
            box, lines = x["box"], x["lines"]
            marks, tok, sizes = self.body_tokens(x)
            tw = [tokens_width(t, sz, x["font"], widths) for t, sz in zip(tok, sizes)]
            line_ws = [[sum(widths.get((x["font"], s), 0.0) * (z or sz) for s, z in ln) if ln else None for ln in drawn_runs(t)]
                       for t, sz in zip(tok, sizes)]                  # 画出来的每行的宽（读音按它定中心、缩字号；空行 None）
            plate_mode, tidy = self.plate_mode_of(src, p)
            dark = self.fill_tag(style, plate_mode, x["moved"])   # 浅色底时的深色字：等底板真画出来了才加（下面两处）
            if x["scroll"]:
                # D3：按原文的进度比例滚。译文自不必说；原文重画也走它——叠加的字体和原文的字宽不同，一整句几千像素差几个百分点，
                # 只按前沿对齐的话尾巴出屏时错开几百像素。轨迹、排字框、平移基准一起换（同一个换算，排出来的位置和轨迹一致）
                to = layout.scroll_map(x["path"], x["scroll"], layout.scroll_width(x["font"], x["lines"][0], widths) * size)
                x["path"] = [[t, to(b)] for t, b in x["path"]]
                box = x["box"] = [to(box[0])]
                x["base"] = tuple(box[0][:2])
            x["bands"] = None
            if x["mode"] in ("rows", "single"):
                if x["reflow"]:                   # 正文译文：共用锚轴只按原文整块里真实的框（合成的不算）
                    axes = layout.block_axes(box, x["src_box"], x["reflow"]["synth"], tw, align, W)
                else:
                    axes = layout.axes_in_screen(box, tw, align, x["translated"], W, x.get("axis"),
                                                 moving=bool(x["scroll"]) or layout.leaves_screen(x["path"], W))
                ink = [a + ink_shift(t, sz, x["font"], widths, align) for a, t, sz in zip(axes, tok, sizes)]   # 墨迹实际的锚轴
                # 字的锚点：墨迹中心落在这一行的竖直中心上（`export.ink_dy`：libass 竖直居中时墨迹偏下），底板按行中心上下对称地盖
                ys = [(r[1] + r[3]) / 2 - export.ink_dy(x["font"]) * sz for r, sz in zip(box, sizes)]
                x["rubies"] = [ruby.place(m, a, y, "middle", align, sz, lw, x["font"], widths, W)
                               for m, a, y, sz, lw in zip(marks, ink, ys, sizes, line_ws)]
                clip = ""
                if x["scroll"]:
                    # 横滚：底板不动、盖住原文滑过的那条带（时长同源行）；字跟着轨迹走、横向裁到条带里，比屏窄的 ticker 不画到条带外
                    band = x["scroll"]
                    frame = [layout.padded(band, pad)] if p.get("plate") else []
                    plates = frame if plate_mode != "none" else []
                    new = [replace(plate_el(pl, back), still=True) for pl in plates]
                    if erase:
                        x["erase_rects"] = frame
                        new += [replace(plate_el(pl, back, erase=True), still=True) for pl in frame]
                    clip = "\\clip(%.0f,0,%.0f,%d)" % (band[0], band[2], self.H)
                else:
                    plates, new = self.row_plates(x, plate_mode, back, tok, tw, ink, align, widths, tidy)
                    if erase:
                        x["erase_rects"], got = self.row_plates(x, "src", back, tok, tw, ink, align, widths, False, erase=True)
                        new += got
                self.used(plate_mode, [e for e in new if e.kind == "plate"])
                if plates:
                    ctag = dark + ctag
                els += new
                for i, (y, a, t, sz) in enumerate(zip(ys, axes, tok, sizes)):
                    first, full = x["rowt"][i] if x["rowt"] else (None, x["full_ms"])
                    els.append(Element(1, a, y, "\\an%d" % layout.ANCHOR[align], "\\fs%d%s%s" % (sz, ctag, clip),
                                       body_of(t, x["mode_tw"], full, first), "text", tail2=x["lead"], fade=True, tokens=t))
                    els += [self.ruby_el(x, q, ctag, full, first) for q in x["rubies"][i]]
                if x["path"]:
                    segs = layout.motion_segments(x["path"], s_us, e_us)
                base = x["base"]
            else:
                # 整块画在 \pos 上：字号按原来一行的高度适配，一般不冲出原文框的并集，没接 text_h（近似，计划里记过）
                pbox = x["src_box"] if layout.src_only(plate_mode) else box      # 单框扩行时 box 已往下扩，只盖原文就用原文框
                # 各样式（含 text / textbox）的静态底板都按原框加边距；跟着字长时各行按 \pos 的锚点排（`free_lines`），clip 不出静态底板
                frame = layout.plate_rects(pbox, [], None, "box", pad) if p.get("plate") and pbox and plate_mode != "none" else []
                axis = [a + ink_shift(tok[0], size, x["font"], widths, align) for a in assfile.numbers(x["pos"])[:1]] if x["pos"] else []
                x["rubies"] = [[]]
                if marks[0] and (x["move"] or not x["pos"]):
                    self.notes.append((src.no, "整块画在 \\move 上（或没有 \\pos）：这一行不画 Ruby"))
                elif marks[0]:                     # 几行按 \pos 的锚点排（`layout.line_centers`）
                    x["rubies"] = [ruby.place(marks[0], axis[0], assfile.numbers(x["pos"])[1], layout.valign_of(x["an"]), align, size, line_ws[0],
                                              x["font"], widths, W)]
                # 人挪过位置的，底板还在原文框上、不跟着字走：读音也不并进去
                plates = frame if x["moved"] or layout.src_only(plate_mode) else ruby.with_rubies(frame, [[q.rect for q in x["rubies"][0]]], "box", pad)
                new = self.plate_els(x, plates, back, plate_mode, tok, tw, axis, align, widths)
                self.used(plate_mode, new)
                if plates:
                    ctag = dark + ctag
                if erase and x["src_box"]:
                    x["erase_rects"] = layout.plate_rects(x["src_box"], [], None, "box", pad)
                    new += self.plate_els(x, x["erase_rects"], back, "src", tok, tw, axis, align, widths, erase=True)
                els += new
                els.append(Element(1, 0, 0, "\\an%d" % x["an"], "\\fs%d%s" % (size, ctag),
                                   body_of(tok[0], x["mode_tw"], x["full_ms"]), "text",
                                   where=user_where, tail2=x["lead"], fade=True, tokens=tok[0]))
                els += [self.ruby_el(x, q, ctag, x["full_ms"], None) for q in x["rubies"][0]]
            self.count("ruby", sum(len(rs) for rs in x["rubies"]))
        # 扩展效果拿到的是整条一个字号（逐行字号时取最大的那行）：按字号摆位置的扩展和小字行会差一点，已知限度
        # 抹原文、译文不垫底时没有画出来的底板：扩展挂点和区域号退回擦除矩形（和旧 plate=src 下拿到的一样）
        plates = plates or x["erase_rects"]
        line = Line(style, actor, p, s_us, e_us, x["region"], x["kind"], box, lines, size, align, plates, look)
        if look.label and x["region"] >= 0 and plates and x["kind"] != "block":
            # 按画出来的底板边（`plate_el` 四条边各自取整）：边距不是整数时，按没取整的算会差一像素
            px, py = max(round(q[2]) for q in plates) - LABEL_INSET, min(round(q[1]) for q in plates) + LABEL_INSET
            pk = "plate" if any(e.kind == "plate" for e in els) else "erase"
            els.append(Element(2, px, py, "\\an9", "\\fs%d\\bord1\\1c&H%s&" % (max(LABEL_MIN, int(LABEL_SCALE * size)), LABEL_COLOR),
                               f"{x['region']}" + ("ui" if style == "UI" else ""), "label", still=bool(x["scroll"]),
                               # 竖排的列各自晚出现：区域号和最早出现的那块底板一起出现
                               t0=min((e.t0 for e in els if e.kind == pk), default=0) if x["mode"] == "col" else 0))
        for name, mod in self.fx.items():
            if name in p and hasattr(mod, "elements"):
                els += list(mod.elements(line, p[name]))
        x["line"] = line
        self.count(x["kind"])
        return self.emit(x, els, segs, base)

    def row_plates(self, x: dict, mode: str, back: str, tok: list[list[tuple]], tw: list[float], ink: list[float], align: str,
                   widths: dict, tidy: bool, erase: bool = False) -> tuple[list[list[float]], list[Element]]:
        """逐行摆的行（`rows` / `single`，不横滚）按画法 `mode` 出底板：返回（静态矩形, 元素）。画出来的底板和擦除标记（`src`）各调一次。
        `tidy`：静态矩形修整齐（`layout.tidy`），打字机行全字出现时贴满修过的矩形（`plate_els` 的 `before`）；`erase`：出擦除标记。"""
        p, box, pad, size = x["src"].fo, x["box"], x["pad"], x["size"]
        x["bands"] = None
        if not p.get("plate") or mode == "none":
            return [], []
        # 译文行数和原文整块不同（n ≠ k）：底板盖住原文整块 ∪ 译文各行
        spread = bool(x["reflow"]) and len(box) != len(x["src_box"])
        if spread and mode == "rows":
            # 逐行配对盖不全原文、又会上下叠：译文各行、原文各行、读音拼成不重叠的横条，记下每条盖着谁（跟着字长时按它找这一条的几段）
            got = layout.row_bands(box, tw, ink, align, text_hs(x, size, tok), x["src_box"], pad,
                                   [q.rect for rs in x["rubies"] for q in rs])
            plates = [b for b, _ in got]
            x["bands"] = [c for _, c in got]
        else:
            cover_w = [w if inked(t) else 0.0 for t, w in zip(tok, tw)] if mode == "textbox" else tw   # textbox 不算没字的行
            bare = layout.plate_rects(x["src_box"] if layout.src_only(mode) else box, cover_w, ink, mode, pad, align,
                                      text_hs(x, size, tok), src_rows=x["src_box"] if spread else None)
            plates = (bare if layout.src_only(mode)            # 只盖原文：译文扩出的行、读音都不并进来
                      else ruby.with_rubies(bare, [[q.rect for q in rs] for rs in x["rubies"]], mode, pad))
        if not tidy or layout.whole(mode):
            return plates, self.plate_els(x, plates, back, mode, tok, tw, ink, align, widths, erase=erase)
        static = layout.tidy(plates, max(x["sizes"]) if x["sizes"] else size)
        return static, self.plate_els(x, static, back, mode, tok, tw, ink, align, widths, before=plates)

    def plate_els(self, x: dict, plates: list[list[float]], back: str, plate_mode: str, tok: list[list[tuple]],
                  tw: list[float], axes: list[float], align: str, widths: dict, erase: bool = False,
                  before: list[list[float]] | None = None) -> list[Element]:
        """底板元素。打字机行（逐字显出、不在动、人没挪过位置）跟着字长：只盖原文已出现的部分 ∪ 译文已显出的部分
        （`text` / `textbox` 方案只算译文，`src` 方案只算原文），见 `grow`；全字出现后是两者的并集（两段相连时就是静态底板）。其余照静态底板画。
        转过的行（`turn`，倾斜的整块）：`\\clip` 是屏幕坐标、不随 `\\frz` 转，改用 `\\fscx` 把底板沿自己的方向拉长（`grow.scale_parts`），
        一行不在两个左沿之间切块（`grow.row_edges` 的 `split`）；擦除标记另带静态的外接框上限（`turn_limit`）。
        底板取色（`plate_color=on`，和抹原文互斥）不认 `\\fscx`，转过的行取色时照静态画。
        `plates` 已经并进了读音（`ruby.with_rubies`）；整块画在 \\pos 上的几行按锚点排（`free_lines`）；
        读音在正文首字出现时整段出现，它那一段的右沿那时一下跳到读音的右沿。
        `erase`：出擦除标记（`plate_el` 的 `erase`），不计数。`before`：修整齐之前的矩形（`row_plates`）：修过的那块在这一行全字出现时贴满。"""
        turned = bool(x["turn"])

        def mk(rect, tags="", static=None):
            limit = turn_limit(static or rect, x["pad"], x["turn"], x["src_box"]) if erase and turned else ""
            return plate_el(rect, back, tags + limit, erase)

        def draw(static, edges: list[grow.Edges]) -> list[Element]:
            """几块底板的四条边 → 元素：没转的画 `static` 加 `\\clip` 链，转过的按 `\\fscx` 分段画。"""
            if turned:
                return [mk(r, tags, static) for e in edges for r, tags in grow.scale_parts(e)]
            return [mk(static, grow.clip_tags(*e)) for e in edges]
        if (not plates or x["mode_tw"] == "off" or x["path"] or x["moved"] or not axes
                or turned and self.look.plate_color == "on"):
            return [mk(pl) for pl in plates]
        if not erase:
            self.count("plate_grow")

        def fill(i: int, parties) -> float | None:
            """修整齐改过第 i 块时，各段都长完的时刻（贴满修过的矩形）；没改过是 None。"""
            if before is None or before[i] == plates[i]:
                return None
            return max((f[-1][0] for _, f in parties if f), default=None)
        pad, size, font = x["pad"], x["size"], x["font"]
        src = [] if plate_mode in ("text", "textbox") else self.source_lines(x)
        rubies = x["rubies"]
        if plate_mode == "srcbox":                       # 只盖原文、一整块：已出现的原文各段的外接矩形
            return draw(plates[0], [grow.bbox_edges(plates[0], [(r[0] - pad, r[1] - pad, r[3] + pad, f) for r, f in src])])
        if plate_mode == "src" and x["mode"] == "rows":   # 一个原文框一块（`plates` 按 `src_box` 算的），各自跟着这一行原文长
            return [el for i, (static, (r, f)) in enumerate(zip(plates, src))
                    for el in draw(static, grow.row_edges(static, [(r[0] - pad, f)], fill(i, [(r[0] - pad, f)]), not turned))]

        def ruby_front(q: ruby.Placed, dim_from: int | None) -> grow.Front:
            t = dim_from if dim_from is not None else q.ruby.t or 0
            return grow.steps([(t, q.rect[2] + pad)])
        if x["mode"] == "rows":
            off = x["box"].index(x["src_box"][0]) if x["src_box"] and x["src_box"][0] in x["box"] else 0
            rows = []
            for i, (r, a, t, w) in enumerate(zip(x["box"], axes, tok, tw)):
                left = layout.text_span(a, w, align)[0]
                cells = [c for ln in cells_of(t) for c in ln]     # 一行里罕见的软换行 \n 压平成一行算：前半行打完时右沿偏窄、可能露一截，罕见、不处理
                sz = x["sizes"][i] if x["sizes"] else size
                dim_from = (x["rowt"][i][0] if x["rowt"] else 0) if x["mode_tw"] == "dim" else None
                rows.append((r, text_front(cells, left, w, sz, pad, dim_from), left, dim_from))
            if x["bands"] is not None:
                # 横条拼的底板（正文译文 n ≠ k 的 rows 方案）：每条按盖着它的那几段长——译文各行、原文各行、读音，下标同 `layout.row_bands` 的顺序
                grows = ([(left - pad, f) for _, f, left, _ in rows] + [(sr[0] - pad, sf) for sr, sf in src]
                         + [(min(left, q.rect[0]) - pad, ruby_front(q, d)) for (_, _, left, d), rs in zip(rows, rubies) for q in rs])
                return [el for i, (static, cover) in enumerate(zip(plates, x["bands"]))
                        for el in draw(static, grow.row_edges(static, [grows[j] for j in sorted(cover)],
                                                              fill(i, [grows[j] for j in sorted(cover)]), not turned))]
            if plate_mode in ("box", "textbox"):
                pieces = [(r[0] - pad, r[1] - pad, r[3] + pad, f) for r, f in src]
                th = text_hs(x, size, tok)         # 译文的竖直范围和静态底板同一个算法（`layout.row_span`），全字后 clip 等于静态底板
                ths = th if isinstance(th, list) else [th] * len(rows)
                pieces += [(left - pad, layout.row_span(r, h)[0] - pad, layout.row_span(r, h)[1] + pad, f) for (r, f, left, _), h, t in zip(rows, ths, tok)
                           if plate_mode == "box" or inked(t)]        # textbox 和静态底板一样不算没有字的行（空行、只有 \h 的行）
                pieces += [(q.rect[0] - pad, q.rect[1] - pad, q.rect[3] + pad, ruby_front(q, row[3])) for row, rs in zip(rows, rubies) for q in rs]
                return draw(plates[0], [grow.bbox_edges(plates[0], pieces)])
            out = []
            for i, (static, (r, f, left, d)) in enumerate(zip(plates, rows)):
                parties = [(left - pad, f)]
                if 0 <= i - off < len(src):
                    sr, sf = src[i - off]
                    parties.append((sr[0] - pad, sf))
                # 读音那一段从正文左沿（读音伸到左边外面时从读音左沿）长起：和正文同一个左沿就不多切一块
                parties += [(min(left, q.rect[0]) - pad, ruby_front(q, d)) for q in rubies[i]]
                out += draw(static, grow.row_edges(static, parties, fill(i, parties), not turned))
            return out
        # 整块画在 \pos 上（行数对不上的 free；人挪过的上面已经只画静态底板）：各行按锚点和 libass 的行距排（`free_lines`）
        static = plates[0]
        lines = cells_of(tok[0])
        dim_from = 0 if x["mode_tw"] == "dim" else None
        pieces = [(r[0] - pad, r[1] - pad, r[3] + pad, f) for r, f in src]
        if layout.src_only(plate_mode):
            return draw(static, [grow.bbox_edges(static, pieces)])
        y = assfile.numbers(x["pos"])[1]
        for j, left, w, ya, yb in free_lines(tok[0], axes[0], y, layout.valign_of(x["an"]), size, font, widths, align):
            pieces.append((left - pad, ya - pad, yb + pad, text_front(lines[j], left, w, size, pad, dim_from)))
        pieces += [(q.rect[0] - pad, q.rect[1] - pad, q.rect[3] + pad, ruby_front(q, dim_from)) for q in rubies[0]]
        return draw(static, [grow.bbox_edges(static, pieces)])

    def fill_tag(self, style: str, mode: str, moved: bool) -> str:
        """浅色底色（`light`）时正文改深色字、描边换成底色（同底板取色的 `platecolor.recolor_text`）：只给正文确实落在画出来的底板上的行——
        画法不是只盖原文的（`src` / `srcbox` 的译文伸出原框）、不是不画、人没挪过位置；人改过主色的样式不动（`white`）。"""
        if not self.light or moved or mode == "none" or layout.src_only(mode) or style not in self.white:
            return ""
        return "\\1c&H1A1A1A&\\3c&H%s&" % self.look.fill

    def color_tag(self, style: str, p: dict) -> str:
        """`dev` 的字色：UI 黄、非主轨浅蓝；别的不加。"""
        look = self.look
        color = (UI_COLOR if look.colors and style == "UI" else OFFMAIN_COLOR if look.colors and p.get("off") else None)
        return "\\1c&H%s&" % color if color else ""

    # -- 竖排的列（`col` 行，`vertical`）--

    def col_lay_out(self, x: dict) -> dict:
        """`col` 行（阶段 3 的 `script.draft_col`：`box` 是从右往左的原文列）：选摆法（`vertical.flow_of`，行上的 `flow`、阶段 4 的 `flow` 覆盖）、
        定要量的字宽。`\\an` 对它没意义（`lay_out` 里改了不算挪过）；人在里面加的 Ruby 不画。"""
        src, p, font = x["src"], x["src"].fo, x["font"]
        if not x["box"]:
            raise ValueError("col 行要有 box（原文的列）")
        forced = p.get("flow")
        if forced is not None and forced not in ("v", "h"):
            raise ValueError(f"flow 只能是 v / h：{forced!r}")
        rows = x["rows_tok"]
        if any(ruby.rubies_of(r) for r in rows):
            self.notes.append((src.no, "竖排列的行（col）里的 Ruby 不画"))
            rows = [ruby.strip(r) for r in rows]
        x["col_rows"] = rows
        # 人挪过：译文的位移（坐标坏了在这里报，`run` 带上源行号）
        x["shift"] = vertical.col_offset(parse_was(p.get("was")), x["pos"], x["move"]) if x["moved"] else None
        x["flow"] = vertical.flow_of("".join(x["plain"]), forced or (self.look.flow if self.look.flow != "auto" else None))
        x["fixed"] = x["fit"] is None and x["fs"] is not None          # 人改过字号（或没有 fit）：不再适配
        x["mode"], x["lines"] = "col", x["plain"]
        keys = [*layout.COL_INK_KEYS, *layout.EM_KEYS]          # 原文的字号（`col_size`）按样式的字体
        x["hfont"] = (self.look.latin_font or font) if x["flow"] == "h" else font
        if x["flow"] == "v":
            x["measure"] = [(font, keys + [k for r in rows for k in vertical.run_keys(r)])]
        else:
            hkeys = [vertical.word_text(w) for w in vertical.words_of(rows)] + [*vertical.SPACE_KEYS, vertical.CAP_KEY, export.METRIC_REF]
            x["measure"] = [(font, keys + hkeys)] if x["hfont"] == font else [(font, keys), (x["hfont"], hkeys)]
        self.count("col")
        self.count("col_" + x["flow"])
        return x

    def col_fit(self, x: dict, widths: dict, W: int) -> None:
        """`col` 行的字号：起点是阶段 3 按原文自己的字距定的字号（`layout.col_size`，记在 `was` 的 `fs` 里——行里的 `\\fs` 没改过时就是它；
        `was` 里没有时按列宽的上限算），人改了 `\\fs` 就是人给的；竖排接着分列（`vertical.fit_columns`，可能缩字号），
        横排换成拉丁字号（`vertical.latin_size`），块在 `col_elements` 里排（同时在屏的几条先在 `same_size` 里取同一字号）。
        人分的列：译文 `\\N` 段数等于原文列数、且不止一列（一列原文时一段译文不算人分过，照自动分，写不下才能往左加列）。"""
        font, box = x["font"], x["box"]
        was = parse_was(x["src"].fo.get("was"))
        # 原文的字号：底板边距按它（`col_elements`），擦除范围不随译文的语种、缩字号、人改的 \fs 变
        x["src_size"] = int(float(was["fs"])) if was.get("fs") else layout.col_size(box, [], font, widths)
        size0 = int(x["fs"]) if x["fixed"] else x["src_size"]
        if x["flow"] == "h":
            x["size"] = size0 if x["fixed"] else vertical.latin_size(size0, x["hfont"], widths)
            x["word_cap"] = vertical.word_cap(vertical.words_of(x["col_rows"]), x["hfont"], widths, W)
            return
        rows = x["col_rows"]
        given = [vertical.cells_of(r, font, widths) for r in carry_rows(rows)] if len(rows) == len(box) > 1 else None
        cells = vertical.cells_of([t for r in rows for t in r], font, widths)
        x["size"], x["vcols"], x["vslots"], ok = vertical.fit_columns(cells, given, box, size0, x["fixed"], self.H, font, widths)
        if not ok:
            self.notes.append((x["src"].no, f"竖排的译文在画面里写不下（字号 {x['size']}、{len(x['vcols'])} 列）：最后一列超出画面"))

    def col_elements(self, x: dict, els: list[Element], back: str, widths: dict, W: int) -> tuple[list[list[float]], int]:
        """`col` 行的元素加进 `els`：竖排每格一条字（`vertical.columns`）、横排每行一条（`vertical.block`），底板见 `vertical.plates`。返回（底板矩形, 字号）。
        * 时刻（`vertical.col_timing`）：`rowt` 一段对一列原文。竖排的译文列数等于原文列数时每列在自己的 (首字, 全字) 里逐字显出，横排整块从最早一列的首字到最晚一列的全字；
          竖排列数对不上时退回整条的 `tw`；人写了 `\\k` 时译文照人写的，原文列的首字时刻仍按 `rowt`。关了打字机也按首字起显（同 `with_rowt`）。横排块里的拉丁字母按整词出（`vertical.by_word`）。
        * 底板（元素的 `t0`，`vertical.Timing.starts`）：每块从它盖着的那几列里最早出现的时刻起——原文列从自己的首字时刻（`src` 擦除也一样，不提前抹还没出现的列），
          译文列从它的首字出现时刻；底板取色时逐字行的字色按它所在那块底板定（`group`，按挪动之前的坐标归块）。
        * 人挪过位置（`vertical.col_offset`）：译文和只盖译文的底板跟着平移 / 跟着人写的 `\\move` 走，盖原文的底板和 `src` 擦除留在原列。"""
        src, p, look, font = x["src"], x["src"].fo, self.look, x["font"]
        box = x["box"]
        typing = look.typewriter != "off"
        # 人写了 \\k 节奏时 `lay_out` 已让 tw / rowt 作废，`full_ms` 是 \\k 的全字时刻；原文列的首字时刻仍是阶段 3 的 `rowt`（`src_rowt`）
        k_full = x["full_ms"] if x["has_k"] and x["tw"] is None and x["rowt"] is None else None
        size = x["size"]
        if x["flow"] == "v":
            cols = x["vcols"]
            tm = vertical.col_timing(x["src_rowt"], x["tw"], k_full, len(box), len(cols), look.typewriter, len(x["col_rows"]) > 1)
            cols = vertical.timed(cols, tm.spans, tm.tw, typing)
            glyphs, trs = vertical.columns(cols, x["vslots"], size, font, widths, tm.spans, tm.full)
        else:
            tm = vertical.col_timing(x["src_rowt"], x["tw"], k_full, len(box), None, look.typewriter, False)
            hf = x["hfont"]
            lines, centers, rect, line_rects = vertical.block(vertical.words_of(x["col_rows"]), box, size, hf, widths, W, self.H)
            toks = vertical.line_tokens(lines)
            if tm.spans:
                toks = vertical.by_word(vertical.timed_flat(toks, *tm.spans[0], typing))
            elif tm.tw:
                toks = vertical.by_word(with_tw(toks, tm.tw, False))
            dy = export.ink_dy(hf, widths) * size
            fn = "\\fn" + hf if hf != font else ""
            glyphs = [vertical.Glyph(c[0], c[1] - dy, t, size, fn, tm.spans[0][0] if tm.spans else None, tm.full, 0)
                      for c, t in zip(centers, toks)]
            trs = [rect] if lines else []
        self.notes += [(src.no, m) for m in tm.notes]
        x["mode_tw"], x["full_ms"], x["size"] = tm.mode, tm.full, size
        if tm.mode != "off":
            self.count("typewriter")
        n = len(trs)
        starts = tm.starts(glyphs, n)
        x["pad"] = pad = plate_pad_of(x, x["src_size"])
        plate_mode, _ = self.plate_mode_of(src, p)            # 竖排列不修整齐
        pl = vertical.plates(plate_mode, box, trs, pad, x["flow"] == "v", x["moved"], line_rects if x["flow"] == "h" else ()) \
            if p.get("plate") else []
        self.used(plate_mode, pl)
        rects = [q.rect for q in pl]
        groups = [i if q.group is None else q.group for i, q in enumerate(pl)]
        shift = x["shift"]

        def where(px: float, py: float, moving: bool) -> str | None:
            return vertical.moved_where(px, py, shift) if shift is not None and moving else None
        for i, q in enumerate(pl):
            el = plate_el(q.rect, back)
            el.t0, el.group = min((starts[c] for c in q.cover), default=0), groups[i]
            el.where = where(el.x, el.y, bool(q.cover) and all(c < n for c in q.cover))
            els.append(el)
        if look.erase and p.get("plate"):          # 擦除标记：原文每列一块，从这一列的首字时刻起，人挪过时留在原列
            er = vertical.plates("src", box, trs, pad, x["flow"] == "v", x["moved"])
            x["erase_rects"] = [q.rect for q in er]
            for q, col in zip(er, box):              # 每列一块、和原文列一一对应；转过的列另带静态的外接框上限（`turn_limit`，只按自己这一列）
                el = plate_el(q.rect, back, turn_limit(q.rect, pad, x["turn"], [col]), erase=True)
                el.t0 = min((starts[c] for c in q.cover), default=0)
                el.where = where(el.x, el.y, bool(q.cover) and all(c < n for c in q.cover))
                els.append(el)
        ctag = (self.fill_tag(src.style, plate_mode, x["moved"]) if pl else "") + self.color_tag(src.style, p)
        for g in glyphs:
            els.append(Element(1, g.x, g.y, "\\an5", "\\fs%d%s%s" % (g.size, ctag, g.tail), body_of(g.tokens, tm.mode, g.full, g.first), "text",
                               where=where(g.x, g.y, True), tail2=x["lead"], fade=True, tokens=g.tokens,
                               group=groups[vertical.owner(g.x, g.y, rects)] if rects else None))
        return rects, size

    def ruby_el(self, x: dict, q: ruby.Placed, ctag: str, full: int | None, first: int | None) -> Element:
        """一处 Ruby 的读音元素：和正文同一种（`text`，底板取色一起改字色）、同样的字色 tag 和行首块，前面接正文开头处生效的样式块；
        跟着这一行淡入淡出、按轨迹分段（带自己的记号），打字机时正文第一个字出现时整段出现、`dim` 时跟着这一行半透明。"""
        t = ruby.tokens_of(q)
        return Element(1, q.x, q.y, "\\an2", "\\fs%d%s" % (q.size, ctag), body_of(t, x["mode_tw"], full, first), "text",
                       tail2=x["lead"], fade=True, tokens=t)

    def source_lines(self, x: dict) -> list[tuple[list[float], grow.Front]]:
        """原文各行（文字的框，没外扩）和它的右沿：在（首字, 全字）之间从左沿匀速长到右沿，领先 `GROW_LEAD` 个行高，再外扩底板的边距。
        时刻取 `fo` 的 `grow`（一行一段）；一个框装几行原文（`single`）时这个框按 `cap` 等分、这一段按行等分
        （逐行摆的 `rows` 里一个框装几行时整格从左往右长，不等分：那里的框和正文行一一对应）。
        没有 `grow`（人手加的打字机）或段数对不上（人改过 `box`）：原文在 `[0, 全字出现]` 里按框宽比例在各行间顺次匀速长。"""
        src, segs, pad = x["src_box"], x["grow"], x["pad"]
        if segs is not None and len(segs) != len(src):
            self.notes.append((x["src"].no, f"grow 有 {len(segs)} 段、原文框 {len(src)} 个，对不上：底板按整条的打字机节奏估原文"))
            segs = None
        if x["mode"] == "single" and len(src) == 1 and x["cap"] > 1:
            r, k = src[0], x["cap"]
            hh = (r[3] - r[1]) / k
            geo = [[r[0], r[1] + i * hh, r[2], r[1] + (i + 1) * hh] for i in range(k)]
            if segs:
                s, f = segs[0]
                segs = [(s + (f - s) * i / k, s + (f - s) * (i + 1) / k) for i in range(k)]
        else:
            geo = src
        if not segs:
            full = x["full_ms"] or 0
            ws = [max(0.0, r[2] - r[0]) for r in geo]
            tot, acc, segs = sum(ws) or 1.0, 0.0, []
            for w in ws:
                segs.append((full * acc / tot, full * (acc + w) / tot))
                acc += w
        out = []
        for r, (s, f) in zip(geo, segs):
            lead = GROW_LEAD * (r[3] - r[1])
            out.append((r, grow.ramp(s, f, min(r[0] + lead, r[2]) + pad, r[2] + pad)))
        return out

    def emit(self, x: dict, els: list[Element], segs, base) -> list[tuple[str, str]]:
        """第 3、4 步：所有元素一起按轨迹逐段展开，每段各一套（底板、正文、编号的先后照元素的顺序）；
        时间效果按**源行**的时间算——拆成几段时淡入淡出换成各段的 `\\fade`、逐字显出的时刻和人写的 `\\t` / `\\fade`
        都减去这一段的起点，不在每段从头放一遍。扩展效果的 `tags` 挂点在每一段的元素定稿之后调，改的东西各段都在。
        不动的元素（`still`：横滚的条带底板、区域号）不跟着切段，整条只出一次。
        段间接缝：前一段的终点写成后一段**写出来的**起点（`ass_time` 起止都向下取整到厘秒，接缝两边写成同一个厘秒，
        不空出、也不重叠；原来起点向上取整时，照各自取整会空出一厘秒、正好漏掉落在接缝上的那一帧）。"""
        src, p = x["src"], x["src"].fo
        s_us, e_us = x["start_us"], x["end_us"]
        dur, (fin, fout) = (e_us - s_us) // 1000, x["fad_ms"]
        whole = len(segs) == 1
        out = []

        def piece(el: Element, seg, whole: bool, orig=None, end: int | None = None) -> tuple[str, str]:
            a = (seg[0] - s_us) // 1000
            ftag = fade_tag(fin, fout, dur, a, whole)
            full = x["full_ms"] - a if x["full_ms"] is not None and x["full_ms"] - a > 0 else None
            e = el if whole else replace(
                el, tail2=shift_times(el.tail2, a, dur), where=shift_move(el.where, a, dur),
                body=el.body if el.tokens is None else body_of(shift_tokens(el.tokens, a, dur), x["mode_tw"], full))
            e = replace(e)
            for name, mod in self.fx.items():
                if name in p and hasattr(mod, "tags"):
                    mod.tags(x["line"], p[name], e)
            # 晚出现、从段中间切开的元素沿用整段的 \move 端点、起始时刻取负（`orig`）：和先出现的同一条插值，拼严的几块不在切开处各自取整、错开一像素
            # 平移量按两条写进 ASS 的起点（厘秒，向下取整）之差算：按原始时刻算，非整厘秒的段会差出几毫秒、拼块错开
            late = (export.ass_cs(seg[0]) - export.ass_cs(orig[0])) * 10_000 if orig else 0
            where = (e.where if e.where is not None else "\\pos(%.0f,%.0f)" % (e.x, e.y) if e.still
                     else layout.pos_tag(e.x, e.y, orig or seg, base, late))
            turn, tail = x.get("turn", ""), e.tail
            if turn and OWN_FRZ.search(tail) and (got := own_turn(turn, where, tail)):
                turn, where, tail = got
            text = "{%s%s%s%s%s%s}%s" % (e.head, where, turn, tail, ftag if e.fade else "", e.tail2, e.body)
            if e.kind == "text":            # 行内回到样式色的 `\1c`（剧本样式的闭标签）回到这一行的字色（dev 的黄 / 浅蓝、人在行首写的颜色）
                text = assfile.recolor_inline(text, assfile.head_color(text))
            kind = e.kind if e.group is None else f"{e.kind}#{e.group}"
            row = dialogue(e.layer, seg[0], seg[1] if end is None else end, src.style, src.actor, text, e.effect)
            return kind, ("Comment:" + row[len("Dialogue:"):] if e.kind == "erase" else row)
        out += [piece(el, (s_us, e_us, None, None), True) for el in els if el.still]
        for i, seg in enumerate(segs):
            end = export.ass_cs(segs[i + 1][0]) * 10_000 if i + 1 < len(segs) else None
            for el in els:
                if el.still:
                    continue
                at = s_us + el.t0 * 1000             # 晚出现的元素（竖排的列）：这一段从它出现时切开，时间效果按切开后的起点换算
                if el.t0 and at > seg[0]:
                    if at < seg[1]:
                        out.append(piece(el, cut_seg(seg, at), False, seg, end))
                    continue
                out.append(piece(el, seg, whole, None, end))
        return out

    def plain(self, src: Src) -> str:
        """不带 `fo` 的源行：照主流 tag 原样生成一条，只换派生样式、标 `fo-fx`。"""
        r = replace(src.row, fields=list(src.row.fields))
        r.set("Text", src.text)
        r.set("Style", src.style + FX_STYLE_SUFFIX)
        r.set("Effect", EFFECT_FX)
        self.count("plain")
        return str(r)


LOOK_OPTIONS = ("plate_src", "plate_tr", "plate_shape", "plate_fill", "plate_opacity", "plate", "plate_alpha", "plate_color",
                "typewriter", "fade", "flow", "latin_font", "unknown")
"""阶段 4 的 `--opt` 认的键（`look_of` 读的全部）。连跑的叠加预设、预览工具按它把选项分给阶段 4，别另抄一份（另抄的漏过 `latin_font`）。"""


ERASES = {"src": "src", "srcbox": "src", "text": "tr", "textbox": "tr", "rows": "both", "box": "both", "none": "none"}
"""底板样式 → 阶段 5 照它抹时抹到哪（只有原文 / 只有译文底下 / 原文连译文伸出的部分）。实际画了的样式里有和整份的不同类的，
`FlowOCR Typeset` 才另写 `plates_used`：同一类的不写，平常的产物不变。"""


def inner_plate(src: str, tr: str, shape: str) -> str:
    """(`plate_src`, `plate_tr`, `plate_shape`) → 画出来的底板的画法（`layout.INNER_MODES`）。`tidy` 用逐行的几何，另由 `Look.tidy` 修整齐。"""
    block = shape == "block"
    if tr == "on":
        return ("box" if block else "rows") if src == "cover" else ("textbox" if block else "text")
    return ("srcbox" if block else "src") if src == "cover" else "none"


def alpha_of(opacity) -> int:
    """不透明度（%，0–100）→ ASS 的 α（0 不透明、255 全透明）：⌊255 × (100 − 不透明度) / 100 + 0.5⌋，94 → 0x0F，30 → 0xB3。"""
    try:
        op = float(opacity)
    except (TypeError, ValueError):
        raise ValueError(f"plate_opacity 是 0–100 的百分数：{opacity!r}") from None
    if not 0 <= op <= 100:
        raise ValueError(f"plate_opacity 是 0–100 的百分数：{opacity!r}")
    return int(255 * (100 - op) / 100 + 0.5 + 1e-9)


def fill_of(rgb) -> str:
    """`plate_fill` 的 RRGGBB（可带 `#`）→ ASS 的 BBGGRR。"""
    v = str(rgb).strip().removeprefix("#")
    if not re.fullmatch(r"[0-9A-Fa-f]{6}", v):
        raise ValueError(f"plate_fill 是 RRGGBB 六位十六进制（可带 #）：{rgb!r}")
    v = v.upper()
    return v[4:6] + v[2:4] + v[0:2]


def rgb_of(bgr: str) -> str:
    """ASS 的 BBGGRR → RRGGBB（`fill_of` 的反向）。"""
    return bgr[4:6] + bgr[2:4] + bgr[0:2]


def look_of(preset: str, options: dict | None) -> tuple[Look, str]:
    o = dict(options or {})
    if preset not in LOOKS:
        raise ValueError(f"阶段 4 的预设只有 {list(LOOKS)}：{preset!r}")
    lk = LOOKS[preset]
    src, tr, shape = LEGACY_PLATE[lk.plate]
    if "plate" in o:                     # 旧写法：先展开，展开出的三项都算用户给的，新选项再逐项覆盖
        if str(o["plate"]) not in LEGACY_PLATE:
            raise ValueError(f"plate 只能取 {list(LEGACY_PLATE)}：{o['plate']!r}")
        src, tr, shape = LEGACY_PLATE[str(o["plate"])]
    src = str(o.get("plate_src", src))
    if src not in PLATE_SRC:
        raise ValueError(f"plate_src 只能取 {list(PLATE_SRC)}：{src!r}")
    tr = str(o.get("plate_tr", "off" if src == "erase" and "plate" not in o else tr))
    if tr not in ("on", "off"):
        raise ValueError(f"plate_tr 只能是 on / off：{tr!r}")
    shape = str(o.get("plate_shape", shape))
    if shape not in PLATE_SHAPES:
        raise ValueError(f"plate_shape 只能取 {list(PLATE_SHAPES)}：{shape!r}")
    if "plate_alpha" in o and "plate_opacity" in o:
        raise ValueError("plate_alpha 和 plate_opacity 是同一件事的两种写法，只给一个")
    if "plate_opacity" in o:
        alpha = alpha_of(o["plate_opacity"])
    elif "plate_alpha" in o:
        a = o["plate_alpha"]
        alpha = int(a, 0) if isinstance(a, str) else int(a)
        if not 0 <= alpha <= 255:
            raise ValueError(f"plate_alpha 是 ASS 的 α，0–255（0x00–0xFF）：{a!r}")
    else:
        alpha = alpha_of(ERASE_OPACITY) if src == "erase" else lk.alpha
    lk = replace(lk, plate=inner_plate(src, tr, shape), erase=src == "erase", tidy=shape == "tidy", block=shape == "block",
                 fill=fill_of(o.get("plate_fill", rgb_of(lk.fill))), typewriter=str(o.get("typewriter", lk.typewriter)),
                 fade=str(o.get("fade", lk.fade)), alpha=alpha,
                 plate_color=str(o.get("plate_color", lk.plate_color)), flow=str(o.get("flow", lk.flow)),
                 latin_font=str(o.get("latin_font", lk.latin_font)).strip())
    if any(c in lk.latin_font for c in ",{}\\"):
        raise ValueError(f"latin_font 是字体名，不能有逗号、花括号、反斜杠：{lk.latin_font!r}")
    if lk.flow not in vertical.FLOWS:
        raise ValueError(f"flow 只能取 {list(vertical.FLOWS)}：{lk.flow!r}")
    if lk.plate_color not in ("off", "on"):
        raise ValueError(f"plate_color 只能是 off / on：{lk.plate_color!r}")
    if lk.erase and lk.plate_color == "on":
        raise ValueError("plate_src=erase 不能和 plate_color=on 一起用（底板取色暂不和抹原文同用）")
    if lk.typewriter not in TYPEWRITER_MODES:
        raise ValueError(f"typewriter 只能取 {list(TYPEWRITER_MODES)}：{lk.typewriter!r}")
    if lk.fade not in ("off", "on"):
        raise ValueError(f"fade 只能是 off / on：{lk.fade!r}")
    unknown = str(o.get("unknown", "error"))
    if unknown not in ("error", "ignore"):
        raise ValueError(f"unknown 只能是 error / ignore：{unknown!r}")
    return lk, unknown


def load_fx(specs) -> tuple:
    mods = []
    for spec in specs or ():
        m = extensions.load(spec, "fx")
        if not isinstance(getattr(m, "NAME", None), str) or not (hasattr(m, "elements") or hasattr(m, "tags")):
            raise TypeError(f"扩展效果 `{spec}` 要有 NAME（它在 fo 里的参数名）和 elements / tags 至少一个挂点")
        mods.append(m)
    return tuple(mods)


def typeset_file(src: Path, out: Path | None = None, preset: str = "default", options: dict | None = None,
                 fx=(), quiet: bool = False, widths: dict | None = None, video: str | None = None,
                 window: tuple[float, float] | None = None) -> tuple[Path, Typesetter]:
    """读一份字幕稿（或阶段 4 自己的输出），写最终 ASS。默认输出：`x.script.ass` → `x.ass`，其余 `x.ass` → `x.fx.ass`。
    `widths`：已经量好的字宽（叠加预设连跑时阶段 3 交过来的）；`video`：底板取色读的视频（不给按字幕稿里记的）；
    `window`：底板只给和这段时间（秒）有交集的行取色（预览只出一段时）。"""
    src = Path(src)
    look, unknown = look_of(preset, options)
    doc = assfile.loads(src.read_text(encoding="utf-8"))
    ts = Typesetter(look, load_fx(fx), unknown, widths, video, window)
    ts.run(doc)
    out = Path(out) if out else default_out(src)
    out.write_text(doc.dumps(), encoding="utf-8")
    if not quiet:
        report(out, ts)
    return out, ts


def default_out(src: Path) -> Path:
    name = src.name
    if name.endswith(".script.ass"):
        return src.with_name(name[:-len(".script.ass")] + ".ass")
    return src.with_name(src.stem + ".fx.ass")


def restore_file(src: Path, out: Path | None = None, force: bool = False) -> tuple[Path, int]:
    """阶段 4 的输出 → 字幕稿（逐字节相同）。默认输出 `x.ass` / `x.fx.ass` → `x.script.ass`。
    输出的文件已经在时不覆盖（除非 `force`）：那份字幕稿可能是人改过的，拿一份旧的最终 ASS 还原会把改动冲掉。"""
    src = Path(src)
    if out is None:
        if src.name.endswith(".script.ass"):
            raise ValueError(f"{src.name} 已经是字幕稿；要还原的是阶段 4 的输出（x.ass），或用 -o 指定输出")
        stem = src.name[:-len(".fx.ass")] if src.name.endswith(".fx.ass") else src.stem
        out = src.with_name(stem + ".script.ass")
    out = Path(out)
    if out.exists() and not force:
        raise FileExistsError(f"{out} 已经在（可能是改过的字幕稿），不覆盖；确认要覆盖加 --force，或用 -o 另写一份")
    doc = assfile.loads(src.read_text(encoding="utf-8"))
    n = restore(doc)
    out.write_text(doc.dumps(), encoding="utf-8")
    return out, n


def report(out: Path, ts: Typesetter) -> None:
    c = ts.counts
    kinds = "、".join(f"{k} {c[k]}" for k in ("line", "name", "choice", "offmain", "block", "plain") if c.get(k))
    print(f"-> {out}（源行 {c.get('源行', 0)} 条 → 生成 {c.get('生成行', 0)} 条：{kinds}；"
          f"打字机 {c.get('typewriter', 0)} 条（底板跟着字长 {c.get('plate_grow', 0)} 条）、淡入淡出 {c.get('fade', 0)} 条"
          + (f"、Ruby {c['ruby']} 处" if c.get("ruby") else "")
          + (f"、竖排列 {c['col']} 条（竖排 {c.get('col_v', 0)}、横排 {c.get('col_h', 0)}）" if c.get("col") else "")
          + (f"；底板取色 {c['底板取色']} 块、{c.get('底板小格', 0)} 格（{'硬解' if c.get('底板取色·硬解') else '软解'}）"
             if c.get("底板取色") else "") + "）")
    if ts.fills:
        print("  占位：" + "；".join(f"{tag} -> {v or '（空，删掉）'} {n} 处" for (tag, v), n in ts.fills.items()))
    if ts.notes:
        print(f"  提示 {len(ts.notes)} 条：")
        for no, msg in ts.notes[:12]:
            print(f"    {'第 %d 行：' % no if no else ''}{msg}")
        if len(ts.notes) > 12:
            print(f"    …另 {len(ts.notes) - 12} 条")
