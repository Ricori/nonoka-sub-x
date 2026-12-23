"""A task's side tracks (旁轨): what the streamer watches along with, and what the viewers typed.

The request names files -- a work's subtitles (`kind: media`) or a chat replay
(`kind: chat`) -- with what the model is told about each; FineSub takes one
JSON file holding all of them (`finesub.llm.side_tracks.tracks`, its
`side-tracks add` command). This makes that file in the package's directory of
the task, once: a resumed task goes on with the tracks it started with, which
FineSub keeps beside the stable.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

FILENAME = "side-tracks.json"

#: The request's `correction.filler_tier` -> the engine's tier names.
FILLER_TIERS = {"keep": "保留", "standard": "标准", "lean": "精简"}


def write_side_tracks(tracks: Sequence[Mapping[str, Any]], directory: Path, *, log: Callable[[str], None]) -> Path:
    """The side-track file of these request items; the one an earlier run of the task made is used as it is.

    Raises FineSub's `SideTrackError` for a file it cannot read, before the
    transcription (`FineSubCorrection.check`).
    """

    from finesub.llm.side_tracks.tracks import KIND_CHAT, add_chat_track, add_track

    target = directory / FILENAME
    if target.is_file():
        return target
    directory.mkdir(parents=True, exist_ok=True)
    partial = directory / f".{FILENAME}.part"
    partial.unlink(missing_ok=True)
    for index, item in enumerate(tracks, start=1):
        kind = str(item.get("kind") or "")
        given = {
            "track_id": f"{kind}-{index}",
            "label": str(item["label"]),
            "language": str(item["language"]),
            "offset": float(item.get("offset") or 0.0),
        }
        if kind == KIND_CHAT:
            made, done = add_chat_track(partial, item["path"], **given)
            dropped = f"（共 {done.read} 条：{done.flooding} 条只有表情或刷屏，{done.merged} 条并入相同的，" \
                      f"{done.before_start} 条在录像开始之前）"
        else:
            made = add_track(partial, item["path"], audio=str(item["audio"]), reliability=str(item["reliability"]), **given)
            dropped = ""
        log(f"参考轨「{given['label']}」：{len(made.tracks[-1].items)} 条{dropped}")
    os.replace(partial, target)
    return target
