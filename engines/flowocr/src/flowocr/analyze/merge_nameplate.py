"""把**名牌轨**并进主轨，产出一条给匹配器用的 SRT。

来历（methodology-audit-2 报告）：input1 上四组对照里，只有"并名牌"这一组
能同时拉动两个指标——命中 5,814 → **5,880（+66）**、疑似真漏 133 → **94**，
而且**纯标点行的漏条率 97.6% → 52.4%**。owner 说的"上下文 momentum"就是这个：
名牌把"去掉标点一个字不剩"的 cue 撑成一条有边界、有判别力的条目。

主轨读 `build_tracks` 定好的那条（`kind=main`，`tracksio.main_track`），不另挑；同带碎片按主轨的种子区域比。
名牌从哪来：`build_tracks` 打好标、投影成的那条 `kind="nameplate"` 轨，
判据在 `uigate.pick_nameplates`（框位 + 相对位置 + 时长 ≥ 台词），**一个字都不看**，
所以换素材也能跑。这里只读那条轨，不另挑名牌。

两种并法：不给 `--paste` 时名牌独立成条（**别这么喂给匹配器**，见 `--paste` 的说明）；
`--paste` 把名牌贴进时间重叠最大的那条正文 cue 的首行（`attach`）。
另外默认把和主轨同一条带的碎片区域并回来（`--no-band-repair` 关）。

用法：
    python -m flowocr.analyze.merge_nameplate out/yuka-f1-sr20/f1-tracks.json \
        --out tmp/match/ours1-merged.srt
"""
from __future__ import annotations

import argparse
import json
import statistics as st
import sys
from bisect import bisect_left
from pathlib import Path

from flowocr.analyze import build_tracks as bt  # noqa: E402   （只借 git_head，别再抄一份）
from flowocr.artifacts import evalkit  # noqa: E402
from flowocr.artifacts import tracksio  # noqa: E402
from flowocr.artifacts import srtio  # noqa: E402


def by_time(cues: list[srtio.Cue]) -> list[srtio.Cue]:
    return sorted(cues, key=lambda c: (c.start, c.end))


def region_stats(d: dict) -> list[dict]:
    """把 `tracks.json` 的每个有 run 的区域压成挑主轨和同带碎片要用的几个量
    （`d["regions"]` 要先经 `tracksio.regions_with_runs`）。"""
    _, H = d["size"]
    regs = []
    for r in d["regions"]:
        runs = r["runs"]
        if not runs:
            continue
        regs.append({"i": r["index"], "label": r["label"], "n": len(runs),
                     "cy": st.median((b["box"][1] + b["box"][3]) / 2 / H for b in runs),
                     "h": st.median(b["box"][3] - b["box"][1] for b in runs),
                     "dur": r["features"]["median_dur_s"], "score": r["primary_score"]})
    return regs


def region_cues(doc: dict, r: dict) -> list[srtio.Cue]:
    """一个区域的轨在内存里投影成的 cue（`tracksio.track_cues`，建轨不写 SRT），按时间排。
    按区域号找轨，不按文件名拼或猜：2026-09-07 那次整部 input4 量错就是拼 / 猜文件名的形状。"""
    for tr in doc["tracks"]:
        if tr["kind"] == "region" and tr["region"] == r["i"]:
            return by_time(tracksio.track_cues(doc, tr))
    raise SystemExit(f"tracks.json 里没有 region{r['i']:02d} 这条轨")


def attach(main: list, names: list) -> tuple[list, int]:
    """把名牌**贴进时间重叠最大的那条正文 cue 的首行**，返回 (SRT blocks, 贴上几条)。

    贴法决定一切（speaker-name-line 报告离线量过三种）：
    "覆盖 cue 起点的最后一条" 只有 73.1% 对、"起点最近 ±1.5s" 97.2%、
    **"时间重叠最大" 99.8%**（938/940）。第一版探针用的是 73% 那种，
    结论出来是"贴了等于没贴"——那是贴错了 27%，不是名字没用。
    """
    starts = [c.start for c in names]
    blocks, tagged = [], 0
    for c in main:
        i = bisect_left(starts, c.start)
        nm, best = None, 0.0
        for j in range(max(0, i - 8), min(len(names), i + 8)):
            o = min(names[j].end, c.end) - max(names[j].start, c.start)
            if o > best:
                nm, best = names[j], o
        lines = list(c.lines)
        if nm is not None and nm.lines and nm.text("") not in c.text(""):
            lines = [nm.lines[0]] + lines
            tagged += 1
        blocks.append((int(round(c.start * 1e6)), int(round(c.end * 1e6)), lines))
    return blocks, tagged


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("tracks", help="build_tracks 产的 *-tracks.json（要带名牌轨）")
    ap.add_argument("--out", required=True, help="并好的 SRT 写到哪")
    ap.add_argument("--no-band-repair", dest="band_repair", action="store_false",
                    help="**默认开**：把和主轨同一条带的碎片也并回来（cy 差 ≤--band-dy、"
                         "字高比在 --band-h 之间、run 数 ≥--band-min-runs）。收紧 --slot-span-ratio "
                         "会把主字幕带切下来一块——f5 的 region07 里有 328 种内容字 ≥6 的真台词，"
                         "命中因此掉了 261；并回来是 2,534 → 2,835。"
                         "五部里只有 f2/f5 真有碎片可并，另外三部开不开都一样，"
                         "**所以默认开是安全的**。这个开关是留给对照实验的")
    ap.add_argument("--paste", action="store_true",
                    help="**把名牌贴进时间重叠最大的那条正文 cue 的首行**，"
                         # `%%`：argparse 对 help 串做 % 格式化，单个 `%` 会让
                         # `--help` 抛 ValueError（这一处一直是坏的，2026-09-09 修）
                         "而不是让它单独成条（`attach`，贴法 99.8%% 准）。"
                         "存在的理由（methodology-audit-3 报告）："
                         "单独成条时，只有名字的 cue 在匹配器眼里就是一条短台词，"
                         "会去抢剧本里那些含名字的行——五部实测**超额认领**"
                         "（输出里比整部剧本多出来的条目——**报警，不是已确认的错**）"
                         "从 81/138/140/68/39 "
                         "涨到 546/540/360/257/126。贴进正文则不产生新条目。"
                         "同带碎片不受影响（那是真台词，照旧独立成条）")
    ap.add_argument("--band-dy", type=float, default=0.02)
    ap.add_argument("--band-h", type=float, nargs=2, default=[0.75, 1.35])
    ap.add_argument("--band-min-runs", type=int, default=30,
                    help="同带碎片至少要有这么多 run 才并")
    a = ap.parse_args()

    tp = Path(a.tracks)
    tag = tp.name.removesuffix("-tracks.json")
    d = tracksio.load(tp)
    d["regions"] = tracksio.regions_with_runs(d)
    regs = region_stats(d)
    evalkit.require_nonzero(len(regs), "有 run 的区域")
    mt = tracksio.main_track(d)
    if mt is None:
        raise SystemExit(f"{tp} 没有主轨（provenance.main_track 为空）")
    main_r = next(r for r in regs if r["i"] == mt["seed"])
    np_track = next((t for t in d["tracks"] if t.get("kind") == "nameplate"), None)
    if np_track is None:
        raise SystemExit("这份 tracks.json 里没有名牌轨——用新版 build_tracks 重建")

    cues = by_time(tracksio.track_cues(d, mt))
    print(f"主轨（种子 region{main_r['i']:02d}，{main_r['label']}）{len(cues)} 条")

    band = []
    if a.band_repair:
        # 主轨里已经有事件的区域不再并（建轨逐条 run 已经把它的带上部分放进主轨，再并就是两遍）
        taken = {e["region"] for e in d["events"] if tracksio.in_main(e)}
        band = [r for r in regs
                if r["i"] not in taken and r["i"] != main_r["i"] and r["n"] >= a.band_min_runs
                and abs(r["cy"] - main_r["cy"]) <= a.band_dy
                and a.band_h[0] <= r["h"] / main_r["h"] <= a.band_h[1]]
        if band:
            print(f"  同带碎片 {len(band)} 个（收紧闸门切下来的那些）")

    plates = by_time(tracksio.track_cues(d, np_track))
    print(f"  名牌轨：{len(plates)} 条"
          + ("" if a.paste else "  ⚠ 没给 --paste，它们会独立成条——"
                                "**别这么喂给匹配器**（methodology-audit-3：会去抢含名字的剧本行）"))
    extra = []
    if not a.paste:
        extra, plates = plates, []
    for r in band:
        cs = region_cues(d, r)
        extra.extend(cs)   # 同带碎片是真台词，--paste 下也照旧独立成条
        print(f"  + region{r['i']:02d}（{r['label']}）{len(cs)} 条"
              f"  cy={r['cy']:.3f} 字高 {r['h']:.0f} 时长中位 {r['dur']:.1f}s")

    allc = sorted(cues + extra, key=lambda c: (c.start, c.end))
    if plates:
        plates.sort(key=lambda c: c.start)
        blocks, tagged = attach(allc, plates)
        print(f"  名牌 {len(plates)} 条按**时间重叠最大**贴进正文："
              f"{evalkit.denom(tagged, len(blocks))} 的 cue 贴上了名字"
              f"（贴法 99.8% 准，speaker-name-line 报告）")
    else:
        blocks = [(int(round(c.start * 1e6)), int(round(c.end * 1e6)), list(c.lines))
                  for c in allc]
    n = srtio.write_srt_blocks(a.out, blocks)
    # **写完自己数一遍**：这个项目在"条数口径"上栽过一次 30 小时的错
    got = srtio.count_cues(a.out)
    if got != n:
        raise SystemExit(f"写了 {n} 条但文件里数出 {got} 条——不要拿这份数据继续算")
    print(f"-> {a.out}：{len(cues)} + {len(extra)} = **{n} 条**"
          + (f"（另有 {len(plates)} 条名牌贴进了正文，不单独成条）" if plates else "")
          + f"（`grep -c -- '-->' {a.out}` 数得到同一个数）")

    # **这一级也要能追溯到是哪一版代码、哪些参数产的**（methodology-audit-3 报告）：
    # 它和 build_tracks 一样是"产出匹配器输入"的一级代码，并了哪些同带碎片要落盘，不能只在终端上闪过。
    prov = tp.parent / f"{tag}-nameplate.json"
    prov.write_text(json.dumps({
        "tool": "merge_nameplate.py", "git_head": bt.git_head(),
        "argv": sys.argv[1:], "tracks": str(tp), "out": str(a.out),
        "main_seed": main_r["i"], "main_cues": len(cues),
        "band": [{"i": r["i"], "label": r["label"], "cy": round(r["cy"], 3),
                  "h": r["h"], "dur": r["dur"], "n_runs": r["n"]} for r in band],
        "extra_cues": len(extra), "cues": n,
        "args": {k: v for k, v in sorted(vars(a).items())},
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"   版本与选区 -> {prov.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
