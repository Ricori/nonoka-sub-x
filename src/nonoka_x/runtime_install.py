"""Installing the prebuilt layers for the runtime page (WP-E3).

There is no venv, no uv and no package download any more (plan 4.2 items 14, 19): the Python
environment, the models and the tools each come as one layer, installed by
`nonoka_x.runtime.layers.LayerManager`. What is left here is what the runtime page's install targets
mean in layers, and the one check that has to happen before the Python layer is downloaded (the
system's VC++ runtime, `msvc_runtime`, worded as before).
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
import sys

from nonoka_x.msvc_runtime import msvc_runtime_problem

#: The order layers are installed in when a target needs several: the tools are small and serve the
#: cloud engines as well, so they come first; the models last.
INSTALL_ORDER = ("tools", "python", "models", "models-moss", "models-joint", "screen-text", "readings")

#: What each install target of the runtime page needs, in layers. Every tool is in the one tool layer
#: (4.2 item 14), so installing any tool installs them all.
TARGET_LAYERS: dict[str, tuple[str, ...]] = {
    "media": ("tools",),
    "runtime": ("tools", "python"),
    "models": ("models",),
    "models-moss": ("models-moss",),
    "models-joint": ("models-joint",),
    "screen-text": ("screen-text",),
    "readings": ("readings",),
    "optional-models": ("models",),
    "all": ("tools", "python", "models"),
    "repair": INSTALL_ORDER,
    # yt-dlp is installed on its own (`TARGET_TOOLS`), not with the tool layer.
    "yt-dlp": (),
    "tokcount": ("tools",),
    "aria2c": ("tools",),
    "node": ("tools",),
    "pot-provider": ("tools",),
    "video-tools": ("tools",),
}

#: The standalone tools (`runtime.standalone_tools`) each target installs after its layers. The base
#: targets bring yt-dlp along, as the tool layer used to; `repair` only checks the ones installed.
TARGET_TOOLS: dict[str, tuple[str, ...]] = {
    "media": ("yt-dlp",),
    "runtime": ("yt-dlp",),
    "all": ("yt-dlp",),
    "repair": ("yt-dlp",),
    "yt-dlp": ("yt-dlp",),
    "video-tools": ("yt-dlp",),
}


def layers_for(target: str) -> tuple[str, ...]:
    return TARGET_LAYERS[target]


def tools_for(target: str) -> tuple[str, ...]:
    return TARGET_TOOLS.get(target, ())


def ordered(layers: Iterable[str]) -> tuple[str, ...]:
    wanted = set(layers)
    return tuple(layer for layer in INSTALL_ORDER if layer in wanted)


def vc_runtime_problem(layers: Iterable[str], *, platform: str | None = None,
                       problem: Callable[..., str | None] | None = None) -> str | None:
    """Why the Python layer would not load here, checked before it is downloaded; None when it would.

    torch's `c10.dll` needs the system's VC++ 2015-2022 runtime, which neither the wheels nor the
    interpreter carry (plan 4.5 item 31). The words are `msvc_runtime`'s, unchanged.
    """

    if not set(layers) & {"python", "screen-text"}:
        return None
    return (problem or msvc_runtime_problem)(platform=platform or sys.platform)


__all__ = ["INSTALL_ORDER", "TARGET_LAYERS", "TARGET_TOOLS", "layers_for", "ordered", "tools_for",
           "vc_runtime_problem"]
