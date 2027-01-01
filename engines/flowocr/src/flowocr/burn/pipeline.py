"""阶段 5 的流水线：定输出规格（`Job`），按路线拼 ffmpeg 命令、跑、成功了再把 `.part` 改成正式文件名。

* 底板路线：一个 ffmpeg 进程，解码 → （缩放、换帧率）→ `subtitles` 滤镜烧叠加 ASS → 编码，音轨照拷。
* inpainting 路线：边解码边修补边编码，整片不进内存。解码、编码是两个 ffmpeg 进程（bgr24 原始帧走管道，按恒定帧率抽帧）；
  本进程里读解码管道、写编码管道各一个线程（管道读写放 GIL），主线程只修补，三者重叠，两头的队列各最多攒 `DEPTH` 帧。
  编码那头烧的是去掉底板行的叠加 ASS，音轨从源视频另开一路按同一范围取。
  YUV ↔ RGB 两头按源的色彩矩阵和范围转（`colors`），开精确舍入和全分辨率色度，输出帧标上同样的色彩信息
  （`setparams`：编码器按帧上的写，`-color_*` 输出选项会被帧上的"未指定"盖掉）。ffmpeg 默认的转换回到 YUV 时按 BT.601、舍入也粗，
  BT.709 的源整片每帧偏约 1–2 级（原神 4 帧上半幅均差 Y −1.2、V −1.7）；改了之后和不经 RGB 的底板路线一样（±0.03 级）。
* `subtitles` 滤镜参数里的盘符冒号、反斜杠、引号都要转义：把 ASS 拷进临时目录、改名 `burn.ass`，在那里跑、参数只写文件名。
* 时间轴：ASS 的时间是减过容器 start_time 的相对秒（阶段 1 的 `t_us` 那把尺）。烧字幕前把时间戳加回相对秒，烧完再减回
  输出的时间轴，画面和音轨的相对位置和源里一样（画面晚起步的照样晚）。底板路线用 ffmpeg 平移过的时间戳、先量出它把 0 放在哪儿
  （`zero_of`），inpainting 只解视频的那一路带 `-copyts` 自己减（为什么见 `seek_args`）。烧一段时 seek 落到 `start` 之后的容器
  （mpegts）上解码起点往前退（`timeaxis.seek_from`）：底板路线在输出端剪回 `start`，inpainting 在滤镜链里剪。
* 输出永远不落在源视频或 ASS 上（显式给的 `-o` 撞上就拒绝；默认输出名带 `.burn` / `.inpaint`，和源视频同名同目录时也不撞）：素材只读。
"""
from __future__ import annotations

import json
import os
import queue
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path

import numpy as np

from flowocr import timeaxis
from flowocr.burn import encode, plates
from flowocr.output import export
from flowocr.typeset import assfile, core

MP4_AUDIO = {"aac", "mp3", "opus", "ac3", "eac3", "flac", "alac"}
"""mp4 容器收得下、照拷就行的音频编码；别的（vorbis、pcm…）重编成 AAC。"""
AAC = ["-c:a", "aac", "-b:a", "192k"]
DEPTH = 4
"""inpainting：读、写两个队列各最多攒几帧（1080p 一帧 6.2 MB）。"""
PROGRESS_S = 10.0
"""inpainting：每隔这么多秒报一次进度。"""
MATRIX = {"bt709": "bt709", "smpte170m": "smpte170m", "bt470bg": "bt470", "bt2020nc": "bt2020", "bt2020c": "bt2020",
          "smpte240m": "smpte240m", "fcc": "fcc"}
"""ffprobe 的 `color_space` -> `scale` 滤镜的 `in_color_matrix` / `out_color_matrix` 写法。"""
SWS = "bicubic+accurate_rnd+full_chroma_int+full_chroma_inp"
"""inpainting 两头 YUV ↔ RGB 的 swscale 选项：精确舍入、色度按全分辨率插值。"""
KEEP_GAPS = ["-dts_delta_threshold", "1e9"]
"""不带 `-copyts` 读源的那几路（底板路线、inpainting 取音轨的一路）保住中途向前跳的时间戳缺口。mpegts 这类容器上，时间戳
往前跳超过这个秒数（ffmpeg 默认 10 s）时 ffmpeg 当成断流、把缺口压掉，断点之后的画面和音轨整段提前缺口那么长；
ASS 的时间（阶段 1 的 `t_us`，带 `-copyts` 读的）里缺口还在，字幕就整段错开（合成片：15 s 缺口，底板路线断点后的 688 帧上下屏都错）；
inpainting 的画面那一路带 `-copyts`、缺口在，取音轨的一路压掉了，音画差出缺口那么长。给到 1e9 s 等于不压，和 `-copyts` 一样；
往回跳的照旧由 ffmpeg 修（阶段 1 遇到往回跳的时间戳当场报错，出不了字幕稿）。不是这类容器时不起作用。"""


@dataclass
class Job:
    """一次烧录的输入和输出规格。`fps` 是 None 时不换帧率（按源）；`size` 和源相同时不缩放。"""
    ass: Path
    video: str
    out: Path
    start: float
    end: float
    size: tuple[int, int]
    fps: Fraction | None
    codec: str
    quality: int
    device: str = "auto"
    """auto：修补推理和编码器能上 GPU 就上；cpu：修补走 CPU EP，编码只用软件编码器。"""
    probe: dict | None = None
    notes: list[str] = field(default_factory=list)

    def note(self, s: str) -> None:
        """提示当场打出来（走 CPU、没有 libvmaf 这类事要在开跑前知道），也留在 `notes` 里。"""
        print(f"[阶段 5] {s}", flush=True)
        self.notes.append(s)


def video_of(ass: Path, given: str | None = None) -> str:
    """源视频：给了就用它，否则 ASS 的 `[Script Info]` 里阶段 3 记的 `FlowOCR Video`（阶段 4 取色读的同一个）。"""
    v = core.source_video(assfile.loads(ass.read_text(encoding="utf-8")).section("Script Info"), given)
    if not v or not Path(v).is_file():
        raise ValueError(f"找不到源视频{'：' + repr(v) if v else '：ASS 里没有 ' + core.VIDEO_KEY}，用 --video 指定")
    return v


def default_out(ass: Path, inpaint: bool) -> Path:
    """`x.ass` -> `x.burn.mp4`（inpainting 是 `x.inpaint.mp4`），和 ASS 放在一起。带 `.burn`：主轨的最终 ASS 叫 `<tag>.ass`，
    产物放在视频旁、tag 同视频名时 `x.mp4` 就是源视频；光看名字也像原片（owner 2026-12-16）。"""
    stem = ass.name[:-4] if ass.name.lower().endswith(".ass") else ass.name
    return ass.with_name(stem + (".inpaint.mp4" if inpaint else ".burn.mp4"))


def same_file(a: Path | str, b: Path | str) -> bool:
    a, b = Path(a), Path(b)
    if a.exists() and b.exists():
        return os.path.samefile(a, b)
    return os.path.normcase(a.resolve()) == os.path.normcase(b.resolve())


FIX_LINE = "给阶段 4 加 --opt plate_src=erase 重出（擦除范围只贴原文，译文底板另画、不被抹掉）"

def plan(ass: Path, video: str | None, out: Path | None, inpaint: bool, start: float | None, end: float | None,
         size: tuple[int, int] | None, fps: Fraction | None, codec: str, quality: str | None, target: float, device: str = "auto") -> Job:
    """定规格：范围默认整段，尺寸、帧率默认按源；编码器按先后挑（`device` 是 cpu 时只挑软件编码器）；质量值：给了数就用，`auto` 搜，
    不给时范围不短于 `encode.AUTO_MIN_S` 就搜、否则用编码器的保守默认值。"""
    v = video_of(ass, video)
    out = out or default_out(ass, inpaint)
    for what, p in (("源视频", v), ("叠加 ASS", ass)):
        if same_file(out, p):
            raise ValueError(f"输出 {out} 就是{what}，会把它覆盖掉：用 -o 另给一个输出")
    s = start or 0.0
    e = end if end is not None else timeaxis.duration(v)
    if not s < e < float("inf"):
        raise ValueError(f"范围不对：{s}–{e} s（视频时长读不出来时用 --end 指定）")
    size = size or encode.src_size(v)
    job = Job(ass, v, out, s, e, size, fps, "", 0, device)
    text = ass.read_text(encoding="utf-8-sig") if inpaint or ass.is_file() else ""
    if not inpaint and "erase" in plates.typeset_words(text):
        job.note("稿是按抹原文（plate_src=erase）出的，不加 --inpaint 原文不会被抹掉，译文直接叠在原文上")
    if inpaint:                                     # 稿读不出底板就早报，别等搜完质量值
        pl, _ = plates.load(text, size)
        if not pl.evs:
            job.note("稿里没有擦除标记，没有要抹的地方：输出和原样烧一样" if pl.erase
                     else "稿里没有打了标的底板，没有要抹的地方：输出和原样烧一样")
        elif not pl.erase:
            only_tr = sorted(pl.modes & {"text", "textbox"})
            both = sorted(pl.modes - {"src", "srcbox", "text", "textbox", "none"})
            if only_tr:
                job.note(f"有底板是 plate={'/'.join(only_tr)} 出的：抹的是底板实际盖着的地方，这类样式通常只盖译文底下，原文可能没抹干净；"
                         f"要抹原文就{FIX_LINE}")
            if both:
                job.note(f"有底板是 plate={'/'.join(both)} 出的：抹的是底板实际盖着的地方，这类样式通常连译文伸出原文的部分一起抹；只抹原文就{FIX_LINE}")
    name = encode.resolve(codec, device)
    want = quality == "auto" or quality is None and e - s >= encode.AUTO_MIN_S
    if want and not encode.has_vmaf():
        if quality == "auto":
            raise ValueError("--quality auto 要带 libvmaf 的 ffmpeg（`ffmpeg -filters` 里有 libvmaf）；或者用 --quality <n> 指定")
        job.note(f"ffmpeg 没带 libvmaf，搜不了质量值，用 {name} 的默认值 {encode.ENCODERS[name]['q']}")
        want = False
    if want:
        print(f"[阶段 5] 按目标 VMAF {target:g} 定 {name} 的质量值（在源视频上抽样试压）…", flush=True)
        job.probe = encode.search(v, s, e, name, target, size, fps or encode.src_fps(v))
        q = job.probe["q"]
    else:
        q = int(quality) if quality else encode.ENCODERS[name]["q"]
    job.codec, job.quality = name, q
    return job


def audio_args(video: str) -> tuple[list[str], str | None]:
    """源音轨怎么带：全部照拷；有 mp4 收不下的编码就全部重编成 AAC（返回一句提示）。没有音轨就不带。"""
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name", "-of", "json", video],
                       capture_output=True, text=True, check=True)
    codecs = [st.get("codec_name", "") for st in json.loads(r.stdout).get("streams", [])]
    if not codecs:
        return [], None
    if all(c in MP4_AUDIO for c in codecs):
        return ["-c:a", "copy"], None
    return AAC, f"源音轨是 {'、'.join(codecs)}，mp4 收不下，重编成 AAC 192k"


def colors(video: str) -> dict[str, str]:
    """源的色彩矩阵、范围、原色、传输特性（ffprobe 的写法）。没标的按播放器常见的猜法补：高 ≥ 720 当 BT.709、否则 BT.601，范围当有限（tv）。"""
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=height,color_space,color_range,color_primaries,color_transfer", "-of", "json", video],
                       capture_output=True, text=True, check=True)
    st = json.loads(r.stdout)["streams"][0]
    guess = "bt709" if int(st.get("height") or 0) >= 720 else "smpte170m"
    known = lambda k: st.get(k) not in (None, "", "unknown", "unspecified", "reserved")       # noqa: E731
    return {"space": st["color_space"] if st.get("color_space") in MATRIX else guess,
            "range": st["color_range"] if st.get("color_range") in ("tv", "pc") else "tv",
            "primaries": st["color_primaries"] if known("color_primaries") else guess,
            "trc": st["color_transfer"] if known("color_transfer") else guess}


@dataclass
class Range:
    """解码的范围（相对秒，`seek_args` 定）。整段时 `p` 是 None；烧一段时 `p` 是解码那一路 seek 到哪儿（≤ `start`，
    seek 落晚的容器上往前退过）。"""
    start: float
    end: float
    p: float | None = None

    def __bool__(self) -> bool:
        return self.p is not None

    @property
    def back(self) -> bool:
        """解码起点退到了起点之前。"""
        return self.p is not None and "%.3f" % self.p != "%.3f" % self.start


def first_frame(args: list[str], video: str, head: list[str], copyts: bool = True, audio: bool = False) -> float | None:
    """`ffmpeg [-copyts] <args> -i video`、滤镜链开头是 `head` 时解出的第一帧的时间戳（秒）；一帧都解不出来是 None。
    `audio`：音轨也一起映射（照拷，各取一包）：映射哪些流会改变不带 `-copyts` 时 ffmpeg 把时间轴的 0 放在哪儿（见 `zero_of`）。"""
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-nostdin", *(["-copyts"] if copyts else []), *args, "-i", video,
                        "-map", "0:v:0", *(["-map", "0:a?", "-c:a", "copy", "-frames:a", "1"] if audio else []),
                        "-frames:v", "1", "-vf", ",".join([*head, "showinfo"]), "-f", "null", "-"],
                       capture_output=True, text=True, errors="replace")
    m = timeaxis.PTS_TIME.search(r.stderr)
    return float(m.group(1)) if m else None


def first_sample(args: list[str], video: str, head: list[str], copyts: bool = True) -> float | None:
    """只映射音轨（全部）时解出的最早一帧音频的时间戳（秒，滤镜链开头是 `head`）；没有音轨、一帧都解不出来是 None。"""
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-nostdin", *(["-copyts"] if copyts else []), *args, "-i", video,
                        "-map", "0:a?", "-frames:a", "1", "-af", ",".join([*head, "ashowinfo"]), "-f", "null", "-"],
                       capture_output=True, text=True, errors="replace")
    ts = [float(x) for x in timeaxis.PTS_TIME.findall(r.stderr)]
    return min(ts) if ts else None


def zero_of(video: str, args: list[str], o: float, audio_only: bool = False) -> float:
    """不带 `-copyts`、输入参数是 `args`（seek 到相对秒 `o`，整段时 o 是 0）开 `video` 时，ffmpeg 时间轴的 0 在相对秒的哪儿。
    通常就是 o；mpegts 这类容器上，seek 点早于映射的流里最早的起点时（从片头解，映射的流都比容器 start_time 晚起步：
    没映射的流先起步，或只映射了晚起步的音轨），ffmpeg 把 0 挪到那个起点（日志里的 "Correcting start time"）。
    量法：同样的参数和映射带 `-copyts` 解第一帧（减 S + o）和不带时比，差不到 1 ms 当 0。`audio_only`：只映射音轨
    （inpainting 编码那头取音轨的一路），否则映射第一路视频和全部音轨（底板路线）。"""
    S = timeaxis.origin(video)
    if audio_only:
        want = first_sample(args, video, [f"asetpts=PTS-round({S + o:.6f}/TB)"])
        got = first_sample(args, video, [], copyts=False)
    else:
        want = first_frame(args, video, [timeaxis.rebase(S, o)])
        got = first_frame(args, video, [], copyts=False, audio=True)
    if want is None or got is None or abs(want - got) < 1e-3:
        return o
    return o + want - got


def seek_args(job: Job) -> Range:
    """解码的范围。时间都是相对秒：ffmpeg 的 `-ss` 本来就相对容器的 start_time（S），自己加上 S。
    不带 `-copyts` 时 ffmpeg 把时间戳平移到 seek 点（整段是 S），但 mpegts 上从片头解、映射的流都比 S 晚起步时平移到
    映射的流里最早的起点（`zero_of`）：只解视频时是视频流的起点（画面比音轨晚起步的片子上差 21 ms），视频带音轨时
    没映射的流（第二路视频、数据流）先起步也会差（合成片上 179 ms）。所以只解视频的那一路（inpainting 的解码）带 `-copyts`
    自己减；底板路线一个 ffmpeg 解视频、照拷音轨（`-copyts` 管整个进程，照拷的音轨就留在绝对时间上了），
    inpainting 编码那头取音轨的一路，都不带 `-copyts`，先量出 ffmpeg 把 0 放在了哪儿再对字幕和画面。"""
    if job.start == 0 and job.end >= timeaxis.duration(job.video):
        return Range(job.start, job.end)
    # seek 落晚（mpegts 落到起点之后的下一个关键帧；直接烧就整段往后错开、音画也错开）或一帧都解不出就往前退
    return Range(job.start, job.end, timeaxis.seek_from(job.video, job.start, 1 / float(encode.src_fps(job.video)) + 1e-3))


def out_zero(za: float, first: float) -> tuple[float, float]:
    """inpainting 成品时间轴的 0 放在相对秒的哪儿、取音轨的那一路要推后几秒。`za`：音轨那一路 ffmpeg 的 0（`zero_of`），
    `first`：第一帧画面的时刻。取两者里早的那个：以 za 为 0 时，音轨比画面晚起步的源上开头的画面落到负时间戳，
    普通 mp4 的读法按 edit list 把它们丢掉（合成片上 0.48 s、14 帧）；这时音轨推后 za − first。"""
    out = min(za, first)
    return out, za - out


def gpu_free(job: Job, inpaint: bool) -> bool:
    """这一步的整棵进程树都不碰 GPU：软件编码器，且不修补或修补走 CPU（解码一直是软解）。VideoToolbox 编码、CoreML 修补都算用 GPU。这时阶段 5 整步降优先级
    （`flowocr.priority`）；用到 GPU 时不降，免得喂 GPU 的那一路被挤慢、GPU 跟着干等。"""
    if job.codec not in encode.SOFTWARE:
        return False
    if not inpaint:
        return True
    from flowocr.burn import inpaint as ip
    return ip.backend_of(job.device)[0] == "cpu"


def burn_plate(job: Job) -> Path:
    """底板路线：一个 ffmpeg 进程把叠加 ASS 原样烧进去。返回输出文件。
    时间戳用 ffmpeg 平移过的（音轨照拷、跟着同一个平移，音画相对位置不动）：烧字幕前加回 ffmpeg 时间轴的 0 在相对秒的位置
    （`zero_of`），烧完减回去。烧一段时输入端 seek 到 `p`，在输出端剪（音轨也跟着剪）：0 落在起点之前（解码起点往前退过）
    就先 seek 到起点，再取到终点。"""
    seek = seek_args(job)
    a, note = audio_args(job.video)
    if note:
        job.note(note)
    mid = []
    if job.size != encode.src_size(job.video):
        mid.append(f"scale={job.size[0]}:{job.size[1]}")
    if job.fps is not None:
        mid.append(f"fps={job.fps}")
    inp, cut = (["-ss", "%.3f" % seek.p] if seek else []), []
    z = zero_of(job.video, inp, seek.p if seek else 0.0)
    vf = sub_filter(z, z, mid=mid)
    if seek and round(job.start - z, 3) > 0:
        cut = ["-ss", "%.3f" % (job.start - z)]
    if seek:                                        # 在输出端剪：输入端的 -t 从解出的第一帧算，画面晚起步时多带一截
        cut += ["-t", "%.3f" % (job.end - max(job.start, z))]
    src = os.path.abspath(job.video)
    t0 = time.perf_counter()
    with staged(job, job.ass.read_text(encoding="utf-8-sig")) as (td, part):
        r = subprocess.run(["ffmpeg", "-v", "error", "-stats", "-y", *KEEP_GAPS, *inp, "-i", src,
                            "-map", "0:v:0", *(["-map", "0:a?", *a] if a else []), "-vf", ",".join(vf), *cut,
                            *encode.venc(job.codec, job.quality), "-pix_fmt", "yuv420p", "-f", "mp4", str(part)], cwd=td)
        if r.returncode != 0:
            raise RuntimeError(f"ffmpeg 失败（退出码 {r.returncode}），没有写 {job.out}")
    print(f"[阶段 5] -> {job.out}（{job.codec} 质量 {job.quality}，{time.perf_counter() - t0:.1f} s）", flush=True)
    return job.out


def burn_inpaint(job: Job, preset: str = "default") -> Path:
    """inpainting 路线：逐帧按底板（跟着打字机展开）修补，再烧其余的行。返回输出文件。"""
    from flowocr.burn import inpaint
    pl, rest = plates.load(job.ass.read_text(encoding="utf-8-sig"), job.size)
    fps = job.fps or encode.src_fps(job.video)
    be, why = inpaint.backend_of(job.device)
    if why:
        job.note(f"修补走 {be}：{why}")
    cfg = inpaint.PRESETS[preset]
    sess = inpaint.session(cfg, be, "fp16" if be == "trt" else "fp32")
    if be == "coreml" and sess.get_providers()[0] != "CoreMLExecutionProvider":
        be = "cpu"                                  # 过不了防静默降级门，session() 已经在 stderr 上说了原因
    inp = inpaint.Inpainter(cfg, sess, float(fps), be)
    seek = seek_args(job)
    a, note = audio_args(job.video)
    if note:
        job.note(note)
    W, H = job.size
    c = colors(job.video)
    m = MATRIX[c["space"]]
    total = job.end - job.start
    t0 = time.perf_counter()
    procs: list[subprocess.Popen] = []
    frames, wr = None, None
    # 解码那一路只解视频，带 -copyts 自己把时间戳减成"相对秒 − 起点"（见 `seek_args`）；烧一段时剪到 [0, 长度)
    s0 = float("%.3f" % job.start) if seek else 0.0
    head = [timeaxis.rebase(timeaxis.origin(job.video), s0)]
    if seek:
        head.append(f"trim=start=0:end={job.end - job.start:.6f}")
    dargs = ["-ss", "%.3f" % seek.p, "-t", "%.3f" % (job.end - seek.p)] if seek else []
    # 原始帧走管道丢了时间戳：第一帧在起点之后几秒（lag；画面比音轨晚起步时不为 0）另解一帧量，修补按 起点 + lag + 帧号 / 帧率
    # 认时刻，编码端烧字幕前也加上（管道输入上 -itsoffset 不起作用）。音轨那一路不带 -copyts，ffmpeg 把它的 0 放在 za
    # （通常是起点，`zero_of`）；成品的 0 取 za 和第一帧画面里早的那个（`out_zero`），画面烧完挪到相对它的位置，
    # 音轨晚起步时推后：输出里音画的相对位置和源里一样，烧一段也一样
    lag = first_frame(dargs, job.video, head) or 0.0
    acut = ["-ss", "%.3f" % job.start] if seek else []
    za = zero_of(job.video, acut, s0, audio_only=True) if a else s0
    out0, delay = out_zero(za, s0 + lag)
    if seek:                                        # -t 量的是推后之后的时间戳：到终点在成品时间轴上的位置
        acut += ["-t", "%.3f" % (job.end - max(job.start, out0))]
    if delay:
        acut = ["-itsoffset", f"{delay:.6f}", *acut]
    subs = sub_filter(s0 + lag, out0, fps)
    with staged(job, "\n".join(rest) + "\n") as (td, part):
        try:
            dec = subprocess.Popen(["ffmpeg", "-v", "error", "-copyts", *dargs, "-i", os.path.abspath(job.video), "-map", "0:v:0",
                                    "-vf", ",".join([*head, f"scale={W}:{H}:in_color_matrix={m}:in_range={c['range']}:flags={SWS}",
                                                     f"fps={fps}"]),
                                    "-f", "rawvideo", "-pix_fmt", "bgr24", "-"],
                                   stdout=subprocess.PIPE)
            procs.append(dec)
            enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", *KEEP_GAPS, "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}",
                                    "-r", str(fps), "-i", "-",
                                    *([*acut, "-i", os.path.abspath(job.video)] if a else []),
                                    "-map", "0:v", *(["-map", "1:a?", *a] if a else []),
                                    "-vf", ",".join([*subs, f"scale=out_color_matrix={m}:out_range={c['range']}:flags={SWS}",
                                                     "format=yuv420p", f"setparams=colorspace={c['space']}:range={c['range']}"
                                                     f":color_primaries={c['primaries']}:color_trc={c['trc']}"]),
                                    # passthrough：整段烧、第一帧在 lag 时，不让 muxer 从 0 起补出几帧重复的第一帧
                                    "-fps_mode", "passthrough",
                                    *encode.venc(job.codec, job.quality), "-pix_fmt", "yuv420p", "-f", "mp4", str(part)],
                                   stdin=subprocess.PIPE, cwd=td)
            procs.append(enc)
            wr = Writer(enc.stdin, DEPTH)
            n, last = 0, t0
            frames = ahead(decoded(dec, W, H, s0 + lag, fps), DEPTH)
            for t, img in frames:
                wr.put(inp(img, *pl.at(t)))
                n += 1
                if time.perf_counter() - last >= PROGRESS_S:
                    last = time.perf_counter()
                    done, rate = t - job.start, (t - job.start) / (last - t0)
                    print(f"[阶段 5] {done:.0f} / {total:.0f} s（{rate:.2f} 倍速，还要约 {(total - done) / max(rate, 1e-6) / 60:.1f} 分钟）",
                          flush=True)
            wr.close()
            if enc.wait() != 0:
                raise RuntimeError(f"编码失败（ffmpeg 退出码 {enc.returncode}），没有写 {job.out}")
        except BaseException as err:
            # 先停两个 ffmpeg，.part 才删得掉，卡在管道上的读写线程也才停得下。
            for pr in procs:
                _cleanup_after(err, f"停止 ffmpeg PID {pr.pid}", lambda pr=pr: stop_ffmpeg(pr))
            if frames is not None:
                _cleanup_after(err, "停止解码读取", frames.close)
            if wr is not None:
                _cleanup_after(err, "停止编码写入", wr.abort)
            raise
    st = inp.stats
    print(f"[阶段 5] -> {job.out}（{preset} 档，{be}；{job.codec} 质量 {job.quality}；{n} 帧，{time.perf_counter() - t0:.1f} s；"
          f"推理 {st['tiles']} 窗、{st['run_s']:.1f} s，到期判静止没重补 {st['still']} 次，换行接着用 {st['carried'] + st['carried_incr']} 次（其中只补新增部分 {st['carried_incr']} 次，"
          f"拼缝不过改整块重补 {st['carry_seam_redo'] + st['carry_reveal']} 次，"
          f"接着用来的补丁到期周围没变不重补 {st['carry_still']} 次）" + (f"，{st['nan_tiles']} 窗出 NaN" + {"trt": "、用 fp32 重算", "coreml": "、用 CPU EP 重算"}.get(be, "") if st["nan_tiles"] else "") + "）",
          flush=True)
    return job.out


def stop_ffmpeg(proc: subprocess.Popen) -> None:
    """中止 ffmpeg；Windows 上的启动器可能已退出，真正的 ffmpeg 仍在跑。"""
    if proc.poll() is None:
        proc.kill()
    proc.wait()
    if os.name != "nt":
        return

    # 先停启动器，它才不能在枚举之后再起 ffmpeg。Windows 保留子进程的原父 PID，
    # Popen 还握着进程句柄，那个 PID 不会被复用。等真 ffmpeg 退出才可删 ASS 和 .part。
    import psutil
    children = [p for p in psutil.process_iter(["ppid"]) if p.info["ppid"] == proc.pid]
    for child in children:
        try:
            child.kill()
        except psutil.NoSuchProcess:
            pass
    _, alive = psutil.wait_procs(children, timeout=10)
    if alive:
        raise RuntimeError(f"ffmpeg 启动器的子进程未退出：{[p.pid for p in alive]}")


def _cleanup_after(error: BaseException, what: str, action: Callable[[], None]) -> None:
    """已在处理原错误：记录收尾失败，继续清理其余资源。"""
    try:
        action()
    except Exception as cleanup_error:
        error.add_note(f"{what}失败：{cleanup_error}")


def sub_filter(at: float, out: float, fps: Fraction | None = None, mid: list[str] | None = None) -> list[str]:
    """烧 `burn.ass` 的滤镜：进来的时间戳 0 是相对秒 `at`，先加回 `at`（ASS 的时间是原片的），烧完减去 `out`（输出时间轴的 0
    在相对秒的位置）。平移都按时间基取整成整数（setpts 对结果截尾：带小数的一加一减会把相邻两帧挤到同一个时间戳上）。
    `mid`：加回之后、烧之前的滤镜（底板路线的缩放、换帧率：fps 滤镜在相对时间轴上取帧，和阶段 1 的同一把尺）。
    `fps`：进来的时间基是 1 / fps（inpainting 的原始帧管道）时，平移前把时间基细分 1000 倍、烧完换回去：在 1 / fps
    上取整，帧格不从 0 起的源（画面晚起步 0.05 s，30 fps 合 1.5 帧）上字幕的时刻差半帧。不换成微秒：subtitles 滤镜把时刻算成
    浮点毫秒再截尾，微秒时间基上正好落在事件起点的帧（8.05 s）会算成 8049 ms、少烧一帧；细分 1000 倍和 1 / fps 上取的一样。
    带上交给 libass 的字体目录（设了 `FLOWOCR_FONTS` 是它，没设是随包的，`export.sub_filter`）。"""
    vf = ([f"setpts=PTS+round({at:.6f}/TB)"] if at else []) + [*(mid or []), export.sub_filter("burn.ass")] + \
        ([f"setpts=PTS-round({out:.6f}/TB)"] if out else [])
    return [f"settb={1 / (Fraction(fps) * 1000)}", *vf, f"settb={1 / Fraction(fps)}"] if fps and (at or out) else vf


def decoded(dec: subprocess.Popen, w: int, h: int, start: float, fps: Fraction):
    """从解码管道逐帧取：(原片里的时刻, BGR 图)，第一帧的时刻是 `start`。解码器出错退出时报错。"""
    size, n = w * h * 3, 0
    while len(buf := dec.stdout.read(size)) == size:
        yield start + float(n / Fraction(fps)), np.frombuffer(buf, np.uint8).reshape(h, w, 3)
        n += 1
    if dec.wait() != 0:
        raise RuntimeError(f"解码失败（ffmpeg 退出码 {dec.returncode}）")


_END = object()


def ahead(it, depth: int):
    """在线程里跑迭代器 it，最多攒 depth 项；迭代器里的异常转交给取的一方。
    取的一方不取了（出错、`close()`）就让线程停下：线程只在队列满时等，每 0.1 s 看一次停没停。
    卡在读解码管道上的线程要等管道关掉（调用方先结束解码进程）才停得下。"""
    q, stop = queue.Queue(depth), threading.Event()

    def put(x) -> bool:
        while not stop.is_set():
            try:
                q.put(x, timeout=0.1)
                return True
            except queue.Full:
                pass
        return False

    def run():
        try:
            for x in it:
                if not put(x):
                    return
        except BaseException as ex:         # noqa: BLE001 —— 原样转交
            put(ex)
            return
        put(_END)

    th = threading.Thread(target=run, daemon=True)
    th.start()
    try:
        while (x := q.get()) is not _END:
            if isinstance(x, BaseException):
                raise x
            yield x
    finally:
        stop.set()
        th.join(timeout=10)


class Writer(threading.Thread):
    """往编码管道写帧（在本线程里写，最多攒 depth 帧）。"""

    def __init__(self, pipe, depth: int):
        super().__init__(daemon=True)
        self.pipe, self.error = pipe, None
        self.q = queue.Queue(depth)
        self.start()

    def put(self, frame: np.ndarray) -> None:
        if self.error is not None:                          # 编码器中途退出：当场报，不把整片白修补完
            raise RuntimeError(f"编码器中途退出：{self.error}")
        self.q.put(frame)

    def run(self):
        while (f := self.q.get()) is not None:
            if self.error is None:                          # 写失败后照样取空队列，主线程不会卡在 put 上
                try:
                    self.pipe.write(f.data)
                except BaseException as ex:                 # noqa: BLE001 —— 交给主线程报
                    self.error = ex

    def abort(self) -> None:
        """出错时收摊：扔掉没写的帧、让线程退出（编码进程已经结束时写会失败，线程照样取到结束标记）。"""
        if not self.is_alive():
            return
        while True:
            try:
                self.q.get_nowait()
            except queue.Empty:
                break
        self.q.put(None)
        self.join(timeout=10)

    def close(self) -> None:
        self.q.put(None)
        self.join()
        try:
            self.pipe.close()
        except OSError as ex:
            self.error = self.error or ex
        if self.error is not None:
            raise RuntimeError(f"编码器中途退出：{self.error}")


@contextmanager
def staged(job: Job, ass_text: str):
    """临时目录里写好 `burn.ass`，给出 (目录, `.part` 路径)；块里正常走完就把 `.part` 改成正式文件名，出错、Ctrl-C 都删掉 `.part`。"""
    out = job.out.resolve()
    part = out.with_name(out.name + ".part")
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = tempfile.TemporaryDirectory(prefix="flowocr-burn-")
    td = Path(tmp.name)
    ready = False
    try:
        (td / "burn.ass").write_text(ass_text, encoding="utf-8")
        ready = True
        yield td, part
        os.replace(part, out)                       # 改名失败（目标被占用、是目录）也算失败
    except BaseException as err:
        if ready:
            _cleanup_after(err, f"删除 {part}", lambda: part.unlink(missing_ok=True))
        _cleanup_after(err, f"删除 {td}", tmp.cleanup)
        raise
    else:
        tmp.cleanup()
