"""把会吃满 CPU、又不和 GPU 绑在一起的活降到"低于正常"的 CPU 优先级：只在 CPU 被争用时让路，机器空着时不影响速度。

两种降法：
* `lower()` 降本进程，之后起的子进程跟着继承（Windows 上 BelowNormal 的进程起的子进程默认也是 BelowNormal；POSIX 上 nice 值本来就继承）。
  只给整棵进程树都没有 GPU 的活在等它的步骤用：阶段 1 走 CPU 推理（解码默认仍可能走 NVDEC，但那一路很轻、瓶颈在 CPU 推理，
  没有 GPU 上的活会因为它被降而干等）、阶段 5 软件编码且不修补或修补走 CPU（整步不碰 GPU）。
* `child_kwargs()` 只降一个子进程，给 GPU 管线旁边的纯 CPU 子进程用（阶段 5 搜质量值时的无损参照、VMAF 打分、软件编码器的试压）：
  本进程要喂 GPU，降了它 GPU 会跟着干等。

**只动默认优先级的进程**：Windows 上是 Normal、POSIX 上 nice 是 0 才降；用户自己调过的（`hw prio low`、`start /low`、`nice` 起的，
或者特意调高的）一律不动，子进程跟着本进程走（Windows 上调高过的进程起的子进程默认回到 Normal，守卫以调高的优先级跑时 `t_priority` 会报错）。降不了（没权限）不报错：优先级不影响产物。"""
from __future__ import annotations

import os
import subprocess
import sys

import psutil

POSIX_NICE = 10
"""POSIX 上降到的 nice 值（0 是默认，19 最低）。"""
WIN = sys.platform == "win32"


def _is_default(p: psutil.Process) -> bool:
    try:
        return p.nice() == (psutil.NORMAL_PRIORITY_CLASS if WIN else 0)
    except psutil.Error:
        return False


def lower() -> bool:
    """降本进程（和之后起的子进程）。降了返回 True；不是默认优先级、或系统不让改时返回 False。"""
    p = psutil.Process()
    if not _is_default(p):
        return False
    try:
        p.nice(psutil.BELOW_NORMAL_PRIORITY_CLASS if WIN else POSIX_NICE)
    except psutil.Error:
        return False
    return True


def child_kwargs() -> dict:
    """只降一个子进程的 `subprocess.run` / `Popen` 参数。本进程不是默认优先级时给空：子进程跟着本进程。"""
    if not _is_default(psutil.Process()):
        return {}
    if WIN:
        return {"creationflags": subprocess.BELOW_NORMAL_PRIORITY_CLASS}
    return {"preexec_fn": lambda: os.nice(POSIX_NICE)}
