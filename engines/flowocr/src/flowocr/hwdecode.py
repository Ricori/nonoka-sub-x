"""硬解按平台映射（mac-accel 计划的 D4）：`--hwaccel` 认哪些值、`auto` 解析成哪个、每种硬解在 ffmpeg 里怎么写。
阶段 1 取帧（`flowocr.extract.framesource`）和阶段 4 底板取色（`flowocr.typeset.platecolor`，只用 NVDEC，见它的 `HWACCEL`）共用这一份。

* **`auto` 只按平台解析、不探硬件**：Apple silicon（macOS 且 arm64）-> `videotoolbox`，其余 -> `cuda`。
  素材 / 机器上开不开得了照旧由开跑前的试解判（`framesource.hwaccel_blocker`、`platecolor.hw_works`），开不了退回软解。
* **config 记解析后的值**（`ocr_args.resolve` 在记 config 之前调 `resolve`）：Windows / Linux 上 `auto` 和显式 `cuda` 是同一组生效参数，
  加 `auto` 之前的现成 obs 照旧复用；Mac 上 `auto` 和显式 `videotoolbox` 同理。
* Apple silicon 上显式给 `cuda` 在解析参数时报错：那里不会有 NVDEC，不该落到"试解失败、退回软解"再打一句误导的原因。
* 解码面上缩放的滤镜不吃 `trunc(iw*r/2)*2` 这种表达式（`scale_cuda`、`scale_vt` 都是），宽高由调用方算好传进来。
* 下载到内存一律 `hwdownload,format=nv12`：8-bit 4:2:0 的解码面就是 nv12；10-bit 的面（p010）在这里失败，由试解兜住退回软解。

只用标准库：守卫和不装推理库的解释器都能导入。
"""
from __future__ import annotations

import platform
from dataclasses import dataclass


@dataclass(frozen=True)
class HwDecode:
    """一种硬解在 ffmpeg 里的写法。"""
    output_format: str
    """`-hwaccel_output_format`：解出来的帧留在解码面上（选帧、缩放都在下载之前做）。"""
    scaler: str
    """解码面上缩放的滤镜。和 CPU 的 `scale`（swscale）不是同一套，缩出来的画面不逐字节相同；`scale_vt` 不改尺寸也重采样色度。"""

DECODERS = {
    "cuda": HwDecode(output_format="cuda", scaler="scale_cuda"),                   # NVDEC（Windows / Linux）
    "videotoolbox": HwDecode(output_format="videotoolbox_vld", scaler="scale_vt"),  # Apple silicon
}
AUTO = "auto"
CHOICES = (AUTO, "", *DECODERS)
"""`--hwaccel` 认的值：空串 = 纯软解。"""


def apple_silicon() -> bool:
    """macOS 且 arm64。Rosetta 下的 x86_64 解释器报 x86_64、不算（Intel Mac 和 Rosetta 不在适配范围）。"""
    return platform.system() == "Darwin" and platform.machine() == "arm64"


def platform_default() -> str:
    """`auto` 在这台机器上解析成哪个硬解。"""
    return "videotoolbox" if apple_silicon() else "cuda"


def resolve(value: str) -> str:
    """`--hwaccel` 的请求值 -> 生效值（幂等）。`auto` 按平台解析；Apple silicon 上给 `cuda` 抛 ValueError。"""
    if value == AUTO:
        return platform_default()
    if value not in CHOICES:
        raise ValueError(f"--hwaccel 只认 {', '.join(repr(c) for c in CHOICES)}，给的是 {value!r}")
    if value == "cuda" and apple_silicon():
        raise ValueError("--hwaccel cuda 在 Apple silicon 上用不了（没有 NVDEC）：用 videotoolbox（或 auto），软解给空串")
    return value


def input_args(name: str) -> list[str]:
    """`-i` 之前那段：解码走 `name`、帧留在解码面上。"""
    return ["-hwaccel", name, "-hwaccel_output_format", _of(name).output_format]


def scale_filter(name: str, w: int, h: int) -> str:
    """解码面上缩到 `w`×`h` 的滤镜（之后再 `hwdownload`）。"""
    return f"{_of(name).scaler}={w}:{h}"


def _of(name: str) -> HwDecode:
    try:
        return DECODERS[name]
    except KeyError:
        raise ValueError(f"不认识的硬解 {name!r}（认 {', '.join(DECODERS)}；`auto` 要先经 hwdecode.resolve 解析）") from None
