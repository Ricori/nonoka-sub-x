"""内置预设 `default_main`：只留主轨的叠加字幕（新 `default` 一次出齐的三份之一；2026-12-16 之前它就叫 `default`，是生产默认）。

* tracks 产物：主轨（和导出的主轨 SRT 同一个行集，常驻 UI 按主轨自己的判定剔掉）+ 名牌轨；
* matched 产物：匹配器声明的默认可见组（`always` + `on` 档，填位按 `display.fill`；显示协议，`--opt show=` / `hide=` 增减）——
  认领上的剧本行不论在不在主轨（默认喂法全部区域轨都喂，多出来的正是主轨外的台词）；
* 样式：底板 `rows`、近黑、α 0x0F；对齐按 `regions[].align`（matched 正文 / extra 按文本框画像的），效果检出即开。

写两份：字幕稿 `<tag>[-<lang>].script.ass`（阶段 3，能在 Aegisub 里编辑）和最终的 `<tag>[-<lang>].ass`（阶段 4）；
`--opt keep=all`（matched 的 `show` 里有 `all`）时是 `…-all.*`，文件名只看取了哪些。选项和实现见 `flowocr.output.presets._overlay`。
"""
from __future__ import annotations

from pathlib import Path

from flowocr.artifacts import matchedio, tracksio
from flowocr.output.presets import _overlay

ACCEPTS = (tracksio.SCHEMA, matchedio.SCHEMA)


def render(document: dict, output_dir, options: dict | None = None) -> list[Path]:
    return _overlay.render(document, output_dir, options, "default_main", _overlay.BURN_PLATE.get())
