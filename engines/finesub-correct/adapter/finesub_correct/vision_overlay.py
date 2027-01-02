"""Local video sampling and opt-in OpenAI Vision support for correction.

Frame-sampling limits (v1):
- Upstream window clips (``finesub.media.ffmpeg.VIDEO_SAMPLE_FPS``) are already
  pre-sampled at ``0.25 fps`` (1 frame every 4 seconds). Because frame extraction
  reads that clip with ``-fps_mode passthrough`` and never duplicates frames,
  setting ``NONOKA_OPENAI_VIDEO_FPS`` above ``0.25`` cannot yield more distinct
  frames than the clip contains.
- ``NONOKA_OPENAI_VIDEO_MAX_FRAMES`` defaults to ``12`` frames per window
  (range ``1..64``). Longer windows whose ``duration * fps > max_frames`` are
  uniformly subsampled across the window, so their effective sampling is sparser.
- ``NONOKA_OPENAI_VIDEO_MAX_EDGE`` defaults to ``512`` px (range ``1..2048``).
"""

from __future__ import annotations

import base64
from collections.abc import Mapping, Sequence
from dataclasses import replace
from functools import wraps
import mimetypes
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from typing import Any
from urllib.parse import urlsplit

from . import bridge


_DEFAULT_FPS = 0.25
_DEFAULT_MAX_FRAMES = 12
_DEFAULT_MAX_EDGE = 512
_PROVIDER_TIER = "NONOKA_OPENAI_COMPAT"
_PROVIDER_KIND = "openai_compat"
_INSTALLED_ATTRIBUTE = "_nonoka_openai_compat_video_overlay"
_LOCAL_VISION_ONLY_MARKER = "【本机视觉辅助说明（仅参考画面，不含音频）】"
_LOCAL_VISION_ONLY_NOTICE = (
    f"{_LOCAL_VISION_ONLY_MARKER}\n"
    "本次请求附带了本窗口视频抽帧得到的若干 JPEG 静态画面，但**不含任何音轨，也无法重听音频**。\n"
    "1. 请始终以 ASR 文本、时间信息与背景资料为基础进行纠错与翻译；画面仅作为视觉辅助，"
    "用于确认角色名、游戏界面/UI 文字、对话框、屏幕字幕、专有名词写法与剧情语境。\n"
    "2. 画面文字与实际口播可能不一致：不要把仅出现在画面上、但 ASR 中没有对应语音的文字直接写成台词，"
    "也不要凭不存在的听觉证据随意改写或舍弃字幕；若画面能高把握纠正同音专有名词，可据此修正，否则保守保留 ASR 原意。"
)


def _frame_settings() -> tuple[float, int, int]:
    """Read overrides only for a request that actually carries video."""

    try:
        fps = float(os.environ.get("NONOKA_OPENAI_VIDEO_FPS", _DEFAULT_FPS))
        frames = int(os.environ.get("NONOKA_OPENAI_VIDEO_MAX_FRAMES", _DEFAULT_MAX_FRAMES))
        edge = int(os.environ.get("NONOKA_OPENAI_VIDEO_MAX_EDGE", _DEFAULT_MAX_EDGE))
    except ValueError:
        raise ValueError("NONOKA_OPENAI_VIDEO_FPS 应为数值，MAX_FRAMES 和 MAX_EDGE 应为整数") from None
    return fps, frames, edge


def _validate_settings(fps: float, max_frames: int, max_edge: int) -> None:
    # Bound both the work done by FFmpeg and the size of an in-memory request.
    if type(fps) not in (int, float) or not 0.001 <= fps <= 60:
        raise ValueError("NONOKA_OPENAI_VIDEO_FPS 必须在 0.001 到 60 之间")
    if type(max_frames) is not int or not 1 <= max_frames <= 64:
        raise ValueError("NONOKA_OPENAI_VIDEO_MAX_FRAMES 必须是 1 到 64 之间的整数")
    if type(max_edge) is not int or not 1 <= max_edge <= 2048:
        raise ValueError("NONOKA_OPENAI_VIDEO_MAX_EDGE 必须是 1 到 2048 之间的整数")


def _local_video(path: str | Path) -> Path:
    if not isinstance(path, (str, Path)) or not path:
        raise ValueError("视频文件块缺少本地路径 local_path")
    try:
        video = Path(path).resolve(strict=True)
        if video.is_file() and os.access(video, os.R_OK):
            return video
    except (OSError, RuntimeError, ValueError):
        pass
    raise ValueError("视频文件不存在或不可读")


def _run_ffmpeg(command: list[str]) -> subprocess.CompletedProcess[bytes]:
    # FFmpeg diagnostics include input paths. Never forward them to the provider or logs.
    try:
        return subprocess.run(
            command, capture_output=True, check=True, timeout=120,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError("FFmpeg 视频抽帧超时") from None
    except subprocess.CalledProcessError as exc:
        raise RuntimeError(f"FFmpeg 视频抽帧失败，退出码 {exc.returncode}") from None
    except OSError:
        raise RuntimeError("无法启动 FFmpeg，请检查可执行文件路径") from None


def _duration(input_args: list[str], diagnostics: bytes) -> float:
    """Use the input header from the first pass, or time a stream copy for unindexed clips."""

    match = re.search(rb"^\s*Duration: (\d+):(\d+):(\d+\.\d+)", diagnostics, re.MULTILINE)
    if match:
        hours, minutes, seconds = match.groups()
        return int(hours) * 3600 + int(minutes) * 60 + float(seconds)
    result = _run_ffmpeg([*input_args, "-c:v", "copy", "-progress", "pipe:1", "-f", "null", "-"])
    times = re.findall(rb"^out_time_us=(\d+)", result.stdout, re.MULTILINE)
    if not times:
        raise RuntimeError("FFmpeg 无法确定视频时长")
    return int(times[-1]) / 1_000_000


def extract_video_frames(
    video_path: str | Path,
    *,
    fps: float = _DEFAULT_FPS,
    max_frames: int = _DEFAULT_MAX_FRAMES,
    max_edge: int = _DEFAULT_MAX_EDGE,
    ffmpeg_path: str | Path | None = None,
) -> list[bytes]:
    """Sample the whole clip in order. The message converter supplies environment overrides."""

    _validate_settings(fps, max_frames, max_edge)
    video = _local_video(video_path)
    binary = str(ffmpeg_path) if ffmpeg_path else shutil.which("ffmpeg")
    if not binary:
        raise RuntimeError("找不到 FFmpeg，请指定 ffmpeg_path 或将 FFmpeg 加入 PATH")
    input_args = [
        binary, "-nostdin", "-hide_banner", "-nostats", "-protocol_whitelist", "file",
        "-i", str(video), "-map", "0:V:0", "-an", "-sn", "-dn",
    ]
    scale = f"scale='min(iw,{max_edge})':'min(ih,{max_edge})':force_original_aspect_ratio=decrease"

    # The first frame at or after each target timestamp. A pre-sampled correction
    # clip may already be at 0.25 fps, so never duplicate frames to reach a higher rate.
    def sample(rate: float, output: Path) -> subprocess.CompletedProcess[bytes]:
        filters = f"setpts=PTS-STARTPTS,select='gte(t*{rate},selected_n)',{scale}"
        return _run_ffmpeg([
            *input_args, "-vf", filters, "-fps_mode", "passthrough", "-frames:v", str(max_frames),
            "-c:v", "mjpeg", "-q:v", "5", "-pix_fmt", "yuvj420p", "-threads:v", "1",
            str(output / "%06d.jpg"),
        ])

    with TemporaryDirectory(prefix="nonoka-vision-") as directory:
        output = Path(directory)
        result = sample(fps, output)
        frames = sorted(output.glob("*.jpg"))
        if len(frames) >= max_frames and max_frames > 1:
            duration = _duration(input_args, result.stderr)
            if duration * fps > max_frames:
                # Keep the two passes separate even when the second yields fewer frames.
                output = output / "uniform"
                output.mkdir()
                sample(max_frames / duration, output)
                frames = sorted(output.glob("*.jpg"))
        try:
            images = [frame.read_bytes() for frame in frames[:max_frames]]
        except OSError:
            raise RuntimeError("无法读取 FFmpeg 生成的视频帧") from None
        if not images or not all(images):
            raise RuntimeError("FFmpeg 未生成有效的视频帧")
        return images


def _video_file(block: Any) -> Mapping[str, Any] | None:
    if not isinstance(block, Mapping) or block.get("type") != "file":
        return None
    file = block.get("file")
    if isinstance(file, Mapping) and str(file.get("format", "")).strip().lower().startswith("video/"):
        return file
    return None


def has_video_file_blocks(messages: Sequence[Mapping[str, Any]]) -> bool:
    """Check only the message shape, without consulting the environment or filesystem."""

    for message in messages:
        content = message.get("content")
        if isinstance(content, list) and any(_video_file(block) is not None for block in content):
            return True
    return False


def convert_messages_for_openai_vision(
    messages: list[dict[str, Any]], *, ffmpeg_path: str | Path | None = None
) -> list[dict[str, Any]]:
    """Expand video blocks in order without mutating the caller's messages."""

    if not has_video_file_blocks(messages):
        return messages
    fps, max_frames, max_edge = _frame_settings()
    converted = []
    for message in messages:
        role = message.get("role", "user")
        content = message.get("content", "")
        if not isinstance(role, str) or not isinstance(content, (str, list)):
            raise ValueError("视频纠错消息需要角色名称和文本或内容数组")
        if isinstance(content, list):
            parts = []
            for block in content:
                if isinstance(block, Mapping) and block.get("type") == "text":
                    if not isinstance(block.get("text"), str):
                        raise ValueError("视频纠错消息的文本块缺少有效文本")
                    parts.append({"type": "text", "text": block["text"]})
                    continue
                file = _video_file(block)
                if file is None:
                    raise ValueError("视频纠错仅支持文本和本地视频文件块")
                frames = extract_video_frames(
                    file.get("local_path", ""), fps=fps, max_frames=max_frames, max_edge=max_edge,
                    ffmpeg_path=ffmpeg_path,
                )
                for frame in frames:
                    url = "data:image/jpeg;base64," + base64.b64encode(frame).decode("ascii")
                    parts.append({"type": "image_url", "image_url": {"url": url, "detail": "low"}})
            content = parts
        # Match the transport's role/content envelope. File metadata may include
        # both the window's local_path and a separate source_video.path.
        converted.append({"role": role, "content": content})
    return converted


def _local_endpoint(base_url: Any) -> bool:
    """Accept only the HTTP loopback hosts the bridge exempts from the proxy."""

    if not isinstance(base_url, str):
        return False
    try:
        url = urlsplit(base_url)
        host, port = url.hostname, url.port
    except ValueError:
        return False
    if url.scheme not in ("http", "https") or host not in bridge.LOCAL_HOSTS.split(","):
        return False
    # Check the whole authority, including any text outside IPv6 brackets.
    authority = f"[{host}]" if host == "::1" else host
    if port is not None:
        authority += f":{port}"
    return url.netloc.lower() == authority and port != 0 and not url.query and not url.fragment


def _video_row(fact_id: str, row: Mapping[str, Any]) -> bool:
    model = row.get("api_model_id")
    return (
        row.get("supports_video") is True
        and row.get("provider_tier") == _PROVIDER_TIER
        and row.get("provider_kind") == _PROVIDER_KIND
        and isinstance(model, str) and bool(model) and model == model.strip()
        and fact_id == bridge.custom_target("openai-compat", model)
        and _local_endpoint(row.get("base_url"))
    )


def _video_target(routes: Any, target_id: str) -> Any | None:
    target = routes.targets.get(target_id)
    if target is None or target.backend != _PROVIDER_KIND or target.fact_id != target_id:
        return None
    fact = routes.target_fact(target_id)
    return fact if fact.fact_id == target_id and _video_row(target_id, vars(fact)) else None


def _window_uses_local_video(routes: Any, execution_settings: Any) -> bool:
    from finesub.llm.routing import model_routes

    if routes is None:
        routes = model_routes.default_model_routes()
    if _PROVIDER_TIER not in getattr(routes, "providers", {}):
        return False
    policy_id = getattr(execution_settings, "policy_id", "") or model_routes.DEFAULT_EXECUTION_POLICY
    policy = routes.policies.get(policy_id)
    if policy is None or _PROVIDER_KIND not in policy.allowed_backends:
        return False

    # Prefetch has the client's routes but no difficulty. Check only reachable
    # correction windows. A Gemini fallback still uploads at dispatch time.
    for difficulty in model_routes.DIFFICULTIES:
        group, _ = routes.resolve_binding(routes.active_preset_id, "correction-mm", difficulty)
        if any(_video_target(routes, target_id) is not None for target_id in group.target_ids):
            return True
    return False


def _local_video_only_route(difficulty: str) -> bool:
    """True when every reachable correction-mm target for this difficulty is local OpenAI vision."""

    from finesub.llm.routing import model_routes

    routes = model_routes.default_model_routes()
    if _PROVIDER_TIER not in getattr(routes, "providers", {}):
        return False
    group, _ = routes.resolve_binding(routes.active_preset_id, "correction-mm", difficulty)
    return bool(group.target_ids) and all(
        _video_target(routes, target_id) is not None for target_id in group.target_ids
    )


def _with_local_vision_notice(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Ensure a local vision request carries the no-audio visual-only notice in its system prompt."""

    for message in messages:
        if message.get("role") == "system":
            content = message.get("content", "")
            if isinstance(content, str) and _LOCAL_VISION_ONLY_MARKER in content:
                return messages
            if isinstance(content, list) and any(
                isinstance(block, Mapping)
                and block.get("type") == "text"
                and isinstance(block.get("text"), str)
                and _LOCAL_VISION_ONLY_MARKER in block["text"]
                for block in content
            ):
                return messages
            updated = list(messages)
            idx = updated.index(message)
            if isinstance(content, str):
                new_content: Any = f"{content.rstrip()}\n\n{_LOCAL_VISION_ONLY_NOTICE}" if content.strip() else _LOCAL_VISION_ONLY_NOTICE
            elif isinstance(content, list):
                new_content = [*content, {"type": "text", "text": _LOCAL_VISION_ONLY_NOTICE}]
            else:
                return messages
            updated[idx] = {**message, "content": new_content}
            return updated
    return messages


class _VisionMessages(list[dict[str, Any]]):
    """Only this request's converted messages bypass the shared text flattener."""


# Keep loopback traffic direct even when `api_http.client_kwargs()` pins an explicit
# HTTP proxy with `trust_env=False` (which otherwise ignores `NO_PROXY`).
_LOOPBACK_DIRECT_MOUNTS: dict[str, None] = {
    "http://localhost": None,
    "https://localhost": None,
    "http://127.0.0.1": None,
    "https://127.0.0.1": None,
    "http://[::1]": None,
    "https://[::1]": None,
}


def install_openai_compat_prompt_overlay() -> None:
    """Align correction prompts with frames-only local vision (installed after env is populated)."""

    from finesub.llm import prompt_compose

    compose_system = prompt_compose.compose_correction_system
    if getattr(compose_system, _INSTALLED_ATTRIBUTE, False):
        return
    compose_user = prompt_compose.compose_correction_user

    @wraps(compose_system)
    def local_vision_compose_system(profile: Any = None, *args: Any, **kwargs: Any) -> str:
        # When correction-mm routes exclusively to local OpenAI vision (frames only, no audio),
        # build from the text-mode prompt so no audio-relistening or audio-discard instructions
        # are emitted, then append the explicit visual-only guidance. Gemini audio+video routes
        # stay completely untouched.
        if (
            profile is not None
            and getattr(profile, "correction_media", None) == "video"
            and _local_video_only_route(getattr(profile, "difficulty", "intermediate"))
        ):
            base = compose_system(replace(profile, correction_media="text"), *args, **kwargs)
            return f"{base.rstrip()}\n\n{_LOCAL_VISION_ONLY_NOTICE}"
        if profile is None:
            return compose_system(*args, **kwargs)
        return compose_system(profile, *args, **kwargs)

    @wraps(compose_user)
    def local_vision_compose_user(profile: Any = None, *args: Any, **kwargs: Any) -> str:
        if (
            profile is not None
            and getattr(profile, "correction_media", None) == "video"
            and _local_video_only_route(getattr(profile, "difficulty", "intermediate"))
        ):
            return compose_user(replace(profile, correction_media="text"), *args, **kwargs)
        if profile is None:
            return compose_user(*args, **kwargs)
        return compose_user(profile, *args, **kwargs)

    setattr(local_vision_compose_system, _INSTALLED_ATTRIBUTE, True)
    prompt_compose.compose_correction_system = local_vision_compose_system
    prompt_compose.compose_correction_user = local_vision_compose_user
    prompts_mod = sys.modules.get("finesub.llm.prompts")
    if prompts_mod is not None:
        prompts_mod.compose_correction_system = local_vision_compose_system
        prompts_mod.compose_correction_user = local_vision_compose_user


def install_openai_compat_video_overlay() -> None:
    """Install once, resolving opt-in rows from the current run on each use."""

    from finesub import api_http
    from finesub.llm import media_upload, provider_transports
    from finesub.llm.routing import capabilities, model_catalog, model_routes

    parse = model_catalog._entry_from_table
    if getattr(parse, _INSTALLED_ATTRIBUTE, False):
        return
    client_kwargs = api_http.client_kwargs
    supports = capabilities.endpoint_supports
    upload = media_upload.window_media_ref
    flatten = provider_transports._plain_messages
    generate = provider_transports.openai_compat_generate

    @wraps(client_kwargs)
    def loopback_direct_client_kwargs() -> dict[str, Any]:
        kwargs = dict(client_kwargs())
        if kwargs.get("proxy"):
            kwargs["mounts"] = {**_LOOPBACK_DIRECT_MOUNTS, **(kwargs.get("mounts") or {})}
        return kwargs

    @wraps(parse)
    def entry_from_table(fact_id: str, raw: Mapping[str, Any], **kwargs: Any) -> Any:
        if not _video_row(fact_id, raw):
            return parse(fact_id, raw, **kwargs)
        entry = parse(fact_id, {**raw, "supports_video": False}, **kwargs)
        return replace(entry, supports_video=True)

    @wraps(supports)
    def endpoint_supports(endpoint: Any, **kwargs: Any) -> bool:
        # A video profile requests both bits in preflight. The attached clip
        # supplies frames only, so audio-only calls still need real audio support.
        if (
            kwargs.get("needs_video") and kwargs.get("needs_audio")
            and getattr(endpoint, "backend", None) == _PROVIDER_KIND
            and endpoint.provider_tier == _PROVIDER_TIER
            and endpoint.target_id == endpoint.fact_id
        ):
            fact = _video_target(model_routes.default_model_routes(), endpoint.target_id)
            if fact is not None and fact.api_model_id == endpoint.api_model_id:
                kwargs["needs_audio"] = False
        return supports(endpoint, **kwargs)

    @wraps(upload)
    def window_media_ref(path: str | Path, **kwargs: Any) -> Any:
        mime = mimetypes.guess_type(str(path))[0] or ""
        if mime.startswith("video/") and _window_uses_local_video(
            kwargs.get("routes"), kwargs.get("execution_settings")
        ):
            return media_upload.mark_agy_prepared_video(media_upload.local_media_file_ref(path))
        return upload(path, **kwargs)

    @wraps(flatten)
    def plain_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return messages if isinstance(messages, _VisionMessages) else flatten(messages)

    @wraps(generate)
    def openai_compat_generate(**kwargs: Any) -> Any:
        messages = kwargs["messages"]
        base_url = kwargs["base_url"]
        if _local_endpoint(base_url) and has_video_file_blocks(messages):
            model = kwargs["model"]
            target_id = bridge.custom_target("openai-compat", model)
            fact = _video_target(model_routes.default_model_routes(), target_id)
            if fact is not None and fact.api_model_id == model and fact.base_url == base_url.rstrip("/"):
                converted = convert_messages_for_openai_vision(messages)
                kwargs["messages"] = _VisionMessages(_with_local_vision_notice(converted))
        return generate(**kwargs)

    setattr(entry_from_table, _INSTALLED_ATTRIBUTE, True)
    api_http.client_kwargs = loopback_direct_client_kwargs
    model_catalog._entry_from_table = entry_from_table
    capabilities.endpoint_supports = endpoint_supports
    media_upload.window_media_ref = window_media_ref
    provider_transports._plain_messages = plain_messages
    provider_transports.openai_compat_generate = openai_compat_generate

    # Later imports bind the wrappers above. Avoid loading the full correction
    # pipeline before the bridge has written the run's configuration.
    client = sys.modules.get("finesub.llm.client")
    if client is not None:
        client.endpoint_supports = endpoint_supports
    run = sys.modules.get("finesub.llm.stages.correction.run")
    if run is not None:
        run.window_media_ref = window_media_ref
    if "finesub.llm.prompt_compose" in sys.modules:
        install_openai_compat_prompt_overlay()
