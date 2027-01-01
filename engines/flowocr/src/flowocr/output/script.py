"""阶段 3：从阶段 2 产物投影出**字幕稿**（一份能在 Aegisub / mpv 里直接预览、编辑的 ASS），特效另由阶段 4（`flowocr.typeset`）生成。

方案：script-fx 计划（owner 2026-09-27）。这里**只投影**，不重新判断（artifacts.md 第 1 条）：

* 对齐方式是阶段 2 判好的 `regions[].align`（matched 的正文 / extra 用匹配器量的文本框画像 `overlay.textbox` 的 `align`）；matched 各层盖哪些块是 `scriptmatch.overlay_items` 判好的，
  画哪些按产物里匹配器声明的组和用户的 `show` / `hide` 算（显示协议，`matchedio.visible`）；
* tracks 取哪些事件、哪些是常驻 UI，按**轨**取（`tracksio.cue_lines`，UI 的权威清单 `ui_lines` 是逐轨的）；
* 效果（打字机 / 淡入淡出）的判定在这里做一次，写进字幕稿（淡入淡出是 `\\fad`，打字机是 Effect 里 `fo` 的 `tw`），阶段 4 不回读阶段 2。

条目（`Item`）= 一组同起同止的行。来源两个：

* `tracks_items`：**一条 cue 一条**（一句一条，cue-shape 计划的 a）：cue 里的行按 `tracksio.cue_rows` 拼好，行间 `\\N`；
  名牌、常驻 UI、在动的、挂在几条 cue 里的事件照旧一事件一条——挂在几条 cue 里的按句画会画好几遍（底板叠成不透明、打字机从头放好几次）。
  每个事件只画一次。一条里各行出现得不一样早时，阶段 3 写逐行时刻 `rowt`，阶段 4 按行显字（`row_times`）；
* `project_items`：一个匹配条目一条，译文照剧本换行分行（`wrap_lines`），正文按原文整块摆行（`layout.place_rows`）。

一条条目写成字幕稿里的一行（源行；画原文的条目里有竖排的列时，相邻的列一块单独写成一行 `col` 行，`export_script`）：Style 按角色、Actor 是区域号、Effect 是阶段 4 要的其余参数 `fo:…`
（原文框、打字机时长、轨迹、`was`…，格式见 artifacts.md 的字幕稿一节）；正文是一个 tag 块（`\\an` `\\pos` `\\fs` `\\fad`）+ 纯文字，
剧本带样式（`style=on`，默认）时字中间另有剧本的粗体 / 斜体 / 下划线 / 删除线 / 字色标签（`flowocr.richtext`），
带 Ruby（`ruby=on`，默认）时另有 Ruby 的注释块 `{ruby:读音}正文{/ruby}`（渲染器不画；阶段 4 把它画成正文上方的小字，`flowocr.typeset.ruby`）。
"""
from __future__ import annotations

import bisect
import contextvars
import hashlib
import json
import statistics
import subprocess
from collections import Counter
from dataclasses import dataclass, field, replace
from difflib import SequenceMatcher
from pathlib import Path

from flowocr import placeholders
from flowocr import provenance
from flowocr import richtext
from flowocr import textfold
from flowocr.analyze import textbox as tbox     # 只用它的字对行（`align` / `ROW_IN_LINE`），和匹配器认整块的行同一把尺；analyze 不 import 阶段 3
from flowocr.analyze import tilt                # 整块倾斜角与摆正的行框，和匹配器同一把尺
from flowocr.analyze.offmain import GROUPS as OFFMAIN_GROUPS
from flowocr.artifacts import matchedio, textdir, tracksio
from flowocr.output import export, layout
from flowocr.typeset import assfile

FORMAT_VERSION = "1"
"""字幕稿格式的版本，写在 `[Script Info]` 的 `FlowOCR Script` 键里。"""

STYLES = ("Body", "Extra", "Name", "Title", "PlainName", "StrayName", "Choice", "Offmain", "Panel", "UI", "Special")
"""字幕稿的样式 = 角色（Style 表示"这是什么"，不表示"在哪"）。`Offmain` 是 matched 的"主轨外"那一层；
条目在不在主轨另由 `fo` 参数 `off` 记（dev 按它改字色）。`Title` 是名牌下面字小一号的称号（原神的「傭兵」），名字和称号分开，
在 Aegisub 里按样式改得了各自的字号、颜色（owner 2026-11-05）；`StrayName` 是长得像名牌、但不是挂在台词上又认出了译名的字
（匹配器的 `stray_name` 组打开时、退回画 OCR 原文的名牌、tracks 的低置信名牌 `mark_names`）。
匹配器判过名牌字色时（`overlay.name_ink`，`analyze.nameink`），`Name` / `Title` 的主色是这款游戏的名牌色（`style_lines`），
原文字色和名牌色对不上的那种名牌（原神「グライアイの眼」的蓝底白字面板）另用 `PlainName`（白字，名字和称号都用它）。
四种名牌样式阶段 4 都按名牌排（`NAME_STYLES`）。`Special` 是匹配器 `special` 组（`matchedio.SPECIAL`：横幅、战斗喊话、白字提示这类特殊上屏形式的台词与提示，owner 2026-11-07）的条目，
不论哪一层都用它，在 Aegisub 里能整批改或删；阶段 4 按正文行排，SRT 不出。"""
NAME_STYLES = ("Name", "Title", "PlainName", "StrayName")

PREVIEW_BOX = "&H20101010"
STYLE_FILL = "&H00FFFFFF"
"""字幕稿各样式默认的主色（白）。阶段 4 认它：样式的主色还是它，底板取色才自动改字色；不是它的（人改过的、写了名牌色的 `Name` / `Title`）照样式的颜色画。"""
"""预览底框的颜色（`BorderStyle=3` 用 OutlineColour 画框）：近黑、α 0x20。只供预览，阶段 4 的生成行不用它。"""

STYLE_MODES = ("on", "off")
"""`style` 选项：剧本里的行内样式（粗体 / 斜体 / 下划线 / 删除线 / 字色，`flowocr.richtext`）带不带进字幕稿和叠加 ASS。默认带；SRT 一律不带（owner 2026-10-23）。"""
RUBY_MODES = ("on", "off")
"""`ruby` 选项：剧本里的 Ruby（读音、语义注释）写不写进字幕稿（注释块 `{ruby:读音}正文{/ruby}`，`richtext.to_ass`）。默认写；
和 `style` 各管各的；SRT 一律不带（owner 2026-10-23）。"""
TYPEWRITER_MODES = ("off", "on", "dim")
"""打字机效果：`on` 检出了就逐字显出；`dim` 全字出现之前整句半透明（审计时刻用，阶段 4 的选项）；`off` 不做。"""

TW_MIN_FRAMES = 2
"""首字出现到全字出现不到这么多帧的不算打字机（回抠用原生帧、采样级用采样间隔）：
即时出现的字回抠也会给一个晚一两帧的全字时刻；采样级的全字判据会被"后面某帧多读两个字"骗出一个采样间隔。"""

FADE_IN_MAX_US = 300_000
"""复刻的淡入最长这么多（owner 2026-09-25：拿不准的时候，字能及时看清更重要）。回抠量到的"首字 → 全字"
不一定是淡入：整段判不清时它常常是打字过程（gi-s2 回抠产物上 0.4–1.2 s），画成那么长的淡入，字会一直发虚。
主轨上量到的真淡出多数 ≤ 2 帧、最长约 15 帧（text-effects 报告），这个上限盖得住。
⚠ owner 2026-09-25：有点绝对，待观察（followups 清单）。"""

ROW_END_TOL_US = 100_000
"""句条目里的行要**一起消失**：终点和这一句多数行的终点差得超过这么多的事件不进句条目、单独一条——ASS 的一条 Dialogue 只有一个终点，
混进一条晚消失的（水族馆那个图标 `福` 比台词多挂 0.25 s）会把整句一起拖长。同一句的几行在对话框关掉的同一帧消失，回抠后差不过几帧。
用绝对时长、不挂采样间隔：要比的是回抠后的终点（原生帧精度），挂在 0.5 s 的采样间隔上就放过了 `福` 这种；没回抠的产物上同一句各行
本来就落在同一个采样点，这个门碰不到。"""

INSTANT_MAX_SPREAD = 1.0
"""回抠的整段判定 `instant` 有两种来源（`refine_boundaries`）：每字生长的中位时长不到一帧（字确实没有生长），
或每字耗时的离散度 `iqr_over_median` 超过 1.0（判不清）。只有前一种才整段关掉逐字显出；
离散度超过这个数的按逐条的帧数门走——拿不准时跟着原文打字的节奏，不压成一段长淡入。"""


@dataclass
class Item:
    """一组同起同止的行。`events` 是效果（打字机 / 淡入淡出）取时刻用的正文事件，只有 `line` 才带；
    `boxes` 是在动的事件的轨迹；`translated`：叠的是剧本译文（matched），不是这个框里原有的那段字（tracks）——
    译文的行数可以和原文不同，锚轴取整组的（`layout.anchor_axis`）；正文译文（`body_text`）按原文整块摆行、字号跟原文的一字宽走
    （`layout.place_rows` / `layout.body_size`），选项、名牌的字号有保底（`layout.OVERLAY_MIN_SCALE`）；
    原文压回自己的框，锚轴取这一行自己的框，字号只按框定。"""
    start_us: int
    end_us: int
    rows: list[list[float]]
    lines: list[str]
    kind: str                                  # line / name / title / plain_name / stray_name / choice / offmain / block
    events: list[dict] = field(default_factory=list)
    region: int = -1
    main: bool = True
    ui: bool = False
    align: str = "center"
    translated: bool = False
    boxes: list | None = None
    band: list[float] | None = None            # 横滚（`scroll_band`）：原文滑过的那条带——阶段 4 的底板不动、盖住它，字横向裁到它里面
    cue: str = ""
    row_h: int = 0                             # block：原文行高（字号从它换算）
    layer: str = ""                            # matched 的层（body / extra / …）；tracks 的条目是空
    group: str = ""                            # matched 的组（显示协议）；tracks 的条目是空。只有 `matchedio.SPECIAL` 改样式（`style_of`）
    key: str | None = None                     # matched：剧本行的键（跨阶段 2 重跑仍然稳定）
    row_events: list[list[dict]] = field(default_factory=list)   # tracks 的句条目：每行的事件（`rows` 同序），取逐行时刻用
    row_leads: list[list[dict]] = field(default_factory=list)    # 每行的半截行（cue 的 `partial`）：只贡献首字时刻，不进 `events`
    half_leads: list[list[dict]] = field(default_factory=list)   # tracks：每行挨着它出现的半截行，只给打字机的半截读数证据（`half_read`）；
                                                                 # 句条目就是 `row_leads`，一事件一条的从 cue 的 `partial` 挑，不动起止
    source: str | None = None                  # matched 的译文条目：没折过行的剧本原句（SRT 出它，`srt_text`）
    spans: bool = False                        # tracks：跨句常驻（事件挂在这条轨的几条 cue 里）——字幕稿照画，SRT 不出（`srt_blocks`）
    echo: str | None = None                    # matched 的 body / extra：回显判定的形态（`matchedio.ECHOES`）——叠加照画，SRT 默认不出两种（`srt_blocks`）
    echo_of: list | None = None                # 同上：主那次认领 [记录, slot]
    claim: list | None = None                  # 同上：这个条目是哪次认领 [记录, slot]（slot −1 = ref）
    split: bool = False                        # matched 的 body：事件被匹配器按时间切成了几段，这是其中一段——不做打字机 / 淡入淡出
    styled: str | None = None                  # matched 的译文条目：带样式 / Ruby 的剧本原句（`richtext` 的规范写法，`style` / `ruby` 关掉的那种已剥掉，占位已标），
                                               # 剩下没有标签是 None。
                                               # `lines` / `source` 照旧是纯文字（量字宽、断行都按它），写正文时才把样式投回去（`styled_lines`）
    block: list[list[float]] | None = None     # matched 的 body / extra：原文整块（匹配器的 `block`，按原文行号排、含补出的行）；None 就是 `rows`
    synth: list[int] = field(default_factory=list)   # 同上：原文整块里匹配器合成的行（`block_src` 是 `synth` 的），共用锚轴不算它们
    textbox: dict | None = None                # 同上：这个区域的文本框画像（匹配器的 `overlay.textbox[区域号]`：valign / pitch / em / chars / box_w）
    block_leads: list[list[dict]] = field(default_factory=list)  # 同上：原文整块每行的早出现证据（`block_leads`）——只给底板的 `grow`，不进 `events`、不碰打字机
    offgroup: str = ""                         # tracks 的 `keep=all`：条目里事件的非主轨分组（`组` 或 `组+组`，写进 Name 的前缀，`offmain_names`）
    grp: str = ""                              # 同上：这些事件的分组标签（`group_why` 去重、`+` 连），写进 `fo` 的 `grp`
    roll: float = 0.0                          # 整块倾斜的度数（逆时针为正；matched 条目的 `roll`，tracks 条目按事件的 `rbox`，`analyze.tilt`）：源行写 `\org` + `\frz`，`rows` 是摆正时的行框
    org: tuple[float, float] | None = None     # 转的中心：None 就是行框并集的中心（`tilt.upright_groups` 摆正时用的就是它）；整块拆成逐行的条目时各行带着整块的
    le: float | None = None                    # matched 的正文 / 面板、输出英文时：一个拉丁字平均占几个原文一字宽（画像的 `latin_em`，没有就 `LATIN_EM_DEFAULT`）。
                                               # 按输出语种给、不看内容：字号按拉丁字换算、面板在空格处折都只看它（`fo` 的 `le`）


NO_START = "，。、！？；：,.!?;:)）」』】〕〉》…・·ー"
"""不放行首的（避头）：句读、右括号右引号、省略号、长音。"""
NO_END = "（(「『【〔〈《"
"""不放行尾的（避尾）：左括号左引号。"""
HOLD = 0xF0000
"""`wrap_lines` 里把占位的标记、Ruby 的正文暂换成的字（补充私用区，正文里不会有）。"""


cw = textfold.cw
"""一个字的宽度权重（全角 1、其余 0.5），和匹配器量原文行宽同一份（`textfold.cw`）。"""


def wrap_lines(text: str, chars: float | None = None, styled: str | None = None, latin: dict[str, float] | None = None) -> list[str]:
    """叠加的译文怎么分行（line-breaks 计划，owner 2026-11-09：照目标语言版游戏实际显示的样子）：

    1. 照剧本里写死的换行（`\\N`）切，去掉空行（剧本末尾多一个 `\\N` 的就是一行）；
    2. 匹配器给了这块文本框"一行能放几个全角字"（`chars`，文本框画像，有自动折行的证据才有）时，一行按 `cw` 权重量宽、超过就折：
       尽量往后断，避头（`NO_START` 挂在上一行末尾）、避尾（`NO_END` 挪到下一行），拉丁文为主的行（输出英文时是每一行）只在空格处断；
       断点按游戏的字数定，和叠加画多大字号无关。没有 `chars` 就不折。
    不按原文行框数凑行数：行数和原文对不上时由 `layout.place_rows` 摆。
    占位的标记（`` [`编号:值] ``，`flowocr.placeholders`）当一个字、不拆开，宽按值算（阶段 4 换成值以后的长度）。
    Ruby 的正文（`styled` 是 `text` 带标签的那份，`<ruby=…>` 包着的字，`flowocr.richtext`）同样当一个字（读音对着整段正文的中心画，拆开就对不上了），
    它里面的剧本换行去掉。
    `latin`：英文译文时每个拉丁字占几个全角字（`latin_em` × 字形的相对宽，`_project_one` 给），没有的字照 `cw`——英文按游戏英文版的字宽折（en-target 计划）。"""
    held: list[str] = []
    cwl = (lambda c: latin.get(c) or cw(c)) if latin else cw    # noqa: E731

    def hold(x: str) -> str:
        held.append(x)
        return chr(HOLD + len(held) - 1)

    def marks(x: str) -> str:
        return placeholders.MARK_RE.sub(lambda m: hold(m.group(0)), x)
    parts, at = [], 0
    for a, b in richtext.ruby_spans(styled) if styled and richtext.plain(styled) == text else ():
        parts += [marks(text[at:a]), hold(richtext.BREAKS.sub("", text[a:b]).replace("\n", ""))]
        at = b
    text = "".join(parts) + marks(text[at:])

    def back(x: str) -> str:
        return "".join(held[ord(c) - HOLD] if HOLD <= ord(c) < HOLD + len(held) else c for c in x) if held else x

    def weight(c: str) -> float:
        if HOLD <= ord(c) < HOLD + len(held):
            return sum(cwl(v) for v in placeholders.MARK_RE.sub(lambda m: m.group(2), held[ord(c) - HOLD]))
        return cwl(c)
    out = []
    for s in [x for x in text.replace("\\N", "\n").split("\n") if x.strip()] or [text]:
        out += [back(x) for x in (_fold(s, chars, weight, bool(latin)) if chars else [s])]
    return out


def _fold(s: str, chars: float, weight, words: bool = False) -> list[str]:
    """一行宽过 `chars`（全角字数，`weight` 给每个字的宽）就折，见 `wrap_lines`。`words`：输出英文，整行只在空格处断。"""
    pos = [0.0]                                       # pos[i]：第 i 个字之前的累计宽
    for c in s:
        pos.append(pos[-1] + weight(c))
    latin = words or sum(c.isascii() and c.isalpha() for c in s) > len(s) / 2
    out, start = [], 0
    while pos[-1] - pos[start] > chars:
        cand = [i for i in range(start + 1, len(s)) if not latin or s[i - 1] == " " or s[i] == " "]
        fit = [i for i in cand if pos[i] - pos[start] <= chars]
        if not cand:
            break
        best = max(fit) if fit else min(cand)
        while best < len(s) and s[best] in NO_START:         # 避头：标点挂在上一行末尾
            best += 1
        while best - 1 > start and s[best - 1] in NO_END:    # 避尾：左括号挪到下一行
            best -= 1
        if best >= len(s) or best <= start:
            break
        out.append(s[start:best].rstrip(" "))
        start = best
        while start < len(s) and s[start] == " ":            # 拉丁文断在空格处：空格不进下一行行首
            start += 1
    return out + [s[start:]] if start < len(s) else out


def region_align(doc: dict) -> dict[int, str]:
    return {r["index"]: r.get("align", "center") for r in doc.get("regions", [])}


def need_align(doc: dict, where: str) -> None:
    """叠加要阶段 2 判好的对齐方式；旧产物没有就当场报错，不静默退回居中。"""
    miss = [r["index"] for r in doc["regions"] if "align" not in r]
    if miss:
        raise ValueError(f"{where} 的区域没有对齐判定（regions[].align，缺 {len(miss)} 个）——"
                         "这份产物早于对齐判据，重跑 build_tracks（只是阶段 2，不重跑 OCR）")


def need_textbox(document: dict) -> None:
    """matched 叠加要匹配器写好的文本框画像（`overlay.textbox`）和正文条目的原文整块（`block` / `block_src`）；
    旧产物没有就当场报错，不静默退回按 OCR 行框摆（line-breaks 计划：那样缺首行的条目整体低一行画）。SRT 不查（`build_items` 的 `align=False`）。"""
    ov = document["overlay"]
    body = [it for it in ov["items"] if it["layer"] in ("body", "extra")]
    bad = [it for it in body if not it.get("block") or len(it.get("block_src") or ()) != len(it["block"])]
    if not isinstance(ov.get("textbox"), dict) or bad:
        raise ValueError(("匹配产物没有文本框画像（overlay.textbox）" if not isinstance(ov.get("textbox"), dict) else
                          f"匹配产物有 {len(bad)} 个正文条目缺原文整块（block / block_src）") +
                         "——这份产物早于按原文整块摆行，重跑匹配（只是匹配，不重跑阶段 2）")
    bad_va = sorted({str(p.get("valign")) for p in ov["textbox"].values() if p.get("valign") not in (None, *layout.VALIGNS)})
    if bad_va:
        raise ValueError(f"overlay.textbox 的 valign 只能是 {' / '.join(layout.VALIGNS)}：{', '.join(bad_va)}")


def path_rect(boxes: list, W: int, H: int) -> list[float]:
    """在动的事件排字用的框：轨迹里最后一个整个落在画面里的点的框；没有的取露出面积最大的（一样大取靠后的）。

    阶段 3 / 4 按这个框排字、再按轨迹点相对它的左上角平移（`layout.pos_tag`），所以它得是轨迹上的一个框。事件的 `box` 不一定是：
    横滚拼出来的是看得见部分的并集（弹幕就是整个屏宽），出入屏截断的首末点是伸出画面的虚框（D1）；拿它排字，弹幕的复刻偏了约 20 字高。
    整个在画面里的框才是整段字，按它定字号、对齐；比屏宽的横滚没有这样的框，取露出最多的那个虚框。"""
    def seen(b):
        return max(0.0, min(b[2], W) - max(b[0], 0)) * max(0.0, min(b[3], H) - max(b[1], 0))
    inside = [b for _, b in boxes if b[0] >= 0 and b[1] >= 0 and b[2] <= W and b[3] <= H]
    return list(inside[-1] if inside else max(reversed([b for _, b in boxes]), key=seen))


BODY_MOVE_MIN = 0.5
"""正文 / extra 条目随字挪（`body_motion`）：字离开事件框到这么多个行高（横向、竖向取大的）才挪，
不到就照旧画在事件框上：不到半行的晃动底板本来就盖得住。"""
BODY_MOVE_AGREE = 0.5
"""同上：条目的几个事件各自的位移（相对自己的事件框）在每个时刻上都要差不过这么多个行高（至少 `BODY_MOVE_AGREE_PX`），
才当成一整块一起动；差得多的（滚动评论里有的行在滚、有的停着，几行读数分进了不同的链）照旧画在事件框上，不硬套一个位移。
同一个容差也是"停在同一处"的尺（`BODY_DWELL`）。"""
BODY_MOVE_AGREE_PX = 3.0
BODY_DWELL = 0.8
"""同上：条目时段里字有这么大比例的时间停在同一处（离停留处不过 `BODY_MOVE_AGREE` 个行高）就静止画在那一处、照常做打字机和淡入淡出；
停不到的才逐段 `\\move` 跟着轨迹走（在动的条目不做效果，`effect_times`）。绝区零视觉小说对白停了十几秒、对话框收起时最后一个读数挪了 13 px，
事件框正是那个点：整段跟着走会丢掉打字机，静止画在停留处就够了。"""
BODY_DWELL_SAMPLES = 101
BODY_PATH_MIN = 2.0
"""同上：离停留处最远不到这么多个行高的也静止画在停留处，不跟着走。跟着走有代价：丢效果，轨迹只有采样点（2 Hz），
点之间按线性插值，比一闪而过的入场滑动慢半拍（绝区零聊天选项 0.1 s 内滑进 29 px、行高 19 px，跟着走的叠加前 0.4 s 落在字右边）；
一两行以内的偏移，静止画在停留处的底板大体还盖得住。"""


def ev_shift(e: dict, t: float) -> tuple[float, float]:
    """在动的事件 `e` 在时刻 `t` 相对它的事件框（`box`）左上角的位移：轨迹线性插值，轨迹之外停在端点。"""
    bs = e["boxes"]
    if t <= bs[0][0]:
        b = bs[0][1]
    elif t >= bs[-1][0]:
        b = bs[-1][1]
    else:
        k = next(i for i in range(1, len(bs)) if bs[i][0] >= t)
        (t0, b0), (t1, b1) = bs[k - 1], bs[k]
        f = (t - t0) / (t1 - t0) if t1 > t0 else 0.0
        b = [b0[j] + (b1[j] - b0[j]) * f for j in (0, 1)]
    return b[0] - e["box"][0], b[1] - e["box"][1]


def shifted(b: list[float], d: tuple[float, float]) -> list[float]:
    return [b[0] + d[0], b[1] + d[1], b[2] + d[0], b[3] + d[1]]


def body_motion(evs: list[dict], block: list[list[float]], s: int, e: int) -> tuple[tuple[float, float] | None, list | None]:
    """matched 的正文 / extra 条目随在动的字挪：(静止画时整块的平移, 跟着走的轨迹 `Item.boxes`)，最多一个不是 None；都是 None 就照旧画在事件框上。

    条目的行框是事件框（`box`），在动的事件的事件框是轨迹上的一个点（多半是最后一个）：只按它画，头顶气泡、漫画对白随镜头移动时，
    叠加整段钉在字最后停的地方（绝区零气泡随镜头平移 100–300 px，叠加偏在字最后的位置那一侧）。位移取带头事件（轨迹点最多的那个）
    相对它的事件框的位移，在条目时段里均匀取 `BODY_DWELL_SAMPLES` 个时刻：
    * 停留处是读到过的位置里（轨迹点、条目首尾那一刻）盖住最多时刻的那个（一样多取离事件框近的）；
      有 `BODY_DWELL` 的时刻停在停留处附近，或离它最远不到 `BODY_PATH_MIN` 个行高：整块静止平移到停留处（不到 `BODY_MOVE_MIN` 个行高的不挪）；
    * 否则跟着走：轨迹点 = 原文整块第一行的框 + 那一刻的位移，阶段 4 拿轨迹点减整块第一行的左上角当平移量。
    要挪得满足：条目的事件**都**在动（有 ≥ 2 个轨迹点）、事件框都在自己的轨迹上（差不过 2 px；横滚拼出的并集、伸出画面的虚框不是），
    轨迹上的框和事件框一样大（宽、高都差不过 `BODY_MOVE_AGREE` 个行高：整块平移，不是读残、被裁），
    各事件的位移在每个时刻都一致（`BODY_MOVE_AGREE`）。只有一部分行在动的照旧画在事件框上。"""
    uniq = list({id(x): x for x in evs}.values())
    if not uniq or not block or e <= s or any(len(x.get("boxes") or []) < 2 for x in uniq):
        return None, None
    if not all(any(max(abs(b[j] - x["box"][j]) for j in range(4)) <= 2 for _, b in x["boxes"]) for x in uniq):
        return None, None
    h = statistics.median(x["box"][3] - x["box"][1] for x in uniq)
    tol = max(BODY_MOVE_AGREE_PX, BODY_MOVE_AGREE * h)

    def size(b: list[float]) -> tuple[float, float]:
        return b[2] - b[0], b[3] - b[1]
    if any(abs(size(b)[j] - size(x["box"])[j]) > tol for x in uniq for _, b in x["boxes"] for j in (0, 1)):
        return None, None                                      # 框的大小变了（滚出画面被裁掉半截、读残的）：不是整块平移，左上角的位移不代表字挪了多少
    lead = max(uniq, key=lambda x: len(x["boxes"]))
    grid = [s + (e - s) * k / (BODY_DWELL_SAMPLES - 1) for k in range(BODY_DWELL_SAMPLES)]
    ts = sorted(set(grid) | {t for x in uniq for t, _ in x["boxes"] if s <= t <= e})
    shifts = {id(x): [ev_shift(x, t) for t in ts] for x in uniq}
    if any(abs(a[j] - b[j]) > tol for x in uniq for a, b in zip(shifts[id(x)], shifts[id(lead)]) for j in (0, 1)):
        return None, None
    at = [ev_shift(lead, t) for t in grid]

    def near(c: tuple[float, float]) -> list[float]:
        return [max(abs(d[0] - c[0]), abs(d[1] - c[1])) for d in at]
    # 停留处只从读到过的位置里挑（轨迹点、条目首尾那一刻）：前后两段各停一会儿时中位数会落在两处中间，哪处都不是
    cands = [ev_shift(lead, t) for t in [s, e] + [t for t, _ in lead["boxes"] if s < t < e]]
    stay = max(cands, key=lambda c: (sum(x <= tol for x in near(c)), -max(abs(c[0]), abs(c[1]))))
    off = near(stay)
    if sum(x <= tol for x in off) >= BODY_DWELL * len(at) or max(off) < BODY_PATH_MIN * h:
        return (stay if max(abs(stay[0]), abs(stay[1])) >= BODY_MOVE_MIN * h else None), None
    return None, [[t, shifted(block[0], ev_shift(lead, t))] for t, _ in lead["boxes"]]


def scroll_band(e: dict) -> list[float] | None:
    """按横滚画（底板不动、字裁到条带里）时的条带：事件的 `box`。只有横滚拼接（`--link-marquee`）拼出来、打了 `marquee` 标的才是——
    它的 `box` 是看得见部分的并集、轨迹点是整句虚框；D2 切开的后段整句可能比条带还窄，所以不按宽度猜。建轨原有的滑动判定
    （`looks_like_sliding`）只打 `scrolling`，那种的轨迹点是读数框、`box` 是最后一次读数的框，拿它当条带会把别处的字裁掉，照普通在动的字画。"""
    if len(e.get("boxes") or []) < 2 or "marquee" not in (e.get("flags") or ()):
        return None
    return list(e["box"])


def tracks_items(doc: dict, keep: str, per_event: bool = False) -> list[Item]:
    """tracks → 条目：**一条 cue 一条**（一句一条），每个事件只画一次（cue-shape 计划的 a）。

    * `keep="main"`：主轨的 cue 过一遍 `cue_lines`（和导出的主轨 SRT 同一个行集）+ 名牌轨的事件；
    * `keep="all"`：全部区域轨，UI 事件也取（`drop_filtered=False`），按**那条区域轨自己的** `ui_lines`、
      全局的 `ui_footprint`、cue 上藏的杂行（`hide`）标成 UI；振り仮名（`ruby` 标）也取、按 UI 标。主轨和名牌轨都是区域轨的另一种投影，不再走。
    * 一条 cue 里的正文事件按 `tracksio.rows_of_events` 拼成行、合成一个条目；起止 = 这些事件和它们的半截行（cue 的 `partial`）的最早起点 / 最晚终点，
      夹在 cue 里。半截行只贡献所在行的首字时刻（`row_leads`），不进 `events`——挂进去会被 `typing_events` 当成更早的事件、把接上它的整行当碎片扔掉。
    * 照旧一事件一条的：名牌（`Name`）、UI、在动的（有轨迹）、在这条轨上挂在几条 cue 里的（按句画会画好几遍）。
    * `per_event=True`：全部一事件一条（`ocr_items` 用：matched 的认领按事件算，它按单个事件扣面板、补画 OCR 原文）。"""
    if keep == "main":
        main = tracksio.main_track(doc)
        if main is None:
            raise ValueError("这份产物没有主轨（provenance.main_track 为空），`default_main` 没有可叠的")
        trs, drop = [main, *(t for t in doc["tracks"] if t["kind"] == "nameplate")], True
    else:
        trs, drop = [t for t in doc["tracks"] if t["kind"] == "region"], False
    # 没有主轨时条目全算主轨上的（不按"有没有带 main 标的事件"判：有主轨时也可能一个都没有）
    has_main, aligns = tracksio.main_track(doc) is not None, region_align(doc)
    # "挂在几条 cue 里 = 跨句常驻"只在切分是一句一条时成立：`--cue-join off`（或没记这个参数的旧产物）下，同一句被 ▼ 闪烁切成几条，
    # 那一行 run 也挂在几条 cue 里——标成 spans 会把真台词从 SRT 里整行丢掉（验收 peer 实测 off 臂少 105 条）
    pargs = (doc.get("provenance") or {}).get("args") or {}
    joined = pargs.get("cue_join") == "on" and pargs.get("srt_mode", "segment") == "segment"   # 同 build_tracks：合并只在 segment 切分下做
    done: set[int] = set()
    out: list[Item] = []

    def single(e: dict, ui: bool, cue_id: str, spans: bool = False, leads: list[dict] = ()) -> Item:
        moving = len(e.get("boxes") or []) >= 2
        band = scroll_band(e)
        near = [ld for ld in leads if ld is not e and tracksio.same_row(ld["box"], e["box"], ld["text"], e["text"])
                and abs(e["t_start"] - ld["t_end"]) <= doc["frame_us"]]       # 同 `row_leads` 的挂法，只给半截读数证据、不动起止
        rows, roll = ([path_rect(e["boxes"], *doc["size"])], 0.0) if moving else tilt.tilt([list(e["box"])], [e])
        return Item(e["t_start"], e["t_end"], rows, [e["text"]],
                    "name" if "nameplate" in (e.get("flags") or []) else "line",
                    events=[e], region=e["region"], main=tracksio.in_main(e) if has_main else True,
                    ui=ui, align="left" if band else "center" if moving else aligns.get(e["region"], "center"),
                    boxes=e["boxes"] if moving else None, band=band,
                    cue=cue_id, spans=spans, half_leads=[near], roll=roll, org=pivot(rows) if roll else None)

    for tr in trs:
        ui_text = set(tr.get("ui_lines") or ())
        hung = Counter(i for c in tr["cues"] for i in c["events"])
        for cue in tr["cues"]:
            hide = set(cue.get("hide") or ())
            leads = [doc["events"][i] for i in cue.get("partial") or ()]
            group = []
            for e in tracksio.cue_lines(doc, tr, cue, drop_filtered=drop):
                if e["id"] in done:
                    continue
                flags = set(e.get("flags") or ())
                ui = not drop and (e["text"].strip() in ui_text or bool({"ui_footprint", "ruby"} & flags) or e["id"] in hide)
                if (per_event or ui or "nameplate" in flags or len(e.get("boxes") or []) >= 2 or hung[e["id"]] > 1
                        or tr["kind"] == "nameplate"):
                    out.append(single(e, ui, cue["id"], spans=joined and not per_event and hung[e["id"]] > 1, leads=leads))
                else:
                    group.append(e)
                done.add(e["id"])
            if not group:
                for ld in leads:                  # 没有句条目可挂：半截行照原样单独画（它真在屏上显示过）
                    if ld["id"] not in done:
                        out.append(single(ld, False, cue["id"]))
                        done.add(ld["id"])
                continue
            # 同一条区域 cue 可以既有主轨上的字幕、又有画面字（跨窗缝合缝进来的画面字、主轨挑选逐条挡掉的 UI）：按在不在主轨分开成条，
            # 各条的 `main` 才对（按第一行判会把同 cue 的主轨字幕一起标成非主轨，2026-12 diff 审查）
            parts = [p for p in ([e for e in group if tracksio.in_main(e)], [e for e in group if not tracksio.in_main(e)]) if p] \
                if has_main else [group]
            made = []
            for group in parts:
                ends = sorted(e["t_end"] for e in group)
                k = max(range(len(ends)), key=lambda i: (sum(1 for x in ends if ends[i] <= x <= ends[i] + ROW_END_TOL_US), ends[i]))
                lo = ends[k]
                for e in [e for e in group if not lo <= e["t_end"] <= lo + ROW_END_TOL_US]:      # 不和这一句一起消失的：单独一条
                    out.append(single(e, False, cue["id"], leads=leads))
                group = [e for e in group if lo <= e["t_end"] <= lo + ROW_END_TOL_US]
                rows = tracksio.rows_of_events(group)
                # 半截行只在它正好在这一行出现时消失（± 一个采样间隔）才算这一行的首字：隔了几秒才打出来的（wuwa 广告横幅），
                # 拿半截行的起点会把这一行的首字往前拉、把整句的打字机节奏拖长
                row_leads = [[ld for ld in leads if tracksio.same_row(ld["box"], r["box"], ld["text"], r["text"])
                              and abs(min(e["t_start"] for e in r["events"]) - ld["t_end"]) <= doc["frame_us"]] for r in rows]
                made.append((group, rows, row_leads))
            all_rows = [r for _, rows, _ in made for r in rows]
            # 没挂到任何一行上的半截行（回抠之后和后续之间隔开了：绝区零 244 s 打到一半黑场 0.8 s 再整句出来），
            # 它是真在屏上单独显示过的一段，照原样单独画，不藏
            used = {id(ld) for _, _, row_leads in made for rl in row_leads for ld in rl}
            for ld in leads:
                if id(ld) not in used and ld["id"] not in done:
                    # 只画到同一处的那行出现之前：同文本的重复读数（长的被藏、短的当代表）后半段和代表重叠，画两遍底板会叠深
                    later = [min(e["t_start"] for e in r["events"]) for r in all_rows
                             if tracksio.same_row(ld["box"], r["box"], ld["text"], r["text"]) and min(e["t_start"] for e in r["events"]) > ld["t_start"]]
                    it = single(ld, False, cue["id"])
                    if later:
                        it = replace(it, end_us=min(it.end_us, min(later)))
                    out.append(it)
                    done.add(ld["id"])
            for group, rows, row_leads in made:
                s0 = min(e["t_start"] for e in group + [ld for rl in row_leads for ld in rl])
                e0 = max(e["t_end"] for e in group)
                s0, e0 = max(s0, cue.get("t_start", s0)), min(e0, cue.get("t_end", e0))
                region = rows[0]["events"][0]["region"]
                boxes = [r["box"] for r in rows]
                roll = tilt.roll_of(group, boxes)
                if roll:
                    boxes = tilt.upright_groups([(r["box"], r["events"]) for r in rows], roll)
                out.append(Item(s0, max(s0, e0), boxes, [r["text"] for r in rows], "line", roll=roll, org=pivot(boxes) if roll else None,
                                events=group, region=region, main=tracksio.in_main(group[0]) if has_main else True,
                                align=aligns.get(region, "center"), cue=cue["id"],
                                row_events=[r["events"] for r in rows], row_leads=row_leads, half_leads=row_leads))
    out.sort(key=lambda it: (it.start_us, min(e["id"] for e in it.events)))
    return out


def offmain_names(items: list[Item]) -> list[Item]:
    """tracks 的 `keep=all` 条目按事件的非主轨分组（建轨的 `group` / `group_why`，`flowocr.analyze.offmain`）填 `offgroup` / `grp`：
    字幕稿的 Name 写 `<组>/r<区域号>`，Aegisub 里按 Name 排就按组排在一起（救回主轨漏的那句时先看 `speech/…`）。
    没有分了组的事件的条目（主轨上看得见的、名牌）照旧只写 `r<区域号>`；`default`（`keep=main`）不走这里。
    几行分属几组时 `near_main`、`speech` 排最前（按 Name 排时，疑似主轨、疑似台词的条目挨在一起），其余按 `GROUPS` 的顺序。"""
    return [offmain_named(it) for it in items]


def offmain_named(it: Item) -> Item:
    """一个条目按它自己的 `events` 重填 `offgroup` / `grp`（`offmain_names`；拆开的半条也走这里，`part`）。"""
    gs = {e.get("group") for e in it.events} - {None}
    why = dict.fromkeys(w for e in it.events for w in e.get("group_why") or ())
    return replace(it, offgroup="+".join(sorted(gs, key=group_rank)), grp="+".join(why))


GROUP_FIRST = ("near_main", "speech")
"""字幕稿里排在最前的两组（`group_rank`）：主轨漏了一句时先翻 `near_main`（主轨挑选挡出来的），再翻 `speech`（主带上主轨挑选没碰到的）。"""


def group_rank(g: str) -> tuple[int, int]:
    """复合组名里各组的先后：`GROUP_FIRST` 的在前，其余按 `offmain.GROUPS`。"""
    return (GROUP_FIRST.index(g) if g in GROUP_FIRST else len(GROUP_FIRST), OFFMAIN_GROUPS.index(g))


def actor_of(it: Item) -> str:
    """字幕稿的 Name：`r<区域号>`；分了组的条目是 `<组>/r<两位区域号>`（`offmain_names`；补零是为了 Aegisub 按 Name 排时 `r2` 排在 `r10` 前面），
    没有区域的条目是空。阶段 4 从末尾的 `r<区域号>` 取区域号。"""
    if it.region < 0:
        return ""
    return f"{it.offgroup}/r{it.region:02d}" if it.offgroup else f"r{it.region}"


def mark_names(items: list[Item]) -> list[Item]:
    """tracks 的名牌条目分档（没有匹配器时的高置信标签，owner 2026-11-05），就地改 `kind`、原样返回：
    * 同时正下方有一行主轨上的句子（`tracksio.name_over_body`，左右取整句 `tracksio.block_head`，间隔上限 `tracksio.NAME_GAP`）的是高置信的名牌，留 `name`（样式 `Name`）；
      同一块名牌前后几次出现（`tracksio.plate_runs`，读数相同（去掉标点后是空串的按原样）、同一处）有一次挂上就都算；
    * 没有的改 `stray_name`（样式 `StrayName`），和匹配器的 `stray_name` 组同一个意思：长得像名牌、没挂在台词上；
    * 高置信的名牌里叠在另一块下面（或上面）、字小一号的（`tracksio.stack_partners`，只在不在动、只有一个框的之间找）改 `title`；一对里一块挂上两块都算。
    和匹配器的分组（`scriptmatch.name_roles`）同一套几何，只是"台词"换成主轨上的句子。建轨按版式标的名牌里界面字不少，
    15 段切片的 tracks 量过（2026-11-05）：高置信那一档几乎全是角色名（绝区零 zzz-s2 40 块里 37 块），另一档多是界面字，
    也有台词不在主轨上（过场）、或名牌在队伍栏和对话记录里的真名字；称号不看这一档时分出 70 块、只有 7 块是真称号，看了之后剩 10 块：这 7 块和鸣潮 3 块 `Lv.` 字样。"""
    lines = sorted((it for it in items if it.kind == "line" and it.main and not it.ui), key=lambda it: it.start_us)
    starts = [it.start_us for it in lines]
    span = max((it.end_us - it.start_us for it in lines), default=0)

    def over_line(it: Item) -> bool:
        lo, hi = bisect.bisect_left(starts, it.start_us - span), bisect.bisect_left(starts, it.end_us)
        return any(lines[k].end_us > it.start_us and tracksio.name_over_body(it.rows[0], tracksio.block_head(lines[k].rows))
                   for k in range(lo, hi))
    names = [i for i, it in enumerate(items) if it.kind == "name" and not it.ui]
    runs = tracksio.plate_runs([(items[i].start_us, items[i].end_us, items[i].rows[0], textfold.bare(items[i].lines[0]) or items[i].lines[0].strip())
                                for i in names])
    hung = dict(zip(names, tracksio.spread([over_line(items[i]) for i in names], runs)))
    idx = [i for i in names if not items[i].boxes and len(items[i].rows) == 1]
    pair = {i: idx[j] for i, j in zip(idx, tracksio.stack_partners([(items[i].start_us, items[i].end_us, items[i].rows[0]) for i in idx]))
            if j is not None}
    for i, j in list(pair.items()):
        if hung[i] or hung[j]:
            hung[i] = hung[j] = True
    hung = dict(zip(names, tracksio.spread([hung[i] for i in names], runs)))
    for i in names:
        items[i].kind = ("title" if i in pair and hung[pair[i]] else "name") if hung[i] else "stray_name"
    return items


def project_items(items: list[dict], doc: dict, lang: str, vis: matchedio.Visible,
                  marks: placeholders.Marks | None = None, drawn: set[int] | None = None,
                  bare: set[int] | None = None, style: bool = True, ruby: bool = True,
                  textbox: dict | None = None, latin: dict[str, float] | None = None) -> list[Item]:
    """matched → 条目：**投影**，把 `overlay_items` 判好的条目摆成 `Item`，不判断任何东西。
    `textbox` 是匹配器的文本框画像（`overlay.textbox`：区域号字符串 → 画像），正文条目按它分行、摆行、定字号。
    画不画（显示协议）：`vis.shows(条目)`（组可见，且不是填位、或填位可见）**且**有 `lang` 的文本——没有就不叠（画面原样）。
    层（`layer`）只定**怎么画**（`Item` 的种类、样式），不定画不画。区域取条目第一个事件的；对齐取那个区域的，多行用公共轴。
    `drawn` 给了就记下画出来的条目用到的事件 id，连同正文条目原文整块借来的事件（`borrowed`：它们在这个条目的底板下，不再当没认领的 OCR 原文补画）；
    `bare` 给了就记下**可见、但没有 `lang` 文本**的条目的事件 id（`unmatched` 组可见时退回画它们的 OCR 原文，`build_items`）。
    译文里的占位由 `marks` 标成 `` [`编号:值] ``（阶段 4 换成值；`flowocr.placeholders`）。
    `style` / `ruby`：剧本带样式 / Ruby 的条目记下带标签的原句（`Item.styled`，关掉的那种剥掉）；阅读面板（`block`）不带。
    `latin`：拉丁字的相对宽（`layout.latin_rel`，英文译文时 `build_items` 量好给），正文按它折行；不给就按 `cw` 一律算半个全角字。"""
    marks = marks if marks is not None else placeholders.Marks()
    has_main, aligns = tracksio.main_track(doc) is not None, region_align(doc)
    leads = cue_leads(doc)
    out = []
    for it in items:
        if not vis.shows(it):
            continue
        item = _project_one(it, doc, lang, has_main, aligns, marks, style, ruby, textbox, leads, latin)
        if item is None:
            if bare is not None:
                bare.update(it.get("events") or ())
            continue
        out.append(item)
        if drawn is not None:
            drawn.update(it.get("events") or ())
            drawn.update(borrowed(it))
    return out


def borrowed(it: dict) -> list[int]:
    """正文 / extra 条目的原文整块从 cue 里借来的事件 id（`block_src` 是 `event:<id>` 的行）：那一行在这个条目的底板下。
    被名牌条目画着的（`block_drawn_by` 非空）不算——那个事件归名牌条目，画不画看它。"""
    srcs = it.get("block_src") or []
    return [int(src[6:]) for src, by in zip(srcs, it.get("block_drawn_by") or [None] * len(srcs)) if src.startswith("event:") and by is None]


def cue_leads(doc: dict) -> dict[int, set[int]]:
    """主轨上每个事件所在 cue 的藏起来的读数（`hide`，契约上含半截行 `partial`）：事件 id → 这些事件的 id（`block_leads` 的候选）。"""
    main = tracksio.main_track(doc)
    out: dict[int, set[int]] = {}
    for c in (main or {}).get("cues") or ():
        extra = set(c.get("hide") or ())
        if extra:
            for i in c["events"]:
                out.setdefault(i, set()).update(extra)
    return out


def block_leads(it: dict, doc: dict, block: list[list[float]], leads: dict[int, set[int]]) -> list[list[dict]]:
    """matched 正文条目原文整块每一行的早出现证据，阶段 3 的底板 `grow` 取其中最早的首字（`grow_times`；只管底板，宁多勿露，打字机不碰）：

    * 主轨上条目所在 cue 的半截行、藏起来的读数（`cue_leads`）里，和这一行同一行（`tracksio.same_row`）、字对得上这一行的日文
      （`textbox.align` ≥ `textbox.ROW_IN_LINE`；整块的行数和日文行数相同时对这一行，否则对任一行；一两个字的残片几乎总对得上，`hide` 里的杂行
      也就可能混进来，后果只是这一行底板提前到条目起点，宁多勿露）的——建轨把同一处同一行字的早一次读数、
      打到一半的残片放进 `partial` / `hide`，匹配器只认领了后来那次，底板按它长会比日文晚（f1 6470 s：第 2 行的残片「さと」6470.0 s、整行 6471.0 s，
      认领的那次 6473.0 s）。对得上字的不受 `tracks_items` 那条"± 一个采样间隔"的限制：那条防的是隔了几秒才打出来的别的字。
    * 整块从 cue 里借来的行（`block_src` 是 `event:<id>`）：那个事件本身就是这一行的出现时刻。"""
    own = set(it.get("events") or ())
    lines = [x for x in (it.get("jp") or "").split("\\N") if x.strip()]
    cand = sorted({i for e in own for i in leads.get(e, ()) if i not in own})
    srcs = it.get("block_src") or [""] * len(block)
    out: list[list[dict]] = []
    for k, (b, src) in enumerate(zip(block, srcs)):
        texts = [lines[k]] if len(lines) == len(block) else lines
        row = [doc["events"][int(src[6:])]] if src.startswith("event:") else []
        row += [doc["events"][i] for i in cand if tracksio.same_row(doc["events"][i]["box"], b, doc["events"][i]["text"], "".join(texts))
                and any(tbox.align(doc["events"][i]["text"], t)[0] >= tbox.ROW_IN_LINE for t in texts)]
        out.append(row)
    return out


def _project_one(it: dict, doc: dict, lang: str, has_main: bool, aligns, marks: placeholders.Marks,
                 style: bool = True, ruby: bool = True, textbox: dict | None = None,
                 leads: dict[int, set[int]] | None = None, latin: dict[str, float] | None = None) -> Item | None:
    """一个 matched 条目 → `Item`；没有 `lang` 的文本就是 None（不叠）。
    body / extra 带上原文整块（`block`、`block_src` 里合成的行）和所在区域的文本框画像（`textbox[区域号]`，没有这个区域的是空的：
    对齐取 `top`、行距按原文整块现算、字号退回 `fit_line`、不折行；条目有 `textbox_own` 的，其中的字段盖过区域的），译文按画像的"一行几个全角字"折（`wrap_lines`），
    整块每行的早出现证据（`block_leads`，`leads` 是 `cue_leads`）给底板的 `grow`。"""
    evs = [doc["events"][i] for i in it.get("events") or []]
    reg = evs[0]["region"] if evs else -1
    kw = dict(region=reg, main=(tracksio.in_main(evs[0]) if evs else False) if has_main else True, align=aligns.get(reg, "center"), translated=True,
              layer=it["layer"], group=it.get("group") or "", key=it.get("key"), echo=it.get("echo"), echo_of=it.get("echo_of"), claim=it.get("claim"),
              split=bool(it.get("split")))
    if it["layer"] == "panel":
        if not it["paras"].get(lang) or None in it["paras"][lang]:
            return None
        return Item(it["start_us"], it["end_us"], it["rows"], [marks.mark(p) for p in it["paras"][lang]],
                    "block", row_h=it["row_h"], le=layout.LATIN_EM_DEFAULT if latin else None, **kw)
    rich = (style or ruby) and bool(it.get(f"{lang}_rich"))   # 只有带样式的那份才按规范写法读；纯文字里字面的 `<b>` 照原样是字
    raw = matchedio.text_of(it, lang, rich)
    if rich:
        raw = richtext.select(raw, style, ruby)                # 关掉的那种先剥掉（Ruby 的读音里的占位不标、不进图例）
    styled = marks.mark(raw)                                   # 占位只标一次（`Marks` 记着各编号出现了几处），纯文字从它删标签得到
    if not styled:
        return None
    text = richtext.plain(styled) if rich else styled
    kw["styled"] = styled if styled != text else None
    sc = evs[0] if len(evs) == 1 else None
    band = scroll_band(sc) if sc is not None else None
    if it["layer"] in ("body", "extra") and band is not None:
        # 横滚的一句：译文一整行、左对齐，沿原文的轨迹按进度比例滚（D3，阶段 4 量了译文宽之后换算），底板盖住原文滑过的条带
        return Item(it["start_us"], it["end_us"], [path_rect(sc["boxes"], *doc["size"])], [text.replace("\n", " ")], "line",
                    source=text, events=evs, boxes=sc["boxes"], band=band, **{**kw, "align": "left"})
    if it["layer"] in ("body", "extra"):
        prof = (textbox or {}).get(str(reg)) or {}
        own = {k: v for k, v in (it.get("textbox_own") or {}).items() if k in tbox.OWN_FIELDS}
        if own:                                                # 条目自己的证据和区域画像矛盾时匹配器按条目算的（`textbox.own_profile`）
            prof = {**prof, **own}
        kw["align"] = prof.get("align") or kw["align"]         # 匹配器按整行读全的行打分判的对齐优先（`textbox.align_of`）
        le = (prof.get("latin_em") or layout.LATIN_EM_DEFAULT) if latin else None
        wide = {c: le * r for c, r in latin.items()} if latin else None
        block = it.get("block") or it["rows"]
        early = block_leads(it, doc, block, leads or {})       # 早出现的读数和原文同在原处：按没挪的整块认，之后只按行号用
        d, path = body_motion(evs, block, it["start_us"], it["end_us"])
        rows = it["rows"]
        if d is not None:                                      # 静止平移：行框、整块、事件框一起挪（`grow_times` 按事件框归行）
            rows, block = [shifted(r, d) for r in rows], [shifted(r, d) for r in block]
            evs = [{**x, "box": shifted(x["box"], d)} for x in evs]
        return Item(it["start_us"], it["end_us"], rows, wrap_lines(text, prof.get("chars"), kw["styled"], wide), "line", source=text, le=le,
                    boxes=path, events=evs, block=block if it.get("block") else None,
                    synth=[i for i, s in enumerate(it.get("block_src") or ()) if s == "synth"],
                    textbox=prof or None, block_leads=early, **kw)
    # 没挂在台词上的名牌（打开了这一组时）另用 StrayName 样式；判过字色、和这款游戏的名牌色对不上的用 PlainName
    kind = "stray_name" if it.get("group") == matchedio.STRAY_NAME else "plain_name" if it.get("ink") is False else it["layer"]
    # choice / offmain / name / title：一块，不做打字机 / 淡入淡出；剧本里写死的换行照切（《魔裁》辩论屏的发言是三四行），不折行
    return Item(it["start_us"], it["end_us"], it["rows"], wrap_lines(text, None, kw["styled"]), kind, roll=float(it.get("roll") or 0.0), **kw)


PANEL_COVER = 0.8
"""补画 OCR 原文时，框有这么多落在一块已画的阅读面板（`block`）里的事件，**面板在屏的那段时间**不画：面板条目不记它盖住的事件。"""


def ocr_items(doc: dict, ids: set[int], blocks: list[Item] = ()) -> list[Item]:
    """tracks 里 `ids` 这些事件照 tracks 的画法叠 OCR 原文（全部区域轨的视图，一事件一条，UI 照标）。
    matched 的 `unmatched` / `unfed` 组可见时用（`build_items`）：没画成译文的字还在画面上，看得出匹配漏了什么（owner 2026-09-25）。
    已画的阅读面板（`blocks`）底下的事件只扣掉面板在屏的时段（面板条目不记事件，按框和时间判），面板不画就不扣；
    面板前后照画；扣剩不到一个采样间隔的碎段不画——面板的起止只有采样级精度，那一截在它的误差里。
    不在任何区域轨 cue 里的事件这个视图本来就不画（`tracks_items`）。"""
    out = []
    for x in tracks_items(doc, "all", per_event=True):
        e = x.events[0]
        if e["id"] not in ids:
            continue
        b = e["box"]
        a = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
        cover = []
        for blk in blocks:
            r = blk.rows[0]
            if not (blk.start_us < x.end_us and x.start_us < blk.end_us):
                continue                       # 时间上不相交的面板和这条无关（同位置别的时段的面板不算）
            ix = max(0.0, min(b[2], r[2]) - max(b[0], r[0])) * max(0.0, min(b[3], r[3]) - max(b[1], r[1]))
            if a > 0 and ix >= PANEL_COVER * a:
                cover.append((blk.start_us, blk.end_us))
        if not cover:
            out.append(x)                      # 没被面板盖到的照原样（本身短于一个采样间隔的也画）
            continue
        pieces, s = [], x.start_us
        for cs, ce in sorted(cover):
            if cs > s:
                pieces.append((s, min(cs, x.end_us)))
            s = max(s, ce)
        pieces.append((s, x.end_us))
        out += [x if (ps, pe) == (x.start_us, x.end_us) else replace(x, start_us=ps, end_us=pe)
                for ps, pe in pieces if pe - ps >= doc["frame_us"]]
    return out


def native_frame_us(doc: dict) -> int:
    """原生帧长：从产物 `meta` 里 obs 带进来的源帧率算；没有就退到采样间隔（更保守）。"""
    fps = (doc.get("meta") or {}).get("src_fps")
    return int(round(1e6 / fps)) if fps else int(doc["frame_us"])


FRAGMENT_COVER = 0.9
"""框有这么多落在同一条目里**更早出现**的另一个事件框内的事件，算那一行的碎片（`typing_events`、`fade_events`）。"""


def _covered(f: dict, o: dict) -> bool:
    """f 的框至少有 `FRAGMENT_COVER` 落在 o 的框里。"""
    def area(b):
        return max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])

    a = area(f["box"])
    ix = [max(f["box"][0], o["box"][0]), max(f["box"][1], o["box"][1]),
          min(f["box"][2], o["box"][2]), min(f["box"][3], o["box"][3])]
    return a > 0 and area(ix) >= FRAGMENT_COVER * a


def typing_events(events: list[dict]) -> list[dict]:
    """算显出时刻（打字机、淡入）用的事件：去掉**碎片**——框几乎整个落在同一条目里一个更早出现的事件框内的事件，
    不管那个事件这时还在不在屏。
    det 偶尔在一两个采样点把一行静止的字切成两框，切出来的那块另起一个事件、被一起认领进这句台词，
    它的起点晚（一行早就打完了），拿它的"全字出现"会把打字机拖到它身上（gi-s2 129.5 s：
    两行 1 秒打完，被 135.5 s 冒出的半截行拖成 6 秒）。
    不要求两者同时在屏：一句打完后变暗被重读、或早已整句在屏的字后来又读成一个新事件时，早先那次可能已经消失，
    后来的读数框落在它里面、全字出现晚，留着就判出假打字机（要求同时在屏量过：《魔裁》f2 7:16:13 打完变暗的一句判出 5.5 s，
    zzz 1:32:16 早已整屏在的技能说明判出 15 s）。淡出用的是另一套判据（`fade_events`）。"""
    return [f for f in events
            if not any(o is not f and o["t_start"] < f["t_start"] and _covered(f, o) for o in events)]


def fade_events(events: list[dict]) -> list[dict]:
    """算淡出用的事件：去掉碎片，但只去和它落进的那个更早事件**同时在屏**的（它出现时那个还没消失）。
    淡出看的是这句字最后什么时候开始消失：更早那次读数已经消失、后来的事件是同一句重新读出来的时候，
    按 `typing_events` 把后来的当碎片去掉，淡出就从早先那次消失时算起，字明明一直亮到条目结束却画成长淡出
    （hsr 1:46:16 那句在 6377.5 s 断了一下、6378.0 s 起重新读出一直亮到 6501.9 s，画成 124 s 的淡出）。
    det 切行切出来的碎片和原行同时在屏，照样去掉（gi-s2 129.5 s 那个半截行）。"""
    return [f for f in events
            if not any(o is not f and o["t_start"] < f["t_start"] < o["t_end"] and _covered(f, o) for o in events)]


TAIL_IN = 0.8
"""重读（`effect_events`）：它的字按顺序落在先出现那个事件的字里的比例至少这么多。"""


def _full_at(e: dict) -> int:
    return e.get("t_full") or e.get("t_full_sampled") or e["t_start"]


def _contained(q: str, c: str) -> float:
    """q 的字有多少按顺序落在 c 里（匹配块总长 / q 的字数），同 `gamescript.contained`。"""
    return sum(b.size for b in SequenceMatcher(None, q, c, autojunk=False).get_matching_blocks()) / max(1, len(q))


def is_reread(f: dict, o: dict, step: int) -> bool:
    """f 是 o 的**重读**：o 先出现、f 在 o 全字之后才出现、o 在 f 出现时已经消失（差不出一个采样间隔），
    且 f 的字几乎都按顺序落在 o 里（`TAIL_IN`）。台词框退场时整体下移，建轨的几何门接不上，最后一帧每行另起一个
    `n_obs` 1 的事件（zzz 7520.0 s：框下移 14–17 px、「ちょちょちょ」读成「ちょちょちよ」）；拿它的全字时刻会把打字机拖到句尾。
    要 o 已经消失：同时在屏的短第二行（gi1「てるの。」整行的字恰好都在第一行里）不是重读。去完标点为空的读数不算。
    o 的终点是末段在动的门留下的采样级（`t_end_how = moving`）时多容一个采样间隔：门把它的终点留在采样点上，比字真正离开晚到一个间隔
    （hsr 2982.0 s 对话记录合上时滑走的一行，终点从 2988.02 s 留到 2988.5 s，原样比就认不出 2987.9 s 起的重读、打字机拖成 6.1 s）。"""
    fb = textfold.bare(f["text"])
    slack = 2 * step if o.get("t_end_how") == "moving" else step
    return (bool(fb) and o["t_start"] < f["t_start"] and f["t_start"] >= _full_at(o)
            and o["t_end"] <= f["t_start"] + slack and _contained(fb, textfold.bare(o["text"])) >= TAIL_IN)


def effect_events(events: list[dict], step: int, pool: list[dict] | None = None) -> list[dict]:
    """算效果时刻用的事件：`typing_events`（去掉 det 切出来的碎片），再去掉**重读**（`is_reread`，对照 `pool`——整条的事件，
    默认就是 `events`；按行算时传整条，重读的原事件可以在别的行）。一行会被拿空时这一行不去重读（`LEVEL / LEVEL` 这类同字多行）。
    只给效果时刻（打字机、淡入淡出、逐行显出、底板跟长）和时间疑点的字数用；条目的成员、起止和文字不变。"""
    core = typing_events(events)
    pool = typing_events(pool) if pool is not None else core
    kept = [f for f in core if not any(o is not f and is_reread(f, o, step) for o in pool)]
    return kept or core


HALF_FREE_LABELS = ("subtitle",)
"""主轨外的条目里，区域标签是这些的（UI 行也算）不用半截读数也照现行的门判打字机（`needs_half`）：hsr 播报画面里逐字打出的台词在这一层，
12-05 抽样 10 条里 6 条是真打字机，没过"抽样假条过半才收紧"的门（defaults-log.md 1.86）。"""
HALF_LEAD_IN = 0.5
"""半截行（`half_read`）顺着行的方向至少这么多落在这一行的框里（`lead_in`，按半截行自己的长度算）。"""


def needs_half(it: Item, doc: dict) -> bool:
    """这一条要中间读数真读到过半截字（`half_read`）才判打字机——门按条目的性质开，所有预设一样（owner 2026-12-16）：
    画 OCR 原文的条目里，主轨上的看 UI（UI 行要、正文不要），主轨外的看区域标签（`HALF_FREE_LABELS` 以外的要，不论 UI）。
    12-05 在 gi1 / hsr 上按区域标签分层（主轨成员记 `main`，UI 行另加 `+ui`）抽查打字时长 ≥ 0.5 s 的条目，收紧的是抽样里假的过半的层；
    非 UI 的主轨条目全是真的逐字打出，`subtitle` 层没过门，`subtitle+ui` 没抽到（defaults-log.md 1.86）。剧本译文（`translated`）没量过，照旧。
    没有主轨的产物上条目都算在主轨上（`tracks_items`），只有 UI 行要半截读数。"""
    if it.translated:
        return False
    if it.main:
        return it.ui
    return next((r.get("label") for r in doc.get("regions") or () if r["index"] == it.region), None) not in HALF_FREE_LABELS


def row_half(events: list[dict], leads: list[dict], box: list[float], line: str, doc: dict) -> bool:
    """一行的中间读数真读到过这一行的半截字（`events` 是这一行算效果时刻的事件，`leads` 是挨着它的半截行）：
    * 事件的采样级全字（`t_full_sampled`，第一票读够终稿九成内容字的时刻）晚于它的第一票——更早那票读到的字比终稿少。
      第一票的时刻回抠后不在产物里，只能推：回抠只把首字往前挪、最多一个采样间隔（`typewriter_fuse.combine`，吸附到原生帧前后差不到一帧）。
      首字可能挪过的（有 `text_effect`、`t_full_how.first` 量到了、不是 `clipped_start`）要晚过 `t_start` 一个采样间隔加一个原生帧才算；
      没挪过的（没回抠、`first` 是 none、`clipped_start` 保留了首票时刻）晚半个采样间隔就算。
      保守推断的代价：首字实际没挪（或挪不到一帧）、第一票读到半截、第二票就读全的（两票恰好隔一个采样间隔）也被挡下；
      放过这种就得放过"首字挪了整整一个间隔、第一票已读全"的，它们在产物里分不开，后者正是主轨外的假打字机的大头（defaults-log.md 1.86）。
      终稿不到 2 个内容字的没有"半截"，不算；
    * 或者挨着它的半截行（cue 的 `partial`）：在它之前出现、顺着行的方向过半落在这一行里（`HALF_LEAD_IN`）、
      字按顺序落在这一行里（`TAIL_IN`）、内容字比这一行少。
    只看采样票的字数，不看像素：回抠的"首字 → 全字"分不开逐字打出和整体淡入（12-05 抽查，主轨外的假打字机多是后者）。"""
    step, nat = int(doc["frame_us"]), native_frame_us(doc)
    for ev in events:
        tfs = ev.get("t_full_sampled")
        if tfs is None or len(textfold.bare(ev["text"])) < 2:
            continue
        moved = ("text_effect" in doc and (ev.get("t_full_how") or {}).get("first", "none") != "none"
                 and "clipped_start" not in (ev.get("flags") or ()))
        if tfs - ev["t_start"] >= (step + nat if moved else step // 2):
            return True
    whole = textfold.bare(line)
    first = min((e["t_start"] for e in events), default=None)
    for ld in leads:
        part = textfold.bare(ld["text"])
        if (part and len(part) < len(whole) and (first is None or ld["t_start"] < first)
                and lead_in(ld["box"], box, ld["text"], line) >= HALF_LEAD_IN
                and _contained(part, whole) >= TAIL_IN):
            return True
    return False


def lead_in(a, b, ta: str, tb: str) -> float:
    """半截行 `a` 顺着行的方向有多少落在这一行 `b` 的框里，占 `a` 自己长度的比例（`tracksio.along_overlap` 按较短的那个算，
    比这一行宽的读数框会被它放过）。两个都是竖排的列时按上下比，否则按左右比。"""
    i0, i1 = (1, 3) if tracksio.vertical_line(a, ta) and tracksio.vertical_line(b, tb) else (0, 2)
    return max(0.0, min(a[i1], b[i1]) - max(a[i0], b[i0])) / max(1e-9, a[i1] - a[i0])


def half_read(it: Item, doc: dict, pool: list[dict] | None = None) -> bool:
    """条目的**每一行**都有半截读数（`row_half`）：一行的证据不替别的行放行；各行有的有、有的没有时逐行显字、各行自己判（`row_times`）。
    每行的事件和 `effect_times` 一样过 `effect_events`（碎片、重读不算；`pool` 是判重读用的整条事件，默认就是这一条的）。"""
    step = int(doc["frame_us"])
    pool = it.events if pool is None else pool
    if len(it.rows) > 1 and len(it.row_events) == len(it.rows):
        leads = it.half_leads if len(it.half_leads) == len(it.rows) else [[]] * len(it.rows)
        return all(row_half(effect_events(evs, step, pool), ls, box, line, doc)
                   for evs, ls, box, line in zip(it.row_events, leads, it.rows, it.lines))
    return row_half(effect_events(it.events, step, pool), [ld for ls in it.half_leads for ld in ls], it.rows[0], " ".join(it.lines), doc)


def effect_times(it: Item, doc: dict, frame_us: int, typewriter: bool = True, pool: list[dict] | None = None,
                 half: bool = True) -> tuple[int, int, int]:
    """(打字机时长, 淡入, 淡出)，单位 µs；不做的是 0。只有不动的 `line` 才做。

    * 显出的时刻（打字机、淡入）只从 `effect_events` 取（一行被 det 切出来的碎片、退场那一帧的重读不算；`pool` 是判重读用的整条事件，按行算时传）；
      淡出看的是这句字**最后**什么时候开始消失，从 `fade_events` 取（只去和原行同时在屏的碎片，不去重读）：对话记录滚动时同一行在新位置被重新读出、也满足重读的形状，
      排掉的话淡出从第一段读数的消失算起，hsr 1:51:29 记录面板上的一句拉成 36 s 的淡出；碎片的判据为什么和显出时刻不同见 `fade_events`。
    * 打字机：条目的事件被回抠过（带 `t_full_how`）就只认回抠的 `t_full`；整段素材判成 `instant`、而且是
      "字确实没有生长"那种（离散度 ≤ `INSTANT_MAX_SPREAD`）才不做，判不清的、没判定（样本 < 8）的按逐条的门走；没被回抠的（没回抠的产物、没认领到证据的条目、或开发探针按 `labels` / `regions` 只挑了部分区域）
      用采样级的 `t_full_sampled`。按事件判、不按整份产物判：只回抠了部分区域时，其余区域照样有采样级的效果。
      两种都要 ≥ `TW_MIN_FRAMES` 帧（回抠按原生帧、采样级和"全字没量出来"的回抠值按采样间隔）。
      `half`（半截读数的门，不是选项：默认开；关着只用来算"不关门时会给多少"，`row_times` 的上限、`item_effects` 的首行淡入、`effect_why`）：主轨上的 UI 行、
      主轨外除 `subtitle` 以外的（`needs_half`）另要每一行的中间读数读到过半截字（`half_read`），没有就不做，按下面的淡入走。
    * 淡出：`t_full_end`（回抠）到条目结束，不足一帧的不做——回抠会把没淡出的也填上，夹在结尾前一点。
      成员里有**开放边界**（`t_end_how = open`：没看到它消失）、末段在动（`moving`：终点留在采样级、不填 `t_full_end`）
      或停着一跳跳走的（`hop`：整块离开，没有淡出）的整条不做——
      都不是淡出消失的，不能借别的行的 `t_full_end` 给整句（多行译文连底板）做淡出
      （hsr 6376.75 s 对话记录里一句随面板滚走，借了早先那次已消失读数的 `t_full_end`，画成 9 s 的淡出）。
    * 淡入：**实际没做**逐字显出时才复刻（首字出现 → 回抠的全字出现），不足 `TW_MIN_FRAMES` 个原生帧、
      或全字没量出来的不做，最长 `FADE_IN_MAX_US`。
    * 匹配器把事件按时间切成几段的（`split`，naninovel 按分叉切开的 cue）三种都不做：事件的效果时刻是整个事件的，不知道属于哪一段。"""
    if it.kind != "line" or it.boxes or not it.events or it.split:
        return 0, 0, 0
    s, e = it.start_us, it.end_us
    refined = refined_of(it, doc)
    core = effect_events(it.events, int(doc["frame_us"]), pool)

    def last(key):
        v = [ev[key] for ev in core if ev.get(key) is not None]
        return min(max(v), e) if v else None
    full = last("t_full")
    # 回抠只量到首字、全字没量出来（`t_full_how.full == "none"`）时，t_full 是融合的回退值，精度是采样级的：
    # 打字机按采样间隔的门量，不然"多读两个字"骗出来的假打字机会从 2 个原生帧的门漏过去；也不拿它复刻淡入
    unmeasured = "none" in [(ev.get("t_full_how") or {}).get("full") for ev in core if ev.get("t_full") is not None]
    tw = 0
    if typewriter and refined:
        eff = doc["text_effect"]
        no_growth = eff.get("verdict") == "instant" and eff.get("iqr_over_median", 0.0) <= INSTANT_MAX_SPREAD
        step = doc["frame_us"] if unmeasured else frame_us
        if full is not None and not no_growth and full - s >= TW_MIN_FRAMES * step:
            tw = full - s
    elif typewriter:
        fs = last("t_full_sampled")
        if fs is not None and fs - s >= TW_MIN_FRAMES * doc["frame_us"]:
            tw = fs - s
    if tw and half and needs_half(it, doc) and not half_read(it, doc, pool):
        tw = 0
    tail = fade_events(it.events)
    fend = (None if any(ev.get("t_end_how") in ("open", "moving", "hop") for ev in tail)
            else min(max(v), e) if (v := [ev["t_full_end"] for ev in tail if ev.get("t_full_end") is not None]) else None)
    fout = e - fend if fend is not None and e - fend >= frame_us else 0
    # 淡入也要 ≥ 2 个原生帧：即时出现的字回抠给的全字时刻晚一两帧，不该变成一个 1–2 帧的 \fad
    fin = full - s if tw == 0 and full is not None and not unmeasured and full - s >= TW_MIN_FRAMES * frame_us else 0
    return tw, min(fin, FADE_IN_MAX_US), fout


def row_times(it: Item, doc: dict, frame_us: int, typewriter: bool = True, half: bool = True) -> list[tuple[int, int]] | None:
    """句条目的逐行时刻 `(首字, 全字)`，毫秒、相对条目起点（阶段 4 按行显字，`fo` 的 `rowt`）。打不打字**按行判**：
    每行单独套 `effect_times` 的整套门（素材判"字没有生长"、回抠按原生帧 / 采样级按采样间隔、≥ `TW_MIN_FRAMES`），
    不打字的行写成全字 = 首字。首字取这一行的事件和半截行（`row_leads`）里最早的起点，用事件自己的时刻（不像 `grow` 往前放一个采样间隔）。
    只有一行、在动的、或各行首字都在条目起点一个采样间隔之内的不写（整条的 `tw` 就够了，和 matched 一样）；
    例外是 `half` 的门（`needs_half`）管的条目各行有的有半截读数、有的没有（`row_half`）：整条的 `tw` 只能一起打或一起不打，照写逐行时刻。"""
    if it.kind != "line" or it.boxes or len(it.rows) < 2 or len(it.row_events) != len(it.rows):
        return None
    row_leads = it.row_leads or [[]] * len(it.rows)
    half_leads = it.half_leads if len(it.half_leads) == len(it.rows) else [[]] * len(it.rows)
    firsts = [min(e["t_start"] for e in evs + leads) for evs, leads in zip(it.row_events, row_leads)]
    rows = [replace(it, start_us=f, rows=[row], lines=[line], events=evs, row_events=[], row_leads=[leads], half_leads=[hl])
            for f, evs, leads, hl, row, line in zip(firsts, it.row_events, row_leads, half_leads, it.rows, it.lines)]
    cap = None
    if all(f - it.start_us < doc["frame_us"] for f in firsts):
        if not (half and typewriter and needs_half(it, doc) and len({half_read(r, doc, it.events) for r in rows}) > 1):
            return None
        # 门逼出来的逐行：只能从不关门时的整条判定里剔除没证据的行——原来整条不打字的不新加打字机
        # （逐行按原生帧计 `TW_MIN_FRAMES`，整条可能按采样间隔计，外审 hsr 00:44:02），留下的行也不打得比原来整条久
        # （一行回抠、一行只有采样级时，逐行会改用更晚的采样级全字）：按相对条目起点的**打完时刻**限，
        # 到上限时还没出现的行就在它自己的起显时刻整行出现
        cap = effect_times(it, doc, frame_us, typewriter, half=False)[0]
        if not cap:
            return None
    out = []
    for f, r in zip(firsts, rows):
        tw = effect_times(r, doc, frame_us, typewriter, it.events, half)[0]
        a = max(0, (f - it.start_us) // 1000)
        b = min(a + tw // 1000, (it.end_us - it.start_us) // 1000)
        out.append((a, b if cap is None else max(a, min(b, cap // 1000))))
    return out


def effect_modes(o: dict) -> tuple[bool, bool]:
    """`typewriter`（off / on / dim，dim 在阶段 3 等于 on）、`fade`（off / on）两个选项 → (判打字机, 判淡入淡出)；写错了报错。
    `render_script` 和时间疑点检测（`timing_check`）共用，两边对选项的读法一致。半截读数的门（`needs_half`）不是选项：按条目的性质开。"""
    typewriter, fade = str(o.get("typewriter", "on")), str(o.get("fade", "on"))
    if typewriter not in TYPEWRITER_MODES:
        raise ValueError(f"typewriter 只能取 {list(TYPEWRITER_MODES)}：{typewriter!r}")
    if fade not in ("off", "on"):
        raise ValueError(f"fade 只能是 off / on：{fade!r}")
    return typewriter != "off", fade == "on"


def item_effects(it: Item, doc: dict, frame_us: int, typewriter: bool = True, fade: bool = True, half: bool = True
                 ) -> tuple[int, int, int, list[tuple[int, int]] | None]:
    """字幕稿里这一条实际写的效果：(打字机时长, 淡入, 淡出, 逐行时刻)，前三个是 µs，逐行时刻同 `row_times`。
    `export_script` 和时间疑点检测（`timing_check`）都走这里，两边看到的是同一组时刻。`half=False` 关掉半截读数的门（`needs_half`），
    只给 `effect_why` 算"不关门时会给多少"。

    有逐行时刻时按行显字：整条的打字机时长是最后一行打完的时刻（一行都不打字就是 0）；淡入只在条目起点、只看第一行，有行在打字就不做。"""
    if it.kind == "block":
        return 0, 0, 0, None
    tw_us, fin, fout = effect_times(it, doc, frame_us, typewriter, half=half)
    rowt = row_times(it, doc, frame_us, typewriter, half)
    if rowt is not None:
        typed = [(a, b) for a, b in rowt if b > a]
        tw_us = max(b for _, b in typed) * 1000 if typed else 0
        # 这里量的是第一行从条目起点到全字，第一行比条目起点晚出现时它其实是行间的时差：半截读数的门不碰它（不关门），
        # 门拦下的逐行打字机不会因此在条目起点多出一段淡入（gi1 0:07:39 外审例），只是不打字
        fin = 0 if typed else effect_times(replace(it, rows=it.rows[:1], lines=it.lines[:1], events=it.row_events[0],
                                                   row_events=[], row_leads=it.row_leads[:1]),
                                           doc, frame_us, typewriter, it.events, half=False)[1]
    if not fade:
        fin = fout = 0
    return tw_us, fin, fout, rowt


def refined_of(it: Item, doc: dict) -> bool:
    """条目的事件被回抠过（带 `t_full_how`）：全字时刻只认回抠的 `t_full`，否则用采样级的 `t_full_sampled`。"""
    return "text_effect" in doc and any("t_full_how" in ev for ev in it.events)


def grow_times(it: Item, doc: dict, tw_us: int) -> list[tuple[int, int]] | None:
    """打字机条目每一行原文的（首字出现, 全字出现），毫秒、相对条目起点：阶段 4 让底板跟着原文长（`fo` 的 `grow`）。
    和 `effect_times` 同一批事件（`effect_events`）、同一个全字时刻的键（`refined_of`），夹到 `[0, tw]` 里——
    各行全字的最大值不超过整条的 `tw`，原文不会长得比打字机节奏还慢。事件按纵向重叠归到 `it.rows` 的行，每行取最早的首字、最晚的全字；
    一行没量到全字的按首字算（整行在首字时就盖上，宁多勿露）；一行没分到事件的，在前后两行之间按框宽比例补。没做打字机的是 None。
    **采样级的时刻往前放一个采样间隔**：没回抠的首字 / 全字只知道在这个采样点之前出现，真实时刻最多早一个间隔，按它画原文会露出来一截
    （gi2 摆帧：第二行原文比 `t_start` 早约 0.5 s 出现）；回抠过的（`t_full_how` 的 `first` / `full` 量到了）是原生帧精度，照用。"""
    if tw_us <= 0 or not it.rows:
        return None
    refined = refined_of(it, doc)
    key = "t_full" if refined else "t_full_sampled"
    tw, s0, step = tw_us // 1000, it.start_us, int(doc["frame_us"])
    n = len(it.rows)
    first: list[int | None] = [None] * n
    full: list[int | None] = [None] * n

    def clamp(us: int) -> int:
        return min(tw, max(0, (us - s0) // 1000))
    # 转过的整块：行框是摆正的、事件框是画面上的，按纵向重叠归行不成立，按条目记下的逐行事件归
    row_of = {e["id"]: k for k, evs in enumerate(it.row_events) for e in evs} if it.roll and len(it.row_events) == n else {}
    for ev in effect_events(it.events, step):
        b = ev["box"]
        ov = [min(b[3], r[3]) - max(b[1], r[1]) for r in it.rows]
        i = row_of.get(ev.get("id"), max(range(n), key=lambda k: (ov[k], -abs((b[1] + b[3]) - (it.rows[k][1] + it.rows[k][3])))))
        how = (ev.get("t_full_how") or {}) if refined else {}
        st = clamp(ev["t_start"] - (0 if how.get("first", "none") != "none" else step))
        first[i] = st if first[i] is None else min(first[i], st)
        if ev.get(key) is not None:
            f = clamp(ev[key] - (0 if how.get("full", "none") != "none" else step))
            full[i] = f if full[i] is None else max(full[i], f)
    for i, leads in enumerate(it.row_leads[:n]):          # 半截行：只贡献这一行的首字（cue 的 partial，见 tracks_items）
        for ld in leads:
            how = (ld.get("t_full_how") or {}) if refined else {}
            st = clamp(ld["t_start"] - (0 if how.get("first", "none") != "none" else step))
            first[i] = st if first[i] is None else min(first[i], st)
    segs: list[tuple[int, int] | None] = [None if a is None else (a, max(a, b if b is not None else a))
                                         for a, b in zip(first, full)]
    i = 0
    while i < n:
        if segs[i] is not None:
            i += 1
            continue
        j = i
        while j < n and segs[j] is None:
            j += 1
        a = segs[i - 1][1] if i > 0 else 0
        b = max(a, segs[j][0] if j < n else tw)
        ws = [max(0.0, r[2] - r[0]) for r in it.rows[i:j]]
        tot, acc = sum(ws) or 1.0, 0.0
        for k, w in zip(range(i, j), ws):
            segs[k] = (round(a + (b - a) * acc / tot), round(a + (b - a) * (acc + w) / tot))
            acc += w
        i = j
    return segs


def grow_param(segs: list[tuple[int, int]] | None) -> str | None:
    return "|".join(f"{s}+{f}" for s, f in segs) if segs else None


def row_typing(eff: tuple, n: int) -> list[int]:
    """`item_effects` 的结果 → 每行的打字时长（毫秒）：有逐行时刻的按行，没有的各行都是整条的 `tw`。"""
    tw, _, _, rowt = eff
    return [b - a for a, b in rowt] if rowt else [tw // 1000] * max(1, n)


def effect_why(it: Item, doc: dict, tw: int, fin: int, fout: int, typewriter: bool = True) -> str | None:
    """效果判定的依据，一句话（只有 `why=on` 写进字幕稿，`dev` 审计用）。`tw` 是 `item_effects` 给的（逐行显字时是最后一行打完的时刻）；
    半截读数的门拦下了打字机时，写出不关这道门时 `item_effects` 会给的打字时长。"""
    if it.kind != "line" or not it.events:
        return None
    if it.boxes:
        return "在动，不做效果"
    if it.split:
        return "匹配器按时间切开的一段，不做效果"
    refined = "text_effect" in doc and any("t_full_how" in ev for ev in it.events)
    src = "回抠" if refined else "采样级"
    if refined and (doc["text_effect"] or {}).get("verdict"):
        src += f"，素材判 {doc['text_effect']['verdict']}"
    # 半截读数那道门拦下的打字机（`needs_half` / `half_read`）：同一套 `item_effects`（含逐行）关门、不关门各算一次，
    # 有哪一行打得比不关门时少就写出来（整条最晚打完的时刻可能不变，外审 gi1 00:23:16.97），带上不关门时的时长
    gate = ""
    if typewriter and needs_half(it, doc):
        fr = native_frame_us(doc)
        shut, open_ = item_effects(it, doc, fr, True, True), item_effects(it, doc, fr, True, True, half=False)
        if any(s < o for s, o in zip(row_typing(shut, len(it.rows)), row_typing(open_, len(it.rows)))):
            gate = (f"没读到半截字、不判打字机 {open_[0] / 1e6:.2f}s" if not shut[0]
                    else f"没读到半截字的行不打字（不关门 {open_[0] / 1e6:.2f}s）")
    parts = [f"打字机 {tw / 1e6:.2f}s" if tw else "", f"淡入 {fin / 1e6:.2f}s" if fin else "",
             f"淡出 {fout / 1e6:.2f}s" if fout else "", gate]
    return "；".join(p for p in parts if p) + f"（{src}）" if any(parts) else f"无效果（{src}）"


# ---- 写字幕稿 ----

def style_of(it: Item) -> str:
    if it.kind == "block":
        return "Panel"
    if it.group == matchedio.SPECIAL:
        return "Special"
    if it.kind == "choice":
        return "Choice"
    if it.kind == "offmain":
        return "Offmain"
    if it.ui:
        return "UI"
    if it.kind == "name":
        return "Name"
    if it.kind == "title":
        return "Title"
    if it.kind == "plain_name":
        return "PlainName"
    if it.kind == "stray_name":
        return "StrayName"
    return "Extra" if it.layer == "extra" else "Body"


def num(v: float) -> str:
    """框和轨迹的坐标写进 `fo`：整数写整数，其余照 `repr` 写全，读回来逐位相同。"""
    return str(int(v)) if float(v).is_integer() else repr(float(v))


def rows_param(rows: list[list[float]]) -> str:
    """数值用空格分隔：参数在 Effect 字段里，逗号会切断 ASS 行的字段。"""
    return "|".join(" ".join(num(x) for x in r) for r in rows)


def path_param(boxes: list) -> str:
    return "|".join(f"{int(t)}:" + " ".join(num(x) for x in b) for t, b in boxes)


NOT_BODY_STYLES = ("Panel", "Choice", "Offmain", *NAME_STYLES)
"""不按正文译文排的样式：阶段 4 按样式推出的种类不是 `line` 的那些（`typeset.core.KIND_OF_STYLE`）。"""


def body_text(it: Item) -> bool:
    """正文译文：matched 的译文、样式不是面板 / 选项 / 名牌——按原文整块摆行（`layout.place_rows`）、字号走 `layout.body_size`。
    阶段 4 的判据是同一个（样式推出的种类是 `line`、`fit=tr`），所以按样式判、不按层判（`Special` 不论哪一层都按正文排）。
    横滚（`band`）不算：一整行不折、字号按框高、按原文的进度比例滚（`layout.scroll_map`）。"""
    return it.translated and it.kind != "block" and not it.band and style_of(it) not in NOT_BODY_STYLES


def pivot(rows: list[list[float]]) -> tuple[float, float]:
    """行框并集的中心：倾斜的整块绕它转（`tilt.upright_groups` 摆正时取的不动点）。"""
    return ((min(r[0] for r in rows) + max(r[2] for r in rows)) / 2, (min(r[1] for r in rows) + max(r[3] for r in rows)) / 2)


def src_block(it: Item) -> list[list[float]]:
    """原文整块：匹配器给了就是它，否则是条目的行框。"""
    return it.block or it.rows


def view_rows(it: Item, H: int) -> list[list[float]]:
    """正文译文按原文整块摆出来的各行（`layout.place_rows`，阶段 4 同一函数、同一组参数——字幕稿的预览位置和字号按它算）；别的条目就是原文框。"""
    if not body_text(it):
        return it.rows
    tb = it.textbox or {}
    return layout.place_rows(src_block(it), len(it.lines), tb.get("valign") or "top", tb.get("pitch"), H)


def body_fo(it: Item) -> dict:
    """正文译文写进 `fo` 的摆行参数（阶段 4 只读字幕稿，要靠它们摆出和预览相同的行）：`va` 对齐、`pitch` 行距、`em` 原文一字宽、
    `bw` 文本框宽、`le` 英文一个拉丁字平均占几个原文一字宽（`Item.le`，只有输出英文时有）、`syn` 原文整块里合成的行（共用锚轴不算）。
    没有的不写（阶段 4 按缺省：`top`、按 `box` 现算、`fit_line`、画面宽、按全角字换算）。"""
    tb = it.textbox or {}
    return {"va": tb.get("valign") or "top", "pitch": num(tb["pitch"]) if tb.get("pitch") else None,
            "em": num(tb["em"]) if tb.get("em") else None, "bw": num(tb["box_w"]) if tb.get("box_w") else None,
            "le": num(it.le) if it.le else None, "syn": " ".join(map(str, it.synth)) or None}


def bord(size: int) -> str:
    """预览底框的边距跟着字号（`layout.plate_pad`）：样式的 `BorderStyle=3` 框外扩 `Outline`，这里逐行用 `\\bord` 覆盖。
    阶段 4 自己按字号重算底板，行首块里的 `\\bord` 由它管、不带进成品。"""
    return "\\bord%g" % round(layout.plate_pad(size), 1)


def draft_line(it: Item, size: int, W: int, H: int, widths: dict, tw_us: int, fin: int, fout: int, why: str | None,
               font: str = export.FONT_CN, grow: list[tuple[int, int]] | None = None,
               rowt: list[tuple[int, int]] | None = None, axis: float | None = None) -> str:
    """一个条目 → 字幕稿里的一行源行：正文是一个主流 tag 块 + 纯文字（行间 `\\N`），阶段 4 的参数 `fo:…` 放在 Effect 字段——
    正文里没有参数，改字的时候碰不到（owner 2026-09-27 看 Aegisub 里的字幕稿后定：正文尽量是纯文字、便于编辑；参数放 Effect）。"""
    t0, t1 = export.ass_time(it.start_us), export.ass_time(it.end_us)
    actor = actor_of(it)
    ev = list(dict.fromkeys(e["id"] for e in it.events if "id" in e))       # matched 条目的事件可能重复列出
    fo: dict = {"ev": " ".join(map(str, ev)) or None, "key": it.key, "box": rows_param(it.rows)}
    if it.kind == "block":
        size, wrapped = layout.block_layout(it.rows[0], it.lines, it.row_h, font, widths, latin=it.le is not None)
        pos = "%.0f,%.0f" % (it.rows[0][0], it.rows[0][1])
        fo.update({"wrap": it.row_h, "le": num(it.le) if it.le else None, "plate": "box", "off": not it.main, "grp": it.grp or None,
                   "was": f"pos:{pos.replace(',', ' ')}|fs:{size}|an:7"})
        head = "{\\an7\\pos(%s)\\fs%d%s\\q2}" % (pos, size, bord(size))
        body = "\\N".join(export.ass_text(ln) for ln in wrapped)
        return f"Dialogue: 0,{t0},{t1},{style_of(it)},{actor},0,0,0,{assfile.encode_fo(fo)},{head}{body}"
    rows = view_rows(it, H)
    tw = [layout.line_width(font, ln, widths) * size for ln in it.lines]
    if body_text(it):
        axes = layout.block_axes(rows, src_block(it), it.synth, tw, it.align, W)
        fo.update({"box": rows_param(src_block(it)), **body_fo(it)})
    else:
        per_row = len(it.lines) == len(rows)
        axes = layout.axes_in_screen(rows, tw if per_row else [max(tw, default=0.0)] * len(rows),
                                     it.align, it.translated, W, axis, moving=bool(it.band) or layout.leaves_screen(it.boxes, W))
    x = axes[0]
    y = (rows[0][1] + rows[-1][3]) / 2 - export.ink_dy(font) * size     # 墨迹中心对准各行的竖直中心（同阶段 4，`export.ink_dy`）
    if it.boxes:                                      # 预览：整条一个 \move 从首点到末点，精确轨迹在 path 里
        p0, p1 = tuple(it.boxes[0][1][:2]), tuple(it.boxes[-1][1][:2])
        base = tuple(src_block(it)[0][:2])           # 轨迹点记的是 `fo` 的 `box` 第一行的位置（正文译文是原文整块），阶段 4 同一个基准
        where = layout.pos_tag(x, y, (it.start_us, it.end_us, p0, p1), base)
    else:
        where = "\\pos(%.0f,%.0f)" % (x, y)
    owned = where[1:].replace("(", ":", 1).rstrip(")").replace(",", " ")  # "pos:x y" / "move:x0 y0 x1 y1 0 t"
    # 原文框本来装几行：OCR 原文带换行时一个框装着几行（tracks 事件本身带换行），比框数多；阶段 4 只把超出的行往外扩
    cap = sum(len([s for s in ln.split("\n") if s.strip()]) or 1 for ln in it.lines) if not it.translated else len(it.rows)
    fo.update({"fit": "tr" if it.translated else "src", "rows": True, "plate": True,
               "cap": cap if cap != len(it.rows) else None,
               "path": path_param(it.boxes) if it.boxes else None, "scroll": rows_param([it.band]) if it.band else None,
               "tw": tw_us // 1000 or None, "grow": grow_param(grow), "rowt": grow_param(rowt),
               "off": not it.main, "grp": it.grp or None, "why": why, "was": f"{owned}|fs:{size}|an:{layout.ANCHOR[it.align]}"})
    fad = "\\fad(%d,%d)" % (fin // 1000, fout // 1000) if fin or fout else ""
    # 倾斜的整块：绕整块中心（`Item.org`，没有就是行框并集的中心）转，阶段 4 照这两个 tag 把正文、底板一起转（人改了就照人的）
    turn = "\\org(%.0f,%.0f)\\frz%g" % (*(it.org or pivot(rows)), it.roll) if it.roll and rows else ""
    head = "{\\an%d%s\\fs%d%s%s%s}" % (layout.ANCHOR[it.align], where, size, bord(size), fad, turn)
    styled = styled_lines(it, it.lines)
    body = richtext.to_ass("\n".join(styled), export.ass_text) if styled else "\\N".join(export.ass_text(ln) for ln in it.lines)
    return f"Dialogue: 0,{t0},{t1},{style_of(it)},{actor},0,0,0,{assfile.encode_fo(fo)},{head}{body}"


def columns(it: Item) -> list[bool] | None:
    """画原文的条目（`not translated`：tracks 的条目、matched 退回画的 OCR 原文）逐行判是不是竖排的一列（`textdir.vertical`），
    不论条目是句条目还是单个事件；一列都没有、或是译文 / 面板的条目是 None（照原样写一条）。matched 的译文条目不判：`rows` 是原文整块、正文是译文。"""
    if it.translated or it.kind == "block":
        return None
    flags = [textdir.vertical(r, ln) for r, ln in zip(it.rows, it.lines)]
    return flags if any(flags) else None


def part(it: Item, keep: list[int]) -> Item:
    """条目里 `keep` 这几行组成的半条（拆横竖混排的条目用）：框、正文、逐行的事件跟着取，`events` 是这几行的事件（写 `ev` 用），
    分了组的条目的 `offgroup` / `grp` 按这几行的事件重填。"""
    def pick(xs):
        return [xs[i] for i in keep] if len(xs) == len(it.rows) else xs
    events = [e for i in keep for e in it.row_events[i]] if len(it.row_events) == len(it.rows) else it.events
    half = replace(it, rows=pick(it.rows), lines=pick(it.lines), events=events,
                   row_events=pick(it.row_events), row_leads=pick(it.row_leads),
                   half_leads=pick(it.half_leads))
    # 分了组的条目（`keep=all`）按半条自己的事件重填组名：横排的主轨字幕和竖排的画面字拆开后，不该带着对方的组（2026-12 diff 审查）
    return offmain_named(half) if it.offgroup else half


def segs_of(segs: list | None, keep: list[int], n: int) -> list | None:
    """逐行的几段（`rowt` / `grow`，条目有 `n` 行）里 `keep` 这几行的；段数和行数对不上的原样返回。"""
    return [segs[i] for i in keep] if segs is not None and len(segs) == n else segs


def col_ratio(doc: dict) -> float:
    """拆 `col` 行用的列宽比门：建轨时并区用的那个（`--region-h-ratio`，记在 tracks 的 `provenance.args` 里），没记时 `textdir.COL_W_RATIO`。"""
    v = ((doc.get("provenance") or {}).get("args") or {}).get("region_h_ratio")
    return textdir.COL_W_RATIO if v is None else float(v)


def col_groups(rows: list[list[float]], flags: list[bool], ratio: float) -> list[list[int]]:
    """条目里竖排的列（`flags` 为真的行，条目里的顺序就是从右往左）按建轨的相邻判据（`textdir.columns_adjacent`，传各列自己的框 `textdir.col_geom`）连成块：
    返回各块的行下标，块内保持原来的顺序，块按各自第一列的先后排。一个条目里离得远的几列（地图上的小标签和一整列说明字）由此各成一块。"""
    idx = [i for i, v in enumerate(flags) if v]
    geo = [textdir.col_geom(rows[i]) for i in idx]
    root = list(range(len(idx)))

    def find(i: int) -> int:
        while root[i] != i:
            root[i] = root[root[i]]
            i = root[i]
        return i
    for i in range(len(idx)):
        for j in range(i + 1, len(idx)):
            if textdir.columns_adjacent(geo[i], geo[j], ratio):
                root[find(j)] = find(i)
    groups: dict[int, list[int]] = {}
    for k in range(len(idx)):
        groups.setdefault(find(k), []).append(idx[k])
    return sorted(groups.values(), key=lambda g: g[0])


def draft_col(it: Item, size: int, tw_us: int, fin: int, fout: int, why: str | None,
              rowt: list[tuple[int, int]] | None = None) -> str:
    """竖排的几列 → 字幕稿里一行带 `col` 的源行：`box` 是从右往左的列，正文按列 `\\N` 分开（第 i 段对第 i 列），
    阶段 4 按译文内容选竖排原位或横排（`flowocr.typeset.vertical`）。预览不画竖排：整块 `\\an5\\pos` 在各列并集的中心，字号按原文的字距（`layout.col_size`；`was` 里记的这个字号也是阶段 4 自动定字号的起点）。
    一行只装相邻的一块列（`col_groups`）；效果（`tw`、`\\fad`）是整个条目算的，`rowt` 是这几列的那几段；不写 `grow`（阶段 4 的底板不跟着竖排的字长）。"""
    t0, t1 = export.ass_time(it.start_us), export.ass_time(it.end_us)
    actor = actor_of(it)
    ev = list(dict.fromkeys(e["id"] for e in it.events if "id" in e))
    u = layout.union(it.rows)
    x, y = (u[0] + u[2]) / 2, (u[1] + u[3]) / 2
    if it.boxes:
        where = layout.pos_tag(x, y, (it.start_us, it.end_us, tuple(it.boxes[0][1][:2]), tuple(it.boxes[-1][1][:2])),
                               (it.rows[0][0], it.rows[0][1]))
    else:
        where = "\\pos(%.0f,%.0f)" % (x, y)
    owned = where[1:].replace("(", ":", 1).rstrip(")").replace(",", " ")
    fo = {"ev": " ".join(map(str, ev)) or None, "key": it.key, "box": rows_param(it.rows), "col": True, "fit": "src", "plate": True,
          "path": path_param(it.boxes) if it.boxes else None, "tw": tw_us // 1000 or None, "rowt": grow_param(rowt),
          "off": not it.main, "grp": it.grp or None, "why": why, "was": f"{owned}|fs:{size}|an:5"}
    fad = "\\fad(%d,%d)" % (fin // 1000, fout // 1000) if fin or fout else ""
    # 倾斜的列：和横排一样绕整块中心转（拆成几块列的各块沿用整块的 `org`），阶段 4 逐字摆好后整组一起转
    turn = "\\org(%.0f,%.0f)\\frz%g" % (*(it.org or pivot(it.rows)), it.roll) if it.roll and it.rows else ""
    head = "{\\an5%s\\fs%d%s%s%s}" % (where, size, bord(size), fad, turn)
    body = "\\N".join(export.ass_text(ln.replace("\n", "")) for ln in it.lines)      # 一列一段：列里的换行不算分列
    return f"Dialogue: 0,{t0},{t1},{style_of(it)},{actor},0,0,0,{assfile.encode_fo(fo)},{head}{body}"


def styled_lines(it: Item, lines: list[str]) -> list[str] | None:
    """把条目带样式的原句投回 `lines`（纯文字的行，`wrap_lines` 分好的）：每行插进规范写法的标签，
    样式的标签跨行时各行不成对（整条一起转成 ASS），Ruby 不跨行（`wrap_lines` 不拆它）。没有样式、或行里的字和原句对不上（用户扩展改过行）是 None，照纯文字写。"""
    if not it.styled:
        return None
    got = richtext.project(it.styled, "\n".join(lines))
    return got.split("\n") if got is not None else None


def style_lines(font: str = export.FONT_CN, fills: dict[str, str] | None = None) -> list[str]:
    """字幕稿的样式：一个角色一个，参数相同。`BorderStyle=3` 出预览底框（各渲染器都认，框用 OutlineColour、外扩 `Outline`：样式里是 `PLATE_PAD_PX`，各行的 `\\bord` 按字号覆盖，`bord`）；
    次要色全透明、阴影 0：人要自己调某一行的打字机节奏时写 `\\k` 族 tag，预览就是逐字显出（`\\ko` 藏不住阴影，第 0 步探针量过）。
    `fills`：样式 → 主色（`&H00BBGGRR`），没给的是 `STYLE_FILL`（`name_fills` 给名牌色）。"""
    fills = fills or {}
    return [f"Style: {s},{font},48,{fills.get(s, STYLE_FILL)},&HFF000000,{PREVIEW_BOX},&H00000000,"
            f"0,0,0,0,100,100,0,0,3,{layout.PLATE_PAD_PX},0,5,0,0,0,1" for s in STYLES]


NAME_INK_STYLES = {"name": "Name", "title": "Title"}
"""`overlay.name_ink` 的层 → 写名牌色的样式。"""


def name_fills(document: dict) -> dict[str, str]:
    """匹配产物判过名牌字色时（`overlay.name_ink`：层 → `#rrggbb`）`Name` / `Title` 的主色（`&H00BBGGRR`）；tracks、没判过的是空的。"""
    ink = (document.get("overlay") or {}).get("name_ink") or {}
    return {NAME_INK_STYLES[k]: f"&H00{v[5:7]}{v[3:5]}{v[1:3]}".upper() for k, v in ink.items() if k in NAME_INK_STYLES}


def stacks(it: Item) -> bool:
    """参加名牌 / 称号共用锚轴（`layout.stacked_axes`）的条目：居中、不在动、只有一个原文框的名牌（三种名牌样式）。阶段 4 的 `Typesetter.stack_axes` 是同一判据。"""
    return style_of(it) in NAME_STYLES and it.align == "center" and not it.boxes and len(it.rows) == 1


def export_script(path: Path, items: list[Item], doc: dict, typewriter: bool = True, fade: bool = True,
                  why: bool = False, info: dict | None = None, fills: dict[str, str] | None = None) -> tuple[Counter, dict]:
    """把条目写成字幕稿。返回（计数：各种类、打字机 / 淡入淡出条数、对齐；量好的字宽——连跑阶段 4 时交给它，不用再量一遍）。

    * 字号：正文译文按 `layout.body_size`（一字宽跟原文、宽过文本框才缩），别的按 `layout.fit_line`（原文只按框，选项、名牌的译文有保底、不超画面）；
      同栏同时在屏的选项取中位数（`layout.same_size`）；面板按 `layout.block_layout` 折行；
    * 位置：单行就是阶段 4 的位置；多行是整组的锚轴和几行的竖直中心（阶段 4 逐行摆，正文译文按 `view_rows` 摆出的行，预览里行距是字体的）；
      在动的写一个首点到末点的 `\\move` 供预览，精确轨迹在 `fo` 的 `path`；
    * 效果见 `effect_times`，打字机记成 `fo` 的 `tw`（正文保持纯文字）、淡入淡出写成 `\\fad`；
    * 竖排的列（`columns`）：条目里的列按建轨的相邻判据连成块（`col_groups`），每块写成一行 `col` 行（`draft_col`）；横排的行另写一行（和没有列时一样）——
      效果按整个条目算一次（起止、淡入淡出、`tw`），逐行的 `rowt` 分给各行、和各自的 `box` 一行对一行（`grow` 只给横排那行）；
      横排那行的字号按它自己那几行算，每行 `col` 按它那几列原文自己的字距（`layout.col_size`，原文照原样一定放得回原列）。条目本身不拆（SRT、时间疑点不变）；
    * `fills`：样式的主色（`name_fills`，匹配器判过的名牌色），没给的样式是白字。"""
    W, H = doc["size"]
    frame_us = native_frame_us(doc)
    font = export.FONT_CN
    widths = export.ink_widths([(font, k) for k in (*layout.EM_KEYS, *layout.COL_INK_KEYS)]
                               + [(font, "\n".join(layout.width_keys(it.lines, it.kind == "block")
                                                    + (layout.scroll_keys(it.lines) if it.band else []))) for it in items])

    def size_of(it: Item) -> int:
        if it.kind == "block":
            return 0
        if it.band:
            return layout.scroll_size(it.rows[0], font, None if it.translated else it.lines[0], widths)
        if body_text(it):
            tb = it.textbox or {}
            return layout.body_size(view_rows(it, H), it.lines, font, widths, tb.get("em"), tb.get("box_w"), W, it.le)
        return layout.fit_line(it.rows, it.lines, font, widths, it.translated, W)
    # 竖排的列单独成行（只动字幕稿，条目不变，SRT 和时间疑点照旧）：列按相邻连成块、一块一行 `col` 行，横排的行另成一行
    dirs = [columns(it) for it in items]
    flat = [it if d is None else part(it, [i for i, v in enumerate(d) if not v]) if not all(d) else None for it, d in zip(items, dirs)]
    ratio = col_ratio(doc)
    groups = [col_groups(it.rows, d, ratio) if d is not None else [] for it, d in zip(items, dirs)]
    sizes = [size_of(h) if h is not None else 0 for h in flat]          # 横排那半条的字号；字号在拆分之后按半条算
    csizes = [[layout.col_size([it.rows[i] for i in g], [it.lines[i] for i in g], font, widths) for g in gs] for it, gs in zip(items, groups)]
    choice = [i for i, it in enumerate(items) if style_of(it) in ("Choice", "Offmain") and dirs[i] is None]   # 按样式选：阶段 4 按样式推种类（`KIND_OF_STYLE`），两边一致
    for i, s in zip(choice, layout.same_size([(items[i].start_us, items[i].end_us, items[i].rows[0]) for i in choice],
                                             [sizes[i] for i in choice])):
        sizes[i] = s
    stack = [stacks(it) and d is None for it, d in zip(items, dirs)]
    axes = layout.stacked_axes([(it.start_us, it.end_us, it.rows[0]) if st else None for it, st in zip(items, stack)],
                               [max((layout.line_width(font, ln, widths) * sz for ln in it.lines), default=0.0) if st else 0.0
                                for it, sz, st in zip(items, sizes, stack)], W)
    lines_out, n = [], Counter()
    for it, size, axis, d, hz, gs, csize in zip(items, sizes, axes, dirs, flat, groups, csizes):
        n[it.kind] += 1
        got = "\n".join(styled_lines(it, it.lines) or ()) if it.kind != "block" else ""
        n["styled"] += richtext.select(got, ruby=False) != richtext.plain(got)
        n["ruby"] += len(richtext.ruby_spans(got))
        tw_us, fin, fout, rowt = item_effects(it, doc, frame_us, typewriter, fade)
        n["typewriter"] += tw_us > 0
        n["fade"] += bool(fin or fout)
        if it.kind != "block":
            n[f"align_{it.align}"] += 1
        n["rowt"] += rowt is not None
        # 有逐行时刻时，底板的原文那部分也逐行起盖：grow 按整条的时长夹（一行都不打字时 tw 是 0）
        # 正文译文的原文那部分按原文整块逐行长（`fo` 的 `box` 写的是整块，`grow` 和它一行对一行），每行的早出现证据是 `block_leads`
        grow = (grow_times(replace(it, rows=src_block(it), row_leads=it.block_leads) if body_text(it) else it, doc,
                           tw_us if rowt is None else max(1, it.end_us - it.start_us))
                if it.kind != "block" else None)
        n["stacked"] += axis is not None
        reason = effect_why(it, doc, tw_us, fin, fout, typewriter) if why else None
        if d is None:
            lines_out.append(draft_line(it, size, W, H, widths, tw_us, fin, fout, reason, font, grow, rowt, axis))
            continue
        # 效果按整个条目算了一次（起止、淡入淡出、tw），逐行的 rowt 分给各行、和各自的 box 一行对一行；grow 只给横排那行
        n["col"] += 1
        if hz is not None:
            keep = [i for i, v in enumerate(d) if not v]
            lines_out.append(draft_line(hz, size, W, H, widths, tw_us, fin, fout, reason, font,
                                        segs_of(grow, keep, len(d)), segs_of(rowt, keep, len(d))))
        for g, cs in zip(gs, csize):
            lines_out.append(draft_col(part(it, g), cs, tw_us, fin, fout, reason, segs_of(rowt, g, len(d))))
    head = {"FlowOCR Script": FORMAT_VERSION, **(info or {})}
    Path(path).write_text(export.ass_doc(W, H, style_lines(font, fills), lines_out, info=head), encoding="utf-8")
    return n, widths


KEEPS = ("main", "all")
"""tracks 产物取哪些条目：`main` 主轨 + 名牌轨，`all` 全部区域轨。匹配产物没有这个选项，改按组选（`matched_visible`）。"""
MATCHED_GONE = ("keep", "layers")
"""匹配产物上去掉的选项（显示协议，owner 2026-10-07）：画哪些按匹配器声明的组和 `show` / `hide` 算，传了这两个就报错。"""


def matched_visible(document: dict, options: dict | None) -> matchedio.Visible:
    """匹配产物这次渲染的可见集合：`show` / `hide`（逗号分隔）交给 `matchedio.visible`，`MATCHED_GONE` 传了就报 `ValueError`。
    所有吃匹配产物的内置预设都过这一处（叠加、`script`、`default_srt` 经 `build_items`，`matched_srt` 直接调）。"""
    o = options or {}
    gone = [k for k in MATCHED_GONE if k in o]
    if gone:
        raise ValueError(f"匹配产物没有 {' / '.join(gone)} 选项了：画哪些改用 show / hide 按组选"
                         f"（这份产物的组：{', '.join(document['display']['groups'])}；另有 fill = 填位、all = 全部组加填位）")
    return matchedio.visible(document, o.get("show"), o.get("hide"))


def visible_note(document: dict, vis: matchedio.Visible) -> str:
    """可见集合写给人看的一句（字幕稿的 `FlowOCR Note`、渲染时的打印）：可见的组按产物声明的顺序，填位画不画。"""
    groups = [g for g in document["display"]["groups"] if g in vis.groups]
    return f"可见的组 {','.join(groups) or '（无）'}，填位{'画' if vis.fill else '不画'}"


def events_fingerprint(doc: dict) -> str:
    """tracks 的 `events[]` 的内容指纹（sha256 前 12 位）。字幕稿里的 `ev` 是 `events[]` 的下标，重跑阶段 2 会重新编号——
    以后要按 `ev` 回到产物（合并、回流），先核字幕稿记的这个指纹和手上的产物对不对得上。"""
    blob = json.dumps(doc["events"], sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()[:12]


def tracks_file(document: dict, options: dict | None) -> str:
    """matched 对应的 tracks 文件：`tracks` 选项给了就原样用；没给是 `provenance.subs`——它是 `provenance.portable()` 记的
    （用户目录下记成 `~/…`、数据根下记成相对数据根），按 `provenance.local()` 还原成本机路径再开。都没有是空串。"""
    given = (options or {}).get("tracks")
    if given:
        return str(given)
    sub = matchedio.tracks_path(document)
    return str(provenance.local(sub)) if sub else ""


def tracks_of(document: dict, options: dict | None, align: bool = True, tracks_doc: dict | None = None) -> tuple[dict, str]:
    """核取条目的选项（`build_items` 认的那些），找到这份产物的 tracks：返回 `(tracks 产物, 它的路径)`，不建条目、不写文件。
    tracks 产物就是它自己（路径是空串）；matched 读 `tracks` 选项或 `provenance.subs` 指的那份——`tracks_doc` 给了就不再读
    （`default` 预设先核一遍，读到的交给后面几份复用）。`align` 同 `build_items`：查对齐判定，matched 另查文本框画像。"""
    o = options or {}
    style = str(o.get("style", "on"))
    if style not in STYLE_MODES:
        raise ValueError(f"style 只能是 {' / '.join(STYLE_MODES)}：{style!r}")
    ruby = str(o.get("ruby", "on"))
    if ruby not in RUBY_MODES:
        raise ValueError(f"ruby 只能是 {' / '.join(RUBY_MODES)}：{ruby!r}")
    if document.get("schema") == matchedio.SCHEMA:
        matchedio.validate(document, need_overlay=True)
        matched_visible(document, o)
        matchedio.need_lang(document, str(o.get("lang", "jp")))
        tracks = tracks_file(document, o)
        if tracks_doc is None:
            if not tracks or not Path(tracks).is_file():
                raise FileNotFoundError(
                    f"找不到这份匹配产物对应的 tracks（provenance.subs = {matchedio.tracks_path(document)!r}）；"
                    f"叠加和 SRT 都要它的事件和时刻，用 options['tracks'] 指过去；只要 SRT 用 --preset matched_srt（不读 tracks）")
            tracks_doc = tracksio.load(Path(tracks))
        if align:
            need_align(tracks_doc, tracks)
            need_textbox(document)
        return tracks_doc, tracks
    bad = [k for k in ("show", "hide", "layers") if k in o]
    if bad:
        raise ValueError(f"tracks 产物没有 {' / '.join(bad)} 选项（show / hide 按匹配器声明的组选，只对匹配产物）；取哪些用 keep=main|all")
    keep = str(o.get("keep", "main"))
    if keep not in KEEPS:
        raise ValueError(f"keep 只能取 {list(KEEPS)}：{keep!r}")
    if align:
        need_align(document, str(document.get("tag") or "这份 tracks"))
    return document, ""


def stem_of(document: dict, lang: str = "jp", tracks_doc: dict | None = None, tracks: str = "") -> str:
    """阶段 3 文件名的 stem：tracks 产物是 `<tag>`，matched 是 `<tag>-<lang>`（字幕稿、最终 ASS、SRT 都从它起名，`draft_path`）。
    matched 的 tag：有 tracks 产物（`tracks_doc`，读自路径 `tracks`）就取它的 `tag`，没有 `tag` 退回那个路径的文件名
    （去 `-refined`、`-tracks`）；没有 tracks 产物（`matched_srt` 不读它）才看 `provenance.subs` 的文件名（只去 `-tracks`，没有路径是 `matched`）。"""
    if document.get("schema") != matchedio.SCHEMA:
        return str(document.get("tag") or "tracks")
    if tracks_doc is not None:
        path = tracks or matchedio.tracks_path(document)
        tag = tracks_doc.get("tag") or Path(path).stem.removesuffix("-refined").removesuffix("-tracks")
    else:
        tag = Path(matchedio.tracks_path(document) or "matched").stem.removesuffix("-tracks")
    return f"{tag}-{lang}"


def wide_of(document: dict, options: dict | None) -> bool:
    """这次取的是不是全部：tracks 看 `keep=all`，matched 看 `show` 里有没有 `all`（文件名的 `-all` 按它，`draft_path`）。"""
    o = options or {}
    if document.get("schema") == matchedio.SCHEMA:
        return "all" in matchedio.names(o.get("show"))
    return str(o.get("keep", "main")) == "all"


NAME_EXTS = (".script.ass", ".ass", ".srt")
"""`name` 选项给了这些扩展名就剥掉，剩下的是 stem（`name_stem`）。"""


def name_stem(name: str) -> str:
    """`name` 选项 → stem：`x` / `x.ass` / `x.script.ass` / `x.srt` 都是 `x`；剥完是空串（`name=.ass` 之类）报错。"""
    name = stem = str(name)
    for ext in NAME_EXTS:
        if name.lower().endswith(ext):
            stem = name[:-len(ext)]
            break
    if not stem:
        raise ValueError(f"name 剥掉扩展名后是空的：{name!r}（name 是文件名的 stem，如 name=v）")
    return stem


def out_stem(document: dict, options: dict | None, variant: str = "", tracks_doc: dict | None = None, tracks: str = "") -> str:
    """一份阶段 3 产出（字幕稿、最终 ASS、SRT）的 stem：给了 `name` 就只用它（`name_stem`，不接 `-all`、不接 `variant`）；
    没给是 `stem_of` 接上按实际取哪些（`wide_of`）的 `-all`，或者 `variant`（`dev` 的 `-dev`，替代 `-all`：`dev` 本来就取全部）。
    文件名只看内容、不看预设名：`default_main --opt keep=all` 也写 `<stem>-all.*`。"""
    o = options or {}
    if o.get("name"):
        return name_stem(o["name"])
    return stem_of(document, str(o.get("lang", "jp")), tracks_doc, tracks) + (variant or ("-all" if wide_of(document, o) else ""))


def draft_path(document: dict, output_dir, options: dict | None, variant: str = "", tracks_doc: dict | None = None) -> Path:
    """字幕稿写在哪：`<output_dir>/<out_stem>.script.ass`。`render_script` 和 `default` 预设写之前的预检都走这一处。
    matched 要 tracks 的 `tag` 起名：`tracks_doc` 没给就读一次（`tracks_of`）。"""
    tracks = ""
    if document.get("schema") == matchedio.SCHEMA:
        tracks = tracks_file(document, options)
        if tracks_doc is None:
            tracks_doc, tracks = tracks_of(document, options, align=False)
    return Path(output_dir) / f"{out_stem(document, options, variant, tracks_doc, tracks)}.script.ass"


def build_items(document: dict, options: dict | None, align: bool = True,
                marks: placeholders.Marks | None = None, tracks_doc: dict | None = None
                ) -> tuple[list[Item], dict, str, str, str]:
    """按预设的选项构造条目，不写文件：返回 `(条目, tracks 产物, 文件名的 stem（`stem_of`）, 说明, 来源)`。
    matched 译文里的占位标成 `` [`编号:值] ``；要图例、要打提示就传一个 `placeholders.Marks(document.get("fills"), lang)` 进来，用完它记着编号。`render_script` 写字幕稿、
    `default_srt` 写 SRT 都走这里，所以两者一条对一条。`align=False` 不查 `regions[].align`、也不查 matched 的文本框画像（`need_textbox`）：SRT 用不到对齐和摆行，较早的产物照样能出。

    options（字符串，`render --opt` 原样给的）：
    * tracks：`keep`（`main` 默认 / `all`）；
    * matched：`show` / `hide`（逗号分隔的组名、`fill`，`show` 另认 `all`；显示协议，`matched_visible`）、`lang`（jp 默认 / cn / en）、
      `tracks`（产它的那份 `*-tracks.json`，默认按 `provenance.subs` 找）、`style`（`on` 默认 / `off`：剧本里的粗体 / 斜体 / 下划线 /
      删除线 / 字色带不带，`STYLE_MODES`）、`ruby`（`on` 默认 / `off`：剧本里的 Ruby 写不写成标记，`RUBY_MODES`）——tracks 上没有剧本，
      这两个取值照核、不起作用。`keep` / `layers` 传了就报错。选项先过 `tracks_of`（`tracks_doc` 给了就不再读 tracks）。

    matched 的条目：可见、有 `lang` 文本的叠加条目（`project_items`），再加 OCR 原文（`ocr_items`）——
    `unmatched` 组可见时画 `matchedio.fed_rest` 给的 unmatched 事件和**可见、但没有 `lang` 文本**的条目的事件（已被画出的条目用到的除外），
    `unfed` 组可见时画 unfed 事件；正文条目原文整块借来的事件（`borrowed`，在那个条目的底板下）两组都不画。退回画的名牌（名牌层的事件、带建轨名牌标的事件）一律是 `stray_name`。"""
    o = dict(options or {})
    style, ruby = str(o.get("style", "on")), str(o.get("ruby", "on"))
    doc, tracks = tracks_of(document, o, align, tracks_doc)
    if document.get("schema") == matchedio.SCHEMA:
        vis = matched_visible(document, o)
        lang = str(o.get("lang", "jp"))
        drawn: set[int] = set()
        bare: set[int] = set()
        marks = marks if marks is not None else placeholders.Marks(document.get("fills"), lang)
        latin = None
        if lang == "en":         # 英文按字形的真实宽折行：量一次可打印 ASCII 的步进宽（`layout.latin_rel`）
            latin = layout.latin_rel(export.FONT_CN, export.ink_widths([(export.FONT_CN, "\n".join([*layout.EM_KEYS, *layout.latin_keys()]))]))
            if not latin:        # 条目上的 `le`（按拉丁字定字号、在空格处折）跟着它有没有：量不出就别悄悄按中文画
                raise RuntimeError(f"量不出叠加字体 {export.FONT_CN} 的拉丁字宽，出不了英文")
        items = project_items(document["overlay"]["items"], doc, lang, vis, marks, drawn, bare, style == "on", ruby == "on",
                              document["overlay"].get("textbox"), latin)
        unmatched, unfed = matchedio.fed_rest(document, doc)
        # 正文原文整块借来的事件在 `drawn` 里（它们在那个条目的底板下），unmatched / unfed 都不再补画
        raw = {"unmatched": [i for i in unmatched if i not in drawn] + sorted(bare - drawn), "unfed": [i for i in unfed if i not in drawn]}
        ocr = {i for g, ids in raw.items() if g in vis.groups for i in ids}
        note = f"剧本译文 {lang}，{visible_note(document, vis)}"
        if ocr:
            # 退回画 OCR 原文的名牌一律 `stray_name`：`Name` / `Title` 只给挂在台词上、认出了译名的（匹配成功的真名牌，owner 2026-11-05）。
            # 名牌层的事件不看 tracks 的 kind——那是建轨的 `nameplate` 标，匹配器认的开头行多半没有，会以 `Body` 出现；
            # 挂上但没译出的也不算：《魔裁》里多是 `19:39`、`NO DATA`、`そう。` 这类（2026-11-05 量，f1–f5 默认叠加共 124 块，也有读错的真名字 `階堂匕口`）
            heads = {i for it in document["overlay"]["items"] if it["layer"] in ("name", "title") for i in it["events"]}
            for x in ocr_items(doc, ocr, [it for it in items if it.kind == "block"]):
                if x.kind == "name" or x.events[0]["id"] in heads:
                    x.kind = matchedio.STRAY_NAME
                items.append(x)
            note += "，另画 OCR 原文：" + "、".join(f"{g} {len(ids)} 个事件" for g, ids in raw.items() if g in vis.groups)
        stem = stem_of(document, lang, doc, tracks)
        return items, doc, stem, note, f"{stem.removesuffix('-' + lang)} {matchedio.SCHEMA}"
    keep = str(o.get("keep", "main"))
    base = stem_of(doc)
    note = f"OCR 原文，{'主轨 + 名牌' if keep == 'main' else '全部区域轨'}"
    items = tracks_items(doc, keep)
    return mark_names(offmain_names(items) if keep == "all" else items), doc, base, note, f"{base} {tracksio.SCHEMA}"


OVERWRITE = contextvars.ContextVar("flowocr_script_overwrite", default=True)
"""已有的字幕稿能不能覆盖。库调用（驱动、守卫）默认能；`flowocr-render` 不给 `--force` 时设成不能：
字幕稿是人改的那一层，重跑第 3 步把改过的稿悄悄冲掉的代价太大（owner 2026-11-11）。"""


class ScriptExists(FileExistsError):
    """`OVERWRITE` 关着时要写的字幕稿已经在：一个文件都还没写。`drafts` 是已经在的稿；`commands` 是每份稿改完出成品的命令
    （阶段 4、5 各一行）。阶段 3 只知道稿在哪，给通用的 `flowocr-typeset <稿>`；叠加预设知道样子和阶段 4 的选项，接住后换上自己的
    （`presets._overlay.retype_cmd`）。"""

    def __init__(self, drafts, commands: list[list[str]] | None = None):
        self.drafts = [Path(p) for p in drafts]
        self.commands = commands or [finish_cmds(p) for p in self.drafts]
        super().__init__(str(self))

    def __str__(self) -> str:
        lines = ["字幕稿已经在（可能是改过的），不覆盖、这次一个文件都没写：", *(f"  {p}" for p in self.drafts),
                 "改过的稿要出成品，对它直接跑阶段 4、5：", *(f"  {c}" for cs in self.commands for c in cs),
                 "要从产物重出就加 --force（会冲掉稿里的改动，改过的先另存一份），或用 --outdir 写到别处"]
        return "\n".join(lines)


def finish_cmds(draft, typeset: str | None = None) -> list[str]:
    """一份字幕稿出成品的两行命令：阶段 4（`typeset`，默认通用的 `flowocr-typeset <稿>`）和阶段 5（烧阶段 4 默认写出的最终 ASS）。"""
    from flowocr.typeset.core import default_out
    draft = Path(draft)
    return [typeset or f"flowocr-typeset {subprocess.list2cmdline([str(draft)])}",
            f"flowocr-burn {subprocess.list2cmdline([str(default_out(draft))])}"]


def check_script(document: dict, options: dict | None, tracks_doc: dict | None = None) -> dict:
    """`render_script` 写文件之前会核的选项，先核一遍、不写文件：效果（`effect_modes`）、`why`、取条目的（`tracks_of`，含对齐判定和语种）。
    返回读到的 tracks 产物，交给后面的 `render_script` 复用（`default` 预设的预检）。"""
    o = options or {}
    effect_modes(o)
    if str(o.get("why", "off")) not in ("off", "on"):
        raise ValueError(f"why 只能是 off / on：{o.get('why')!r}")
    if o.get("name"):
        name_stem(str(o["name"]))                      # 剥完是空串的先报
    return tracks_of(document, o, True, tracks_doc)[0]


def render_script(document: dict, output_dir, options: dict | None, variant: str = "", tracks_doc: dict | None = None
                  ) -> tuple[Path, Counter, list[Item], dict]:
    """阶段 3 的实现：吃 tracks（叠 OCR 原文）或 matched（叠剧本译文），写一份字幕稿。

    options（字符串，`render --opt` 原样给的）：
    * `keep`（tracks）/ `show` / `hide` / `lang` / `tracks` / `style` / `ruby`（matched）：取哪些条目、带不带剧本的样式和 Ruby，见 `build_items`；
    * `why`：`on` 把效果判定的依据写进每行的 `fo`（dev 审计用）；
    * `typewriter`（off / on / dim，dim 在这里等于 on）、`fade`（off / on）：off 就不判、不写；
    * `name`：文件名的 stem（`.script.ass` / `.ass` / `.srt` 剥掉，`name_stem`），写 `<stem>.script.ass`；
      不给时是 `<tag>[-<lang>]`，取全部（tracks 的 `keep=all`、matched 的 `show` 里有 `all`）时接 `-all`，`variant`（`dev` 的 `-dev`）替代它（`draft_path`）。
    `tracks_doc`：matched 对应的 tracks 产物已经读过的（`check_script` 返回的），不再读一遍。

    字幕稿已经在、`OVERWRITE` 又关着时报 `ScriptExists`，什么都不写（叠加预设先写字幕稿，所以最终 ASS 也不动）。"""
    o = dict(options or {})
    typewriter, fade = effect_modes(o)
    why = str(o.get("why", "off"))
    if why not in ("off", "on"):
        raise ValueError(f"why 只能是 off / on：{why!r}")
    marks = placeholders.Marks(document.get("fills"), str(o.get("lang", "jp")))
    items, doc, _stem, note, source = build_items(document, o, marks=marks, tracks_doc=tracks_doc)
    out = Path(output_dir)
    p = draft_path(document, out, o, variant, doc)
    if p.exists() and not OVERWRITE.get():
        raise ScriptExists([p])
    out.mkdir(parents=True, exist_ok=True)
    info = {"FlowOCR Source": f"{source} events-sha256:{events_fingerprint(doc)}",
            "FlowOCR Code": provenance.git_head(), "FlowOCR Note": note, **marks.legend()}
    if (doc.get("provenance") or {}).get("video"):
        info["FlowOCR Video"] = doc["provenance"]["video"]          # 阶段 4 的底板取色读它（已是 portable 的写法）
    n, widths = export_script(p, items, doc, typewriter, fade, why == "on", info, name_fills(document))
    kinds = "、".join(f"{k} {n[k]}" for k in ("line", "name", "title", "plain_name", "stray_name", "choice", "offmain", "block") if n[k])
    aligns = "、".join(f"{a} {n['align_' + a]}" for a in tracksio.ALIGNS if n["align_" + a])
    styled = (f"、剧本样式 {n['styled']} 条" if n["styled"] else "") + (f"、Ruby {n['ruby']} 处" if n["ruby"] else "") \
        + (f"、称号跟名字对齐 {n['stacked']} 条" if n["stacked"] else "")
    print(f"-> {p}（字幕稿，{len(items)} 条：{kinds}；对齐 {aligns}；打字机 {n['typewriter']} 条、淡入淡出 {n['fade']} 条{styled}；{note}）")
    from flowocr.output import timing_check             # 它 import 本模块，放这里免得循环
    sus = timing_check.check(items, doc, typewriter, fade)
    n["timing_suspects"] = len(sus)
    if sus:
        # 选项照这次实际生效的给（预设会替用户加 show=all / keep=all），照抄就是同一组条目
        opts = "".join(f" --opt {subprocess.list2cmdline([f'{k}={o[k]}'])}" for k in timing_check.OPTS if k in o)
        print(f"⚠ {timing_check.report(sus, timing_check.span_hours(items), show=0).splitlines()[0]}"
              f"——逐条看：flowocr-timing-check <这份产物>{opts}")
    marks.say("字幕稿")
    return p, n, items, widths


# ---- 阶段 3 的 SRT（`default_srt`）----

SRT_STYLES = ("Body", "Extra", "Choice", "Offmain")
"""进 SRT 的条目（按字幕稿的样式）：正文。名牌、常驻 UI、阅读面板不进（owner 2026-10-05：SRT 是轻量、符合直觉的主轨 sidecar），
特殊上屏形式的台词与提示（`Special`）也不进（owner 2026-11-07），`show=all` 时也不进。
占位的编号（`placeholders.Marks`）按投影顺序分，不进 SRT 的条目也占号：这些条目里有占位时 SRT 的编号会跳号（名牌、面板同样）。
`special` 组的条目没有所选语种文本、又开着 `unmatched` 时，退回画的 OCR 原文（`build_items` 的 `bare`）是 tracks 的画法、没有组，样式是 `Body`、会进这里的 SRT；
现有文本包里这几类行日文、中文都齐（0 行缺），碰不到，所以只记在这里（`matched_srt` 那边判在可见性这一步，不退回）。"""


def srt_text(it: Item) -> list[str]:
    """一个条目在 SRT 里的正文，一行一行（SRT 的标准换行）：tracks 的条目是拼好的可见行（事件本身带的换行也拆开）；
    matched 的译文出剧本原句、按剧本自带的换行分行（叠加按文本框画像折过的行 `wrap_lines` 不用：SRT 不画在文本框里）。
    空行剔掉：SRT 按空行分块，正文里一个空行就把这条截断。SRT 是基础输出，不带剧本样式（`Item.styled` 不用，owner 2026-10-23）。"""
    raw = it.source if it.translated and it.source is not None else "\n".join(it.lines)
    return [ln.strip() for ln in raw.replace("\\N", "\n").replace("\\n", "\n").split("\n") if ln.strip()]


def srt_start_full(it: Item) -> int:
    """`start=full` 的起点：进条目的正文行（不含半截行）全字出现的最晚时刻，夹在条目里（同 `tracksio.cue_start` 的理由：
    取最早的会退回首字出现）；没有全字时刻的照首字。匹配器按时间切开的一段（`split`）也照首字：事件的全字时刻是整个事件的。"""
    if it.split:
        return it.start_us
    fulls = [e["t_full"] for e in it.events if e.get("t_full") is not None]
    return max(it.start_us, min(max(fulls), it.end_us - 1)) if fulls else it.start_us


def srt_blocks(items: list[Item], text=srt_text, start: str = "first", echo: str = "drop") -> list[tuple[int, int, list[str]]]:
    """一批条目 → SRT 的块：一个正文条目（`SRT_STYLES`）一条 cue，起止是条目的起止（`start="full"` 换成全字出现）。
    matched 的同时回显 / 记录面板回显（`matchedio.SRT_DROP_ECHOES`）默认不出：用途 2 要一句一条（owner 2026-10-06）；`echo="keep"` 放回来，叠加照画。
    只在**主那次认领确实有条目出进这份 SRT** 时才去（同 `matchedio.record_kept` 的思路）：主可能是一条没有叠加条目的 `extra`
    （事件全被主认领占了），或它不可见（显示协议，`build_items`），这时去掉回显这一句就一次都不出——去回显叠在可见性之后。
    跨句常驻的（`spans`：事件挂在这条轨的几条 cue 里）不出——没打名牌标的名牌 / 称号、轮换的横幅、日志面板这类挂一整场的行，
    在 SRT 里会成一条叠在句子上的长 cue（21 臂里 48 条、最长 89.5 s）；只对同句合并过的产物标（`tracks_items` 的 `joined`）；判据只看结构（挂在几条 cue 里），不看文本长短，
    字幕稿和叠加照画（owner 2026-10-05）。`text` 是可换的规则（`Item -> 行`），用户预设可以换成拼成一行、加说话人前缀之类。
    其余时间重叠的条目就是重叠的 cue，不合并。"""
    matchedio.echo_kept({}, echo)                    # 核取值
    shown = [(it, lines) for it in sorted(items, key=lambda x: (x.start_us, x.end_us))
             if style_of(it) in SRT_STYLES and not it.spans and (lines := text(it))]
    present = {tuple(it.claim) for it, _ in shown if it.claim}
    return [(srt_start_full(it) if start == "full" else it.start_us, it.end_us, lines) for it, lines in shown
            if matchedio.echo_kept({"echo": it.echo}, echo) or not (it.echo_of and tuple(it.echo_of) in present)]
