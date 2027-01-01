"""三个叠加预设（`default_main` / `default_all` / `dev`）的共同实现：阶段 3 写字幕稿、阶段 4 接着生成最终 ASS，两份都留下。
新的 `default`（不给 `--preset` 时）把 `default_main`、`default_all` 两份叠加和 `default_srt` 一次出齐，见 `flowocr.output.presets.default`。

| 预设 | 阶段 3（留哪些：tracks / matched） | 阶段 4（长什么样） |
| --- | --- | --- |
| `default_main` | `keep=main`：主轨 + 名牌轨 / 匹配器声明的默认可见组（显示协议） | `default`：近黑底板，不透明度 94%（α 0x0F；底板选项见 `flowocr.typeset.core.look_of`） |
| `default_all` | `keep=all`：全部区域轨 / `show=all`：全部组加填位（含 `unmatched` / `unfed` 的 OCR 原文） | `default` |
| `dev` | 同 `default_all`，另写 `why` | `dev`：底板 α 0x80、UI 黄字、非主轨浅蓝、区域号 |

options 按键分给两个阶段：`keep` `show` `hide` `why` `lang` `layers` `tracks` `style` `ruby` 给阶段 3（`flowocr.output.script.render_script`；
`layers` 只为了传过去报错：匹配产物上它和 `keep` 都已去掉，改用 `show` / `hide`），
阶段 4 的键（`flowocr.typeset.core.LOOK_OPTIONS`，底板的 `plate_*`、`flow`、`unknown` 等）给阶段 4，`typewriter` `fade` 两边都给
（阶段 3 的 off 是不判、不写，阶段 4 的 off 是不画；`typewriter=off` 时阶段 3 照原来的规矩改判淡入）。别的键报错（`check`）。
匹配产物上 `default_all` / `dev` 等于 `show=all`，用户另给的 `show` / `hide` 照样生效（`hide` 关掉 `on` 档的组或填位）。
文件名：`name` 是 stem（`.script.ass` / `.ass` / `.srt` 剥掉），写 `<stem>.script.ass` 和 `<stem>.ass`；不给时是 `<tag>[-<lang>]`，
取全部时接 `-all`、`dev` 接 `-dev`（`script.draft_path`）。
阶段 3 量好的字宽直接交给阶段 4，不再起一遍 ffmpeg。返回 `[最终 ASS, 字幕稿]`（`dev_tools/preview.py`、`scriptmatch --ass`、`render --burn` 靠这个顺序和后缀）。
"""
from __future__ import annotations

import contextvars
import subprocess
from pathlib import Path

from flowocr.artifacts import matchedio
from flowocr.output import script
from flowocr.typeset import core

PRESETS = {"default_main": ("main", "off", "default", ""), "default_all": ("all", "off", "default", ""), "dev": ("all", "on", "dev", "-dev")}
"""预设 → (保留范围, why, 阶段 4 的样子, 文件名的 variant)。保留范围 `all` 在 tracks 上是 `keep=all`、在 matched 上是 `show=all`。"""
STAGE3 = ("keep", "show", "hide", "why", "lang", "layers", "tracks", "style", "ruby", "typewriter", "fade")
STAGE4 = core.LOOK_OPTIONS
KEYS = (*STAGE3, *STAGE4, "name")
"""叠加预设认的全部选项，别的键报错（`check`）。"""

BURN_PLATE = contextvars.ContextVar("flowocr_burn_plate", default=None)
"""`flowocr-render --burn inpaint|hq` 替用户带上的 `plate_src`（`erase`）；None 是不带。用户自己给了 `plate_src` / `plate` 时不带。
三个叠加预设的入口读它、显式交给 `render`；新 `default` 只交给主轨那份（all 那份照常带底板，单独拿去看仍盖得住原文）。"""


def split(document: dict, options: dict | None, preset: str, plate: str | None = None) -> tuple[dict, dict, str, str]:
    """选项 → (阶段 3 的, 阶段 4 的, 阶段 4 的样子, 文件名的 variant)。不认识的键报错，不写文件。"""
    o = dict(options or {})
    bad = sorted(set(o) - set(KEYS))
    if bad:
        raise ValueError(f"{preset} 不认识的选项：{bad}（认的：{list(KEYS)}）")
    span, why, look, variant = PRESETS[preset]
    o3 = {"why": why, **{k: v for k, v in o.items() if k in STAGE3}}
    if "name" in o:
        o3["name"] = o["name"]
    if document.get("schema") == matchedio.SCHEMA:
        if span == "all":
            o3["show"] = ",".join(dict.fromkeys(["all", *matchedio.names(o3.get("show"))]))
    else:
        o3.setdefault("keep", span)
    o4 = {k: v for k, v in o.items() if k in STAGE4}
    if plate and "plate" not in o4 and "plate_src" not in o4:
        o4["plate_src"] = plate
    return o3, o4, look, variant


def check(document: dict, options: dict | None, preset: str, plate: str | None = None, tracks_doc: dict | None = None
          ) -> tuple[dict, dict, str, str, dict]:
    """写文件之前能核的都核掉：选项（`split`）、阶段 4 的样子与取值（`core.look_of`）、阶段 3 的选项、对齐判定与语种（`script.check_script`）。
    返回 `split` 的四样加上读到的 tracks 产物（matched 的；交给 `render` 复用）。"""
    o3, o4, look, variant = split(document, options, preset, plate)
    core.look_of(look, o4)
    return o3, o4, look, variant, script.check_script(document, o3, tracks_doc)


def retype_cmd(draft, look: str, o4: dict) -> str:
    """改过的字幕稿出最终 ASS 的命令（阶段 4）：带上这份的样子（`dev` 是 `--preset dev`）和用户给过的阶段 4 选项（`o4`，
    不含 `--burn` 替带的 `plate_src`：那是连跑阶段 5 时的事）。"""
    args = ["flowocr-typeset", str(draft), *(["--preset", look] if look != "default" else [])]
    for k, v in o4.items():
        args += ["--opt", f"{k}={v}"]
    return subprocess.list2cmdline(args)


def finish_cmds(draft, look: str, o4: dict) -> list[str]:
    """一份字幕稿出成品的阶段 4、5 两行命令（`script.finish_cmds`，阶段 4 那行换成 `retype_cmd`）。"""
    return script.finish_cmds(draft, retype_cmd(draft, look, o4))


def render(document: dict, output_dir, options: dict | None, preset: str, plate: str | None = None,
           tracks_doc: dict | None = None) -> list[Path]:
    """`plate`：替用户带上的 `plate_src`（`BURN_PLATE`，由入口读了显式交过来）；`tracks_doc`：读过的 tracks 产物（新 `default` 预检时读的）。"""
    o3, o4, look, variant, tracks_doc = check(document, options, preset, plate, tracks_doc)
    try:
        draft, _n, _items, widths = script.render_script(document, output_dir, o3, variant, tracks_doc)
    except script.ScriptExists as ex:
        given = {k: v for k, v in (options or {}).items() if k in STAGE4}     # 命令里只带用户给过的，不带 `plate` 替带的
        raise script.ScriptExists(ex.drafts, [finish_cmds(p, look, given) for p in ex.drafts]) from None
    final, _ts = core.typeset_file(draft, None, look, o4, widths=widths)
    return [final, draft]
