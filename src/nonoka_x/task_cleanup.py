"""Frees what ended tasks left on disk, without breaking the documents made from them."""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Collection, Iterator, Mapping
from urllib.parse import urlparse
from urllib.request import url2pathname

from .document_store import _read_json_when_free
from .runtime.fsops import is_directory_link, remove_tree

#: Copies of cloud subtitles, one directory per library entry.
CLOUD_DIRECTORY = "cloud"
#: A task is renamed in here before it is deleted, so a file in use leaves it whole.
TRASH_DIRECTORY = ".trash"
#: Files the history never shows (plugins, on-screen text) may still be open in their own page.
RECENT_SECONDS = 24 * 3600


def document_files(tasks: Path, documents: Path, names: Collection[str]) -> dict[Path, set[Path]]:
    """The files the cloud sync still reads for each document, by the task directory that holds them."""

    found: dict[Path, set[Path]] = {}
    for manifest_path in documents.glob("*/artifacts.json"):
        try:
            manifest = _read_json_when_free(manifest_path)
        except (ValueError, FileNotFoundError):
            continue  # The sync cannot read it either.
        entries = manifest.get("artifacts") if isinstance(manifest, Mapping) else None
        for name, item in (entries if isinstance(entries, Mapping) else {}).items():
            if name not in names or not isinstance(item, Mapping):
                continue
            path = Path(url2pathname(urlparse(str(item.get("uri") or "")).path)).resolve()
            try:
                parts = path.relative_to(tasks).parts
            except ValueError:
                continue
            depth = 2 if parts and parts[0] == CLOUD_DIRECTORY else 1
            if len(parts) > depth:
                found.setdefault(tasks.joinpath(*parts[:depth]), set()).add(path)
    return found


def _files(directory: Path) -> Iterator[Path]:
    for entry in directory.iterdir():
        if is_directory_link(entry):
            continue
        if entry.is_dir():
            yield from _files(entry)
        else:
            yield entry


def tree_bytes(directory: Path) -> int:
    total = 0
    for path in _files(directory):
        try:
            total += path.stat().st_size
        except OSError:
            continue
    return total


def slim(directory: Path, keep: Collection[Path]) -> int:
    """Delete the engines' working files below a task, not its own records or `keep`; the bytes freed."""

    freed = 0
    for child in list(directory.iterdir()):
        if is_directory_link(child) or not child.is_dir():
            continue
        for path in list(_files(child)):
            if path in keep:
                continue
            try:
                size = path.stat().st_size
                path.unlink()
            except OSError:
                continue
            freed += size
        for folder, _, _ in os.walk(child, topdown=False):
            try:
                os.rmdir(folder)
            except OSError:
                continue  # Still holds a kept file.
    return freed


def discard(tasks: Path, directory: Path) -> int:
    """Move a directory to the trash; the bytes `empty_trash` will free. OSError when it is in use."""

    size = tree_bytes(directory)
    trash = tasks / TRASH_DIRECTORY
    trash.mkdir(exist_ok=True)
    os.rename(directory, trash / f"{directory.name}-{time.time_ns()}")
    return size


def empty_trash(tasks: Path) -> None:
    try:
        remove_tree(tasks / TRASH_DIRECTORY)
    except OSError:
        pass  # The next cleanup takes what is left.


def recently_changed(path: Path) -> bool:
    try:
        return time.time() - path.stat().st_mtime < RECENT_SECONDS
    except OSError:
        return True


def outside_history(directory: Path) -> bool:
    """Whether the task is one the history list never shows (a plugin's, or the editor's on-screen text)."""

    try:
        request = _read_json_when_free(directory / "request.json")
    except (OSError, ValueError):
        return False
    return request.get("projection") == "none" or str(request.get("target") or "").startswith("screen-text")
