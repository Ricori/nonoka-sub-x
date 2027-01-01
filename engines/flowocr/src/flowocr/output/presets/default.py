"""内置预设 `default`（**生产默认**，owner 2026-12-16；`render` 不给 `--preset` 时就是它）：一次出齐三份，用户不用先知道有哪些预设。

| 份 | 等于 | 写出（stem = `<tag>[-<lang>]`，matched 带语种） |
| --- | --- | --- |
| 主轨的叠加 | `default_main` | 最终 ASS `<stem>.ass`、字幕稿 `<stem>.script.ass` |
| 全部轨的叠加（含常驻 UI 和主轨外的字） | `default_all` | `<stem>-all.ass`、`<stem>-all.script.ass` |
| 主轨的 SRT | `default_srt` | `<stem>.srt` |

* 选项按各份认的分：两份叠加拿 `_overlay.KEYS`（阶段 3、阶段 4 的键和 `name`），SRT 拿 `default_srt.OPTIONS`（`start` / `echo` 只给它）；
  三份都不认的键在写任何文件之前报错。`name` 是 stem：主轨两份和 SRT 用它，全部轨那份接 `-all`。
* 给了 tracks 的 `keep=X`：等同于 `--preset default_X`，只出那一份叠加、不出 SRT；matched 产物上 `keep` 照旧报错。
  matched 的 `show` 里有 `all`：只出 `default_all` 那一份（不然主轨那份内容是全部、名字却是 `<stem>`）。
  tracks 没有主轨（`provenance.main_track` 为空）：只出 `default_all` 那一份，没有主轨 SRT（暂按建议执行）。
  只出一份时先核完选项再打印说明；SRT 专属的 `start` / `echo` 剔掉、打印一句不起作用，不报错（批处理统一带着它们时不中断）。
* 写之前先核完（选项、阶段 4 的样子与取值、`start` / `echo`、对齐判定与语种）；`flowocr-render` 不给 `--force` 时（`script.OVERWRITE` 关着）
  两份字幕稿任一已在就整个拒绝、一个文件都不写（`script.ScriptExists`，列出每份已在的稿出成品的命令）。最终 ASS 和 SRT 照旧直接覆盖。
* `--burn inpaint|hq` 替用户带的 `plate_src=erase`（`_overlay.BURN_PLATE`）只给主轨那份，烧的也是它；全部轨那份照常带底板。

返回 `[主轨最终 ASS, 主轨字幕稿, 全部轨最终 ASS, 全部轨字幕稿, SRT]`（`render --burn` 烧第一个）；只出一份叠加时照单个预设的 `[最终 ASS, 字幕稿]`。
"""
from __future__ import annotations

from pathlib import Path

from flowocr.artifacts import matchedio, tracksio
from flowocr.output import script
from flowocr.output.presets import _overlay, default_srt

ACCEPTS = (tracksio.SCHEMA, matchedio.SCHEMA)
KEYS = tuple(dict.fromkeys((*_overlay.KEYS, *default_srt.OPTIONS)))
"""认的全部选项：两份叠加认的加 SRT 认的。"""


def single(document: dict, options: dict) -> tuple[str, str] | None:
    """只出一份叠加时是哪个预设和打印的说明：tracks 给了 `keep`（matched 上 `keep` 报错）、matched 的 `show` 里有 `all`、
    或 tracks 没有主轨；否则 None。"""
    matched = document.get("schema") == matchedio.SCHEMA
    if "keep" in options:
        if matched:
            script.matched_visible(document, options)          # 报 keep 已去掉
        keep = str(options["keep"])
        if keep not in script.KEEPS:
            raise ValueError(f"keep 只能取 {list(script.KEEPS)}：{keep!r}")
        return f"default_{keep}", f"给了 keep={keep}：等同于 --preset default_{keep}，只出这一份叠加、不出 SRT"
    if matched and "all" in matchedio.names(options.get("show")):
        return "default_all", f"给了 show={options['show']}：等同于 --preset default_all，只出这一份叠加、不出 SRT"
    if not matched and tracksio.main_track(document) is None:
        return "default_all", "这份产物没有主轨：只出全部轨的叠加（没有主轨 SRT）"
    return None


def render(document: dict, output_dir, options: dict | None = None) -> list[Path]:
    o = dict(options or {})
    plate = _overlay.BURN_PLATE.get()
    bad = sorted(set(o) - set(KEYS))
    if bad:
        raise ValueError(f"default 不认识的选项：{bad}（两份叠加认 {list(_overlay.KEYS)}，SRT 认 {list(default_srt.OPTIONS)}）")
    if one := single(document, o):
        # 只出一份叠加：SRT 专属的键（start / echo）不起作用，剔掉、不报错——批处理统一带着它们时，没有主轨的产物不该中断
        srt_only = sorted(k for k in o if k not in _overlay.KEYS)
        ov = {k: v for k, v in o.items() if k in _overlay.KEYS}
        *_, tdoc = _overlay.check(document, ov, one[0], plate)          # 先核完再说"只出这一份"
        print(one[1])
        if srt_only:
            print(f"这次不出 SRT，{' / '.join(srt_only)} 不起作用")
        return _overlay.render(document, output_dir, ov, one[0], plate, tdoc)
    ov = {k: v for k, v in o.items() if k in _overlay.KEYS}
    ov_all = {**ov, "name": script.name_stem(ov["name"]) + "-all"} if ov.get("name") else ov
    srt = {k: v for k, v in o.items() if k in default_srt.OPTIONS}
    out = Path(output_dir)
    # 写之前先核完：选项、样子、start / echo、对齐判定与语种；matched 的 tracks 只读这一次，交给后面三份
    o3m, _o4m, lookm, varm, tdoc = _overlay.check(document, ov, "default_main", plate)
    o3a, o4a, looka, vara, _ = _overlay.check(document, ov_all, "default_all", None, tdoc)
    default_srt.check(srt)
    # 出成品的命令只带用户给过的阶段 4 选项：全部轨那份的 o4a 就是（主轨那份的 o4m 可能带着 --burn 替带的 plate_src）
    drafts = [(script.draft_path(document, out, o3m, varm, tdoc), lookm, o4a),
              (script.draft_path(document, out, o3a, vara, tdoc), looka, o4a)]
    there = [d for d in drafts if d[0].exists()]
    if there and not script.OVERWRITE.get():
        raise script.ScriptExists([p for p, _, _ in there], [_overlay.finish_cmds(p, lk, o4) for p, lk, o4 in there])
    main = _overlay.render(document, out, ov, "default_main", plate, tdoc)
    wide = _overlay.render(document, out, ov_all, "default_all", None, tdoc)
    sub = default_srt.render(document, out, srt, tdoc)
    print(guide(main, wide, sub[0], tdoc, out, drafts))
    return [*main, *wide, *sub]


def guide(main: list[Path], wide: list[Path], srt: Path, tracks_doc: dict, out: Path, drafts: list) -> str:
    """跑完的说明：每个文件是什么、交付用哪份，改了哪份字幕稿就对哪份跑的阶段 4、5 命令。"""
    lines = ["新默认一次出齐了三份（只要其中一份就给 --preset default_main / default_all / default_srt）：",
             f"  主轨的叠加    {main[0].name}（成品，配原视频看、烧录用这份）、{main[1].name}（字幕稿，可在 Aegisub 里改）",
             f"  全部轨的叠加  {wide[0].name}、{wide[1].name}（另含常驻 UI 和主轨外的字）",
             f"  主轨的 SRT    {srt.name}（交付用这份）"]
    mt = tracksio.main_track(tracks_doc) if (tracks_doc.get("provenance") or {}).get("main_track") else None
    if mt and mt.get("srt") and (out / mt["srt"]).is_file():
        lines.append(f"  同目录的 {mt['srt']} 是阶段 2 的分析投影，不是交付物")
    lines.append("改了哪份字幕稿，就对那份跑阶段 4、5：")
    lines += [f"  {c}" for p, lk, o4 in drafts for c in _overlay.finish_cmds(p, lk, o4)]
    return "\n".join(lines)
