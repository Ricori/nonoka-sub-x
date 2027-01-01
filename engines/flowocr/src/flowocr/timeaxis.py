"""源视频的相对时间轴：各阶段按时刻取帧、烧字幕共用的换算和 seek。

相对秒 = 文件里的时间戳 − 容器的 `format.start_time`（S）：阶段 1 的帧身份 `t_us`、阶段 2 名牌取色、阶段 4 底板取色、
阶段 5 烧录和播放器都是这把尺（素材库里几乎全是 S = 0；mkv、mpegts 录像常不是）。

* ffmpeg 的 `-ss` 本来就相对 S（它自己加上 S）；不要 `-seek_timestamp`，带了按文件里的绝对时间戳算，起点不为 0 时整体错 S。
* 时间戳带 `-copyts` 自己减（`rebase`），不让 ffmpeg 平移：mpegts 上从片头解、映射的流都比 S 晚起步时，
  ffmpeg 平移到的是映射的流里最早的起点，不是 S。
* mpegts 这类没有索引的容器 seek 会落到目标之后的下一个关键帧，目标在最后一个关键帧之后时一帧都解不出：
  `seek_from` 先解一帧看落点，落晚了就往前退。
"""
from __future__ import annotations

import functools
import json
import re
import subprocess

SEEK_BACK = 2.0
"""seek 落晚（或一帧都解不出）时往前退的起步秒数（每次加倍，最多退到 0）。"""
PTS_TIME = re.compile(r"pts_time:\s*(-?[\d.e+-]+)")


@functools.lru_cache(maxsize=16)
def origin(video: str) -> float:
    """容器的 `format.start_time`（秒，读不出当 0）：相对秒 = 文件里的时间戳 − 它（阶段 1 的 `t_us` 同一个原点）。"""
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=start_time", "-of", "json", video],
                         capture_output=True, text=True).stdout
    try:
        return float(json.loads(out)["format"]["start_time"])
    except (ValueError, KeyError, TypeError):
        return 0.0


def rebase(S: float, o: float) -> str:
    """`-copyts` 下把时间戳平移成"相对秒 − o"的滤镜（S 是容器的 start_time）。和不带 `-copyts` 时 ffmpeg 自己按 `-ss o` 平移逐位相同
    （它把 S + o 按微秒取整、换成流的时间基时四舍五入），也和 `-copyts` 下精确 seek 剪掉 `o` 之前的帧用的是同一个刻度。"""
    return f"setpts=PTS-round({S + o:.6f}/TB)"


@functools.lru_cache(maxsize=16)
def frame_step(video: str) -> float:
    """一个源帧多长（秒）：名义帧率和平均帧率里大的那个的倒数（判 seek 落没落晚的容差；取小的步长，宁可多退）。读不出当 1/60。"""
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate,avg_frame_rate",
                          "-of", "json", video], capture_output=True, text=True).stdout
    rates = []
    try:
        st = json.loads(out)["streams"][0]
        for k in ("r_frame_rate", "avg_frame_rate"):
            a, _, b = str(st.get(k, "0/0")).partition("/")
            if float(b or 1) > 0 and float(a) > 0:
                rates.append(float(a) / float(b or 1))
    except (ValueError, KeyError, IndexError, TypeError):
        pass
    return 1 / max(rates) if rates else 1 / 60


def first_at(video: str, p: float, digits: int = 3) -> float | None:
    """`-copyts -ss p` 解出的第一帧在相对时间轴上的时刻（秒）；一帧都解不出来是 None。只看视频、软解。"""
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-nostdin", "-copyts", "-ss", f"{p:.{digits}f}", "-i", video,
                        "-map", "0:v:0", "-frames:v", "1", "-vf", f"{rebase(origin(video), 0.0)},showinfo", "-f", "null", "-"],
                       capture_output=True, text=True, errors="replace")
    m = PTS_TIME.search(r.stderr)
    return float(m.group(1)) if m else None


@functools.lru_cache(maxsize=64)
def seek_from(video: str, start: float, tol: float, digits: int = 3) -> float:
    """要从相对秒 `start` 起解时，`-ss` 给多少（≤ start，按 `digits` 位小数取整）：`-ss start` 解出的第一帧不晚于 start + `tol`
    （一个源帧多一点）就是 start 本身；晚了（mpegts 落到 start 之后的下一个关键帧，实测晚 0.7–2 s），或一帧都解不出
    （start 在片尾最后一个关键帧之后），就往前退 `SEEK_BACK` 秒、每次加倍，直到落点不晚于 start 或退到 0。
    往前退了的，调用方自己剪掉 start 之前的帧。同一个源、同一个起点只量一次（试解、正式解共用）。"""
    back = 0.0
    while True:
        p = round(max(0.0, start - back), digits)
        if p == 0:
            return p
        got = first_at(video, p, digits)
        if got is not None and got <= start + tol:
            return p
        back = max(SEEK_BACK, 2 * back)


def duration(video: str) -> float:
    """视频画面在相对时间轴上的结尾（秒，减过容器的 start_time S；S = 0 时就是时长）。先看视频流（音轨比画面长时容器时长会算上音轨尾巴）：
    流记了 duration（mp4、ts）就是流的起点 + 它 − S（视频比音轨晚起步时比流时长多出起步那一截：那一截里的字幕行有画面可取）；mkv / webm 的流不记它：S = 0 时看流标签 DURATION（`时:分:秒`），
    S ≠ 0 时这个标签和容器时长都是结束的**绝对**时刻（ffmpeg 写的 mkv 实测；别的封装器口径不一），改读文件尾的包（最后一包的 pts + 时长 − S）。
    都没有用容器的，再没有当成无限长。"""
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=duration,start_time:stream_tags=DURATION:format=duration,start_time", "-of", "json", video],
                         capture_output=True, text=True).stdout
    try:
        info = json.loads(out)
    except ValueError:
        return float("inf")
    st = (info.get("streams") or [{}])[0]
    fmt = info.get("format") or {}
    num = lambda x: float(x) if x not in (None, "", "N/A") else None       # noqa: E731
    try:
        S, v0, vd = num(fmt.get("start_time")) or 0.0, num(st.get("start_time")) or 0.0, num(st.get("duration"))
    except ValueError:
        S, v0, vd = 0.0, 0.0, None
    if vd is not None:
        return round(v0 + vd - S, 6)          # ffprobe 给到 µs；不取整时 1.433333 + 30 − 1.433333 会差出 4e-15，结尾附近的取样窗口跟着挪
    if S:
        return _tail_end(video, S, num(fmt.get("duration")))
    tag = (st.get("tags") or {}).get("DURATION", "").split(":")
    for dur in (lambda: sum(float(x) * 60 ** i for i, x in enumerate(reversed(tag))), lambda: fmt["duration"]):
        try:
            return float(dur())
        except (KeyError, TypeError, ValueError):
            continue
    return float("inf")


def _tail_end(video: str, S: float, fmt_dur: float | None) -> float:
    """S ≠ 0、流没记时长：读文件尾的视频包，最后一包的 pts + 时长 − S。容器时长是长度（S + 它是结尾）还是结尾的绝对时刻（mkv）说不准，
    从两者较早的那个之前 10 s 读起（同阶段 1 的 `framesource._tail_end_sec`）；读不出来当成无限长。"""
    start = "%" if fmt_dur is None else "%.6f%%" % max(0.0, min(fmt_dur, fmt_dur + S) - 10.0)
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,duration_time",
                        "-read_intervals", start, "-of", "csv=p=0", video], capture_output=True, text=True)
    ends = []
    for line in r.stdout.split():
        f = line.strip(",").split(",")
        try:
            ends.append(float(f[0]) + (float(f[1]) if len(f) > 1 and f[1] not in ("", "N/A") else 0.0))
        except ValueError:
            continue
    return round(max(ends) - S, 6) if r.returncode == 0 and ends else float("inf")
