"""Offline checks for the correction package's opt-in local video transport."""

from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, nullcontext
from copy import deepcopy
from dataclasses import replace
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from finesub_correct import bridge, vision_overlay as vision


ROOT = Path(__file__).resolve().parents[1]
VIDEO_ENV = {
    "NONOKA_OPENAI_VIDEO_FPS": "0.5",
    "NONOKA_OPENAI_VIDEO_MAX_FRAMES": "2",
    "NONOKA_OPENAI_VIDEO_MAX_EDGE": "96",
}
MODEL = "local-vision"
TARGET = bridge.custom_target("openai-compat", MODEL)
GROUP = "correction-mm"
JPEG_PREFIX = "data:image/jpeg;base64,"
# A 2x2 black JPEG. Insert a one-byte JPEG comment after APP0 to identify each frame.
JPEG = base64.b64decode(
    "/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgH"
    "BwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAACAEB"
    "AAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEI"
    "AAIAAgMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ/AB//Z"
)


def frame(number):
    return JPEG[:20] + b"\xff\xfe\x00\x03" + bytes([number]) + JPEG[20:]


def clip(root, name="window.mp4"):
    path = root / name
    path.write_bytes(b"synthetic window")
    return path


def video(path):
    return {"type": "file", "file": {"format": "video/mp4", "local_path": str(path)}}


def text(value):
    return {"type": "text", "text": value}


def image_bytes(block):
    assert block["type"] == "image_url"
    image = block["image_url"]
    assert image["detail"] == "low" and image["url"].startswith(JPEG_PREFIX)
    return base64.b64decode(image["url"][len(JPEG_PREFIX):], validate=True)


class FakeFFmpeg:
    """Exercise real argument building, directory traversal and cleanup, including partial failures."""

    def __init__(self, root, monkeypatch):
        self.samples = []
        self.outputs = []
        self.diagnostics = b"Duration: 00:00:04.00"
        self.progress = b""
        self.failure = None
        self.directories = []
        self.which = Mock(return_value="ffmpeg-from-path")
        monkeypatch.setattr(vision, "shutil", SimpleNamespace(which=self.which))
        monkeypatch.setattr(vision, "TemporaryDirectory", partial(TemporaryDirectory, dir=root))
        monkeypatch.setattr(vision, "subprocess", SimpleNamespace(
            run=self.run, TimeoutExpired=subprocess.TimeoutExpired, CalledProcessError=subprocess.CalledProcessError,
        ))

    def run(self, command, *, capture_output, check, timeout, creationflags):
        assert capture_output and check and timeout == 120
        if "-progress" in command:
            assert command[command.index("-c:v") + 1] == "copy"
            return subprocess.CompletedProcess(command, 0, stdout=self.progress)
        self.samples.append(command)
        pattern = Path(command[-1])
        self.directories.append(pattern.parent)
        frames = self.outputs.pop(0) if self.outputs else [frame(1), frame(2)]
        # Deliberately create the last frame first.
        for index, data in reversed(list(enumerate(frames, 1))):
            pattern.with_name(pattern.name % index).write_bytes(data)
        if self.failure:
            raise self.failure
        return subprocess.CompletedProcess(command, 0, stderr=self.diagnostics)

    def assert_clean(self):
        assert self.directories and all(not directory.exists() for directory in self.directories)


@pytest.fixture
def ffmpeg(tmp_path, monkeypatch):
    for name in VIDEO_ENV:
        monkeypatch.delenv(name, raising=False)
    return FakeFFmpeg(tmp_path, monkeypatch)


def check_sample(command, path, *, rate, limit, edge):
    def option(name):
        return command[command.index(name) + 1]

    assert option("-i") == str(path.resolve())
    assert option("-protocol_whitelist") == "file"
    assert option("-c:v") == "mjpeg" and option("-fps_mode") == "passthrough"
    assert option("-frames:v") == str(limit)
    assert f"gte(t*{rate},selected_n)" in option("-vf")
    assert f"scale='min(iw,{edge})':'min(ih,{edge})':force_original_aspect_ratio=decrease" in option("-vf")


@pytest.mark.parametrize("indexed", [True, False])
def test_long_clip_samples_the_whole_duration_in_order(tmp_path, ffmpeg, indexed):
    path = clip(tmp_path)
    ffmpeg.diagnostics = b"  Duration: 00:01:20.00" if indexed else b"Duration: N/A"
    ffmpeg.progress = b"out_time_us=1000000\nout_time_us=80000000\n" if not indexed else b""
    expected = [frame(i) for i in range(0, 77, 7)]
    ffmpeg.outputs = [[frame(i) for i in range(12)], expected]
    assert vision.extract_video_frames(path) == expected
    first, second = ffmpeg.samples
    ffmpeg.which.assert_called_once_with("ffmpeg")
    assert first[0] == second[0] == "ffmpeg-from-path"
    check_sample(first, path, rate=0.25, limit=12, edge=512)
    check_sample(second, path, rate=12 / 80, limit=12, edge=512)
    ffmpeg.assert_clean()


@pytest.mark.parametrize(("limit", "count"), [(12, 1), (1, 3)])
def test_short_clip_never_pads_or_exceeds_the_limit(tmp_path, ffmpeg, limit, count):
    path = clip(tmp_path)
    ffmpeg.outputs = [[frame(i) for i in range(count)]]
    assert vision.extract_video_frames(path, max_frames=limit, ffmpeg_path="chosen") == [frame(0)]
    command, = ffmpeg.samples
    assert command[0] == "chosen"
    ffmpeg.which.assert_not_called()
    ffmpeg.assert_clean()


@pytest.mark.parametrize(("name", "value"), [
    ("FPS", "nan"), ("FPS", "inf"), ("FPS", "0.0009"), ("FPS", "61"), ("FPS", "bad"),
    ("MAX_FRAMES", "0"), ("MAX_FRAMES", "65"), ("MAX_FRAMES", "1.5"),
    ("MAX_EDGE", "-1"), ("MAX_EDGE", "2049"), ("MAX_EDGE", "wide"),
])
def test_invalid_overrides_fail_before_sampling(tmp_path, monkeypatch, ffmpeg, name, value):
    monkeypatch.setenv("NONOKA_OPENAI_VIDEO_" + name, value)
    with pytest.raises(ValueError, match="NONOKA_OPENAI_VIDEO_"):
        vision.convert_messages_for_openai_vision([{"content": [video(clip(tmp_path))]}])
    assert not ffmpeg.samples


def test_unreadable_or_missing_clip_and_missing_binary(tmp_path, monkeypatch, ffmpeg):
    path = clip(tmp_path)
    with monkeypatch.context() as patch:
        patch.setattr(vision, "os", SimpleNamespace(access=lambda *_: False, R_OK=os.R_OK))
        for bad in ("", tmp_path, tmp_path / "missing.mp4", path):
            with pytest.raises(ValueError, match="本地路径|不可读"):
                vision.extract_video_frames(bad)
    ffmpeg.which.assert_not_called()
    ffmpeg.which.return_value = None
    with pytest.raises(RuntimeError, match="找不到 FFmpeg"):
        vision.extract_video_frames(path)
    assert not ffmpeg.samples


def test_unknown_duration_cleans_the_first_pass(tmp_path, ffmpeg):
    ffmpeg.diagnostics = b"Duration: N/A"
    ffmpeg.progress = b"out_time_us=N/A\n"
    with pytest.raises(RuntimeError, match="无法确定视频时长"):
        vision.extract_video_frames(clip(tmp_path), max_frames=2)
    ffmpeg.assert_clean()


@pytest.mark.parametrize(("failure", "message"), [
    (subprocess.CalledProcessError(7, "window.mp4", stderr=b"window.mp4"), "退出码 7"),
    (subprocess.TimeoutExpired("window.mp4", 120), "超时"),
    (OSError("window.mp4"), "无法启动"),
    (None, "未生成有效"),
])
def test_partial_output_is_cleaned_and_diagnostics_are_private(tmp_path, ffmpeg, failure, message):
    ffmpeg.failure = failure
    ffmpeg.outputs = [[frame(0), b""]]
    with pytest.raises(RuntimeError, match=message) as error:
        vision.extract_video_frames(clip(tmp_path))
    assert "window.mp4" not in str(error.value)
    ffmpeg.assert_clean()


def test_without_video_does_not_even_read_the_settings(monkeypatch):
    monkeypatch.setattr(vision, "_frame_settings", Mock(side_effect=AssertionError("read settings")))
    for content in ("hello", [text("hello")], [{"type": "file", "file": {"format": "audio/wav"}}]):
        messages = [{"role": "user", "content": content}]
        assert not vision.has_video_file_blocks(messages)
        assert vision.convert_messages_for_openai_vision(messages) is messages


def test_expand_each_video_in_place_with_its_own_budget(tmp_path, monkeypatch, ffmpeg):
    for name, value in VIDEO_ENV.items():
        monkeypatch.setenv(name, value)
    first, second = clip(tmp_path), clip(tmp_path, "next.mp4")
    ffmpeg.outputs = [[frame(1), frame(2), frame(3)], [frame(4), frame(5), frame(6)]]
    messages = [
        {"role": "system", "content": "rules"},
        {"role": "user", "content": [text("a"), video(first), text("b"), video(second), text("c")]},
        {"role": "assistant", "content": [text("reply")]},
    ]
    before = deepcopy(messages)
    assert vision.has_video_file_blocks(messages)
    result = vision.convert_messages_for_openai_vision(messages, ffmpeg_path="chosen")
    assert messages == before
    assert len(result) == 3 and result[0] == before[0] and result[2] == before[2]
    assert result[1]["role"] == "user"
    a, one, two, b, four, five, c = result[1]["content"]
    assert [a, b, c] == [text("a"), text("b"), text("c")]
    assert list(map(image_bytes, (one, two, four, five))) == [frame(i) for i in (1, 2, 4, 5)]
    for command, path in zip(ffmpeg.samples, (first, second), strict=True):
        assert command[0] == "chosen"
        check_sample(command, path, rate=0.5, limit=2, edge=96)
    ffmpeg.assert_clean()


def test_reject_mixed_files_instead_of_dropping_them(tmp_path, ffmpeg):
    blocks = [video(clip(tmp_path)), {"type": "file", "file": {"format": "audio/wav"}}]
    with pytest.raises(ValueError, match="仅支持文本和本地视频"):
        vision.convert_messages_for_openai_vision([{"role": "user", "content": blocks}])
    ffmpeg.assert_clean()


@pytest.mark.parametrize("package_id", ["finesub-correct", "finesub-transcribe", "finesub-knowledge", "flowocr"])
def test_only_correction_inherits_exact_video_variables(tmp_path, package_id):
    from nonoka_x import engine_host

    package = engine_host.discover(ROOT / "engines")[package_id]
    expected = VIDEO_ENV if package_id == "finesub-correct" else {}
    for platform in ("win32", "darwin", "linux"):
        names = engine_host.system_names(package.kind, platform)
        assert {name for name in names if name.startswith("NONOKA_OPENAI_VIDEO_")} == set(expected)

    context = {"paths": {"package_data": str(tmp_path), "run": str(tmp_path / "run")}}
    sandbox = (engine_host.SandboxTemp(engine_host.sandbox_root(context))
               if package.kind in ("transcription", "ocr") else nullcontext())
    with sandbox as active:
        for parent in ({}, {**VIDEO_ENV, "NONOKA_OPENAI_VIDEO_UNKNOWN": "ignore"}):
            env = engine_host.package_environment(package, context, parent, sandbox=active)
            assert {k: v for k, v in env.items() if k.startswith("NONOKA_OPENAI_VIDEO_")} == (
                expected if parent else {}
            )


# apply_context installs process-wide policies. Only the child imports the correction pipeline,
# with the package's own bootstrap and import roots, and a fresh directory for each launch.
def apply(root, run="run", *, target="", **overrides):
    from finesub_correct import __main__ as main

    row = {
        "provider_tier": "NONOKA_OPENAI_COMPAT", "provider_kind": "openai_compat",
        "api_model_id": MODEL, "key_env": "OPENAI_COMPAT_API_KEY",
        "base_url": "http://127.0.0.1:9/v1", "max_input_tokens": 256_000,
        "supports_video": True, "supports_audio": False, "supports_native_search": False,
        **overrides,
    }
    model = {"provider": "openai-compat", "model": MODEL}
    context = {
        "paths": {"package_data": str(root / "data"), "run": str(root / run)},
        "secrets": {"OPENAI_COMPAT_API_KEY": "fake", "GEMINI_FREE": "fake"},
        "llm": {
            "endpoints": [{**model, "target": target, "row": {k: v for k, v in row.items() if v is not None}}],
            "pins": [{**model, "group": GROUP, "kind": "http"}],
        },
    }
    main.apply_context(context, None)
    from finesub.llm.routing.model_routes import default_model_routes

    return default_model_routes()


def binding(routes):
    group, _ = routes.resolve_binding(routes.active_preset_id, GROUP, "intermediate")
    return group.target_ids


def installation(root, _patch, *, early):
    from finesub_correct import __main__ as main, reasoning_effort
    from finesub.llm import media_upload, provider_transports
    from finesub.llm.routing import capabilities, model_catalog

    if early:
        from finesub.llm import client
        from finesub.llm.stages.correction import run

        assert client.endpoint_supports is capabilities.endpoint_supports
        assert run.window_media_ref is media_upload.window_media_ref
    else:
        assert "finesub.llm.client" not in sys.modules
        assert "finesub.llm.stages.correction.run" not in sys.modules

    def hooks():
        return (model_catalog._entry_from_table, capabilities.endpoint_supports, media_upload.window_media_ref,
                provider_transports._plain_messages, provider_transports.openai_compat_generate)

    original = hooks()
    routes = apply(root)
    if not early:
        assert "finesub.llm.client" not in sys.modules
        assert "finesub.llm.stages.correction.run" not in sys.modules
    from finesub.llm import client
    from finesub.llm.stages.correction import run

    installed = hooks()
    assert all(before is not after for before, after in zip(original, installed, strict=True))
    for _ in range(2):
        vision.install_openai_compat_video_overlay()
        reasoning_effort.install_reasoning_effort_policy()
        assert hooks() == installed
        assert client.endpoint_supports is capabilities.endpoint_supports
        assert run.window_media_ref is media_upload.window_media_ref
    assert TARGET not in {fact["fact_id"] for fact in main.PACKAGED["catalog"]["gemini"]}
    assert binding(routes) == (TARGET,)
    fact = routes.target_fact(TARGET)
    assert fact.supports_video is True and fact.supports_audio is False


def catalog(root, _patch):
    from finesub.llm.routing import capabilities
    from finesub.llm.routing.profiles import resolve_profile

    profile = resolve_profile(media="video", retrieval="none")
    for index, url in enumerate(("https://localhost/v1", "http://[::1]:8000/v1", "http://127.0.0.1:9/v1")):
        routes = apply(root, f"local-{index}", base_url=url)
        assert binding(routes) == (TARGET,)
        fact = routes.target_fact(TARGET)
        assert fact.base_url == url and fact.supports_video is True
    capabilities.validate_profile_capabilities(profile)

    # Same model and URL in a different run. Do not clear any caches on behalf of apply_context.
    for flag in (False, None):
        routes = apply(root, f"disabled-{flag}", supports_video=flag)
        assert binding(routes) == (TARGET,)
        assert routes.target_fact(TARGET).supports_video is False
        with pytest.raises(capabilities.CapabilityUnavailableError):
            capabilities.validate_profile_capabilities(profile)

    invalid = [
        ({"target": bridge.custom_target("openai-compat", "other")}, "supports_video = true"),
        ({"provider_tier": "OTHER"}, "supports_video = true"),
        ({"provider_kind": "anthropic"}, "supports_video = true"),
        ({"base_url": "https://remote.invalid/v1"}, "supports_video = true"),
        ({"base_url": "http://localhost.invalid/v1"}, "supports_video = true"),
        ({"base_url": "http://[::1].invalid/v1"}, "supports_video = true"),
        ({"base_url": "ftp://127.0.0.1/v1"}, "supports_video = true"),
        ({"supports_video": 1}, "supports_video must be bool"),
        ({"supports_video": "true"}, "supports_video must be bool"),
        ({"supports_audio": True}, "supports_audio = true"),
        ({"max_input_tokens": 0}, "max_input_tokens must be positive"),
    ]
    for index, (fields, error) in enumerate(invalid):
        with pytest.raises(ValueError, match=error):
            apply(root, f"invalid-{index}", **fields)


def role_client(routes, policy="api-only"):
    from finesub.llm.client import RoleClient
    from finesub.llm.rate_limit import ModelRateLimiter
    from finesub.llm.routing.model_router import ModelRouter

    return closing(RoleClient(router=ModelRouter(routes, policy_id=policy),
                              rate_limiter=ModelRateLimiter(enabled=False), max_retries=0))


def preflight(root, _patch):
    routes = apply(root)
    from finesub.llm.routing import capabilities
    from finesub.llm.routing.config import LLMRole
    from finesub.llm.routing.profiles import resolve_profile

    profile = resolve_profile(media="video", retrieval="none")
    requirement = capabilities.required_chains(profile)[0]
    assert requirement.needs_audio and requirement.needs_video
    assert [ep.target_id for ep in requirement.endpoints] == [TARGET]
    capabilities.validate_profile_capabilities(profile)
    with pytest.raises(capabilities.CapabilityUnavailableError):
        capabilities.validate_profile_capabilities(resolve_profile(media="audio", retrieval="none"))
    with pytest.raises(capabilities.CapabilityUnavailableError, match="native"):
        capabilities.validate_profile_capabilities(resolve_profile(media="video", retrieval="native"))

    with role_client(routes) as client:
        ensure = partial(client.ensure_eligible_target, LLMRole.AUDIO_MULTIMODAL, task_group=GROUP,
                         difficulty=profile.difficulty, needs_audio=True)
        ensure(needs_video=True)
        with pytest.raises(RuntimeError, match="requires audio"):
            ensure(needs_video=False)
        with pytest.raises(RuntimeError, match="requires .*native_search"):
            ensure(needs_video=True, native_search=True)


def uploads(monkeypatch):
    from finesub.llm import client, media_upload

    def uploaded(path, **kwargs):
        return replace(media_upload.local_media_file_ref(path), file_id="files/fixture")

    prefetch, dispatch = Mock(side_effect=uploaded), Mock(side_effect=uploaded)
    monkeypatch.setattr(media_upload, "upload_gemini_file", prefetch)
    monkeypatch.setattr(client, "upload_gemini_file", dispatch)
    return prefetch, dispatch


def window(client, path, cancel):
    from finesub.llm.stages.correction import run

    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(run.window_media_ref, path, routes=client.router.routes,
                           execution_settings=client.execution_settings, cancel=cancel).result(timeout=10)


def complete(client, ref):
    from finesub.llm.routing.config import LLMRole
    from finesub_correct.token_counter import heuristic_token_counting

    with heuristic_token_counting():
        return client.complete(
            LLMRole.AUDIO_MULTIMODAL, [{"role": "user", "content": "字幕"}],
            task_group=GROUP, difficulty="intermediate", file_ref=ref, max_tokens=100, thinking_level="medium",
        )


def prefetch_and_dispatch(root, monkeypatch):
    routes = apply(root)
    from finesub.llm import llm_runtime, media_upload
    from finesub.llm.routing.model_routes import load_model_routes

    gemini = "gemini-free-3_6-flash"
    gemini_only = load_model_routes(user_config={"preferred_targets": {GROUP: gemini}})
    assert TARGET in gemini_only.targets and binding(gemini_only) == (gemini,)
    prefetch, dispatch = uploads(monkeypatch)
    path, audio, cancel = clip(root), clip(root, "window.wav"), threading.Event()
    for catalog, policy, file in ((gemini_only, "api-only", path),
                                  (routes, "agent-only", path),
                                  (routes, "api-only", audio)):
        with role_client(catalog, policy) as client:
            assert window(client, file, cancel).file_id == "files/fixture"
        prefetch.assert_called_once_with(file, cancel=cancel)
        prefetch.reset_mock()
        dispatch.assert_not_called()

    # Gemini is first, but the reachable local alternative defers upload until dispatch.
    mixed = load_model_routes(user_config={
        "model_groups": {"mixed": {"targets": [gemini, TARGET]}},
        "preferred_targets": {GROUP: "mixed"},
    })
    assert binding(mixed) == (gemini, TARGET)
    chat = Mock(return_value={"choices": [{"message": {"content": "ok"}}]})
    monkeypatch.setattr(llm_runtime, "chat_complete", chat)
    with role_client(mixed) as client:
        ref = window(client, path, cancel)
        assert ref.local_path == str(path.resolve()) and not ref.file_id
        prefetch.assert_not_called()
        dispatch.assert_not_called()
        result = complete(client, media_upload.with_media_duration(ref, 4))
    assert result.backend == "gemini_rest" and result.target_id == gemini
    prefetch.assert_not_called()
    dispatch.assert_called_once_with(ref.local_path, api_key="fake")
    chat.assert_called_once()
    assert chat.call_args.args[0][-1]["content"][-1]["file"]["file_id"] == "files/fixture"


SSE = (
    'data: {"choices":[{"delta":{"content":"校"}}]}\n\n'
    'data: {"choices":[{"delta":{"content":"正"},"finish_reason":"stop"}]}\n\n'
    'data: {"choices":[],"usage":{"prompt_tokens":17,"completion_tokens":5,'
    '"prompt_cache_hit_tokens":7,"reasoning_tokens":2}}\n\n'
    'data: [DONE]\n\n'
)


@contextmanager
def endpoint(respond=None):
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((self.path, body))
            reply = respond(self.path, body) if respond else None
            status, response = reply or (200, SSE)
            payload = response.encode()
            self.send_response(status)
            self.send_header("Content-Type", "text/event-stream" if status == 200 else "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1", seen
        finally:
            server.shutdown()
            thread.join()


def generate(url, messages, *, model=MODEL, level="medium", search=None):
    from finesub.llm import provider_transports
    from finesub.llm.http import StreamProgress

    return provider_transports.openai_compat_generate(
        base_url=url, model=model, api_key="fake", messages=messages, max_tokens=100, thinking_level=level,
        timeout=10, progress=StreamProgress(), search_request=search,
    )


def check_video_request(request, root):
    path, body = request
    assert path == "/v1/chat/completions"
    assert body["model"] == MODEL and body["stream"] is True
    assert body["stream_options"]["include_usage"] is True
    user = body["messages"][-1]
    assert user["role"] == "user"
    caption, first, second = user["content"]
    assert caption == text("字幕")
    assert [image_bytes(first), image_bytes(second)] == [frame(1), frame(2)]
    wire = json.dumps(body, ensure_ascii=False)
    for forbidden in ("local_path", "source_video", "filename", "file_id", '"file"', "window.mp4",
                      "original.mkv", root.name):
        assert forbidden not in wire


def reasoning_retry(root, monkeypatch, *, status):
    def refuse(path, body):
        if (path == "/v1/chat/completions" and body["model"] == MODEL
                and body.get("reasoning_effort") == "medium"):
            return status, '{"error":"unsupported reasoning_effort"}'

    with endpoint(refuse) as (url, seen):
        routes = apply(root, base_url=url)
        from finesub.llm import media_upload
        from finesub.llm.client import extract_token_distribution

        path = clip(root)
        prefetch, dispatch = uploads(monkeypatch)
        ffmpeg = FakeFFmpeg(root, monkeypatch)
        with role_client(routes) as client:
            local = window(client, path, threading.Event())
            assert local.is_video and local.agy_prepared and not local.file_id
            assert local.local_path == str(path.resolve())
            ref = media_upload.with_source_video(media_upload.with_media_duration(local, 4),
                                                 clip(root, "original.mkv"), 12.5)
            assert ref.source_video
            result = complete(client, ref)
            assert len(seen) == 2
            assert complete(client, ref).content == "校正"
        prefetch.assert_not_called()
        dispatch.assert_not_called()
        assert result.target_id == TARGET and result.backend == "openai_compat"
        assert result.content == "校正"
        usage = result.raw_response["usage"]
        assert usage["prompt_tokens_details"]["cached_tokens"] == 7
        assert usage["completion_tokens_details"]["reasoning_tokens"] == 2
        tokens = extract_token_distribution(result.raw_response)
        assert (tokens["total_input_tokens"], tokens["cached_input_tokens"], tokens["output_tokens"],
                tokens["thinking_tokens"]) == (17, 7, 3, 2)

        first, retry, remembered = seen
        for request in seen:
            check_video_request(request, root)
        assert first[1]["reasoning_effort"] == "medium"
        assert retry[1] == {key: value for key, value in first[1].items() if key != "reasoning_effort"}
        assert remembered == retry
        for command in ffmpeg.samples:
            check_sample(command, path, rate=0.5, limit=2, edge=96)
        ffmpeg.assert_clean()

        # Refusals are scoped to exactly one (base URL, model, effort).
        messages = [{"role": "user", "content": "plain"}]
        generate(url, messages, level="low")
        generate(url, messages, model="different")
        generate(url + "/other", messages)
        assert [body.get("reasoning_effort") for _, body in seen[3:]] == ["low", "medium", "medium"]


def transport_retries(root, monkeypatch):
    replies = iter([
        (400, '{"error":"unknown prompt_cache_key"}'),
        (422, '{"error":"use max_completion_tokens instead of max_tokens"}'),
        None, None, (503, '{"error":"unavailable"}'),
    ])
    with endpoint(lambda *_: next(replies, None)) as (url, seen):
        apply(root, base_url=url)
        from finesub.llm.provider_transports import ProviderHTTPError

        ffmpeg = FakeFFmpeg(root, monkeypatch)
        messages = [{"role": "system", "content": "rules"},
                    {"role": "user", "content": [text("字幕"), video(clip(root))]}]
        ask = partial(generate, url, messages, search={"enable_search": True})
        assert ask()["choices"][0]["message"]["content"] == "校正"
        assert len(seen) == 3
        ask()
        with pytest.raises(ProviderHTTPError) as error:
            ask()
        assert error.value.status_code == 503
        first, without_key, renamed, remembered, failed = [body for _, body in seen]
        assert first["prompt_cache_key"] and first["max_tokens"] == 100
        assert first["enable_search"] is True and first["reasoning_effort"] == "medium"
        assert without_key == {k: v for k, v in first.items() if k != "prompt_cache_key"}
        assert renamed == {k: v for k, v in without_key.items() if k != "max_tokens"} | {"max_completion_tokens": 100}
        assert remembered == failed == renamed
        for request in seen:
            check_video_request(request, root)
        ffmpeg.assert_clean()


def passthrough(root, monkeypatch):
    with endpoint() as (url, seen):
        blocks = [text("first"), text("second")]
        attachment = [*blocks, video(clip(root))]
        cases = [(url, MODEL, "plain"), (url, MODEL, blocks),
                 (url, "other", attachment), (url + "/other", MODEL, attachment)]

        def send_cases():
            return [generate(base, [{"role": "user", "content": content}], model=model)
                    for base, model, content in cases]

        # Record the actual unwrapped transport before apply_context changes even _plain_messages.
        baseline = send_cases()
        requests = seen.copy()
        seen.clear()
        apply(root, base_url=url)
        convert = Mock(side_effect=AssertionError("unexpected video conversion"))
        monkeypatch.setattr(vision, "convert_messages_for_openai_vision", convert)
        assert send_cases() == baseline
        assert seen == requests
        apply(root, "disabled", base_url=url, supports_video=False)
        generate(url, [{"role": "user", "content": attachment}])
        assert seen[-1] == requests[1]
        convert.assert_not_called()


def concurrent_requests(root, monkeypatch):
    started, release = threading.Event(), threading.Event()

    def hold_first_request(path, body):
        if not started.is_set():
            started.set()
            if not release.wait(10):
                return 503, '{"error":"second request blocked"}'
            return 200, SSE
        return 200, SSE.replace("校", "文").replace("正", "本")

    with endpoint(hold_first_request) as (url, seen):
        apply(root, base_url=url)
        ffmpeg = FakeFFmpeg(root, monkeypatch)
        messages = [{"role": "user", "content": [text("字幕"), video(clip(root))]}]
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(generate, url, messages)
            try:
                assert started.wait(10)
                reply = generate(url, [{"role": "user", "content": [text("a"), text("b")]}])
                assert not future.done()
            finally:
                release.set()
            assert reply["choices"][0]["message"]["content"] == "文本"
            assert future.result(timeout=10)["choices"][0]["message"]["content"] == "校正"
        multimodal, plain = seen
        check_video_request(multimodal, root)
        assert plain[1]["messages"] == [{"role": "user", "content": "ab"}]
        ffmpeg.assert_clean()


def proxy_bypass_loopback(root, monkeypatch):
    import httpx
    from finesub import api_http

    proxy_hits: list[str] = []

    class TrapProxy(BaseHTTPRequestHandler):
        def _reject(self):
            proxy_hits.append(self.path)
            self.send_response(502)
            self.end_headers()

        do_GET = _reject
        do_POST = _reject
        do_CONNECT = _reject

        def log_message(self, *_args):
            pass

    proxy_server = ThreadingHTTPServer(("127.0.0.1", 0), TrapProxy)
    proxy_thread = threading.Thread(target=proxy_server.serve_forever, daemon=True)
    proxy_thread.start()
    try:
        proxy_url = f"http://127.0.0.1:{proxy_server.server_port}"
        bridge.install_proxy_policy({"policy": True, "url": proxy_url})
        with endpoint(lambda _path, _body: (200, SSE)) as (url, seen):
            from finesub.llm import media_upload

            routes = apply(root, base_url=url)
            path = clip(root)
            ffmpeg = FakeFFmpeg(root, monkeypatch)
            with role_client(routes) as client:
                local = window(client, path, threading.Event())
                ref = media_upload.with_media_duration(local, 4)
                result = complete(client, ref)
            assert result.content == "校正"
            assert len(seen) == 1
            check_video_request(seen[0], root)
            assert proxy_hits == [], f"loopback video request leaked to proxy: {proxy_hits}"
            ffmpeg.assert_clean()

            with api_http.api_http_client(timeout=5.0) as http:
                for local_url in (
                    f"{url}/chat/completions",
                    "http://localhost:8099/v1/chat/completions",
                    "http://[::1]:8099/v1/chat/completions",
                ):
                    transport = http._transport_for_url(httpx.URL(local_url))
                    assert getattr(transport._pool, "_proxy_url", None) is None
                # Non-loopback requests must still follow the configured system proxy.
                remote = http.get("http://example.invalid/proxy-check")
                assert remote.status_code == 502
            assert proxy_hits == ["http://example.invalid/proxy-check"]
    finally:
        proxy_server.shutdown()
        proxy_server.server_close()


def prompt_alignment(root, monkeypatch):
    from finesub.llm import media_upload, prompts
    from finesub.llm.routing.config import LLMRole
    from finesub.llm.routing.profiles import resolve_profile
    from finesub_correct.token_counter import heuristic_token_counting

    profile = resolve_profile(media="video", retrieval="none")
    user_kwargs = dict(
        general_context_json="{}",
        window_context="（无）",
        entry_details="（无）",
        previous_advice="（无）",
        pre_round_notes="",
        search_results="",
        preceding_context_csv="",
        current_asr_csv="1|0.0|1.5|こんにちは",
        current_asr_row_count=1,
        knowledge_enabled=False,
        length_scale=1.0,
    )

    with endpoint(lambda _path, _body: (200, SSE)) as (url, seen):
        routes = apply(root, base_url=url)
        system_prompt = prompts.compose_correction_system(
            profile, knowledge_enabled=False, length_scale=1.0,
        )
        user_prompt = prompts.compose_correction_user(profile, **user_kwargs)
        path = clip(root)
        ffmpeg = FakeFFmpeg(root, monkeypatch)
        with role_client(routes) as client:
            local = window(client, path, threading.Event())
            ref = media_upload.with_media_duration(local, 4)
            with heuristic_token_counting():
                result = client.complete(
                    LLMRole.AUDIO_MULTIMODAL,
                    [{"role": "system", "content": system_prompt}, {"role": "user", "content": user_prompt}],
                    task_group=GROUP, difficulty=profile.difficulty, file_ref=ref,
                    max_tokens=100, thinking_level="medium",
                )
        assert result.content == "校正"
        assert len(seen) == 1
        sent_messages = seen[0][1]["messages"]
        assert sent_messages[0]["role"] == "system"
        sent_system = sent_messages[0]["content"]
        sent_user_blocks = sent_messages[-1]["content"]
        sent_user_text = next(block["text"] for block in sent_user_blocks if block["type"] == "text")
        sent_images = [block for block in sent_user_blocks if block["type"] == "image_url"]
        assert len(sent_images) == 2

        assert vision._LOCAL_VISION_ONLY_MARKER in sent_system
        assert "不含任何音轨" in sent_system
        assert "以 ASR 文本、时间信息与背景资料为基础" in sent_system
        for forbidden_audio in (
            "必须重听对应音频",
            "结合音频修正",
            "先重听该区间音频",
            "剪辑音频的 0 秒",
            "说话的时间仍以音频为准",
        ):
            assert forbidden_audio not in sent_system
            assert forbidden_audio not in sent_user_text
        ffmpeg.assert_clean()

    # Gemini audio+video route must keep its original audio+video prompt untouched.
    from finesub.llm.routing import model_routes

    gemini_only = model_routes.load_model_routes(user_config={"preferred_targets": {GROUP: "gemini-free-3_6-flash"}})
    assert binding(gemini_only) == ("gemini-free-3_6-flash",)
    monkeypatch.setattr(model_routes, "default_model_routes", lambda: gemini_only)
    gemini_system = prompts.compose_correction_system(
        profile, knowledge_enabled=False, length_scale=1.0,
    )
    gemini_user = prompts.compose_correction_user(profile, **user_kwargs)
    assert vision._LOCAL_VISION_ONLY_MARKER not in gemini_system
    assert "你收到的音频是原始音频" in gemini_system
    assert "说话的时间仍以音频为准" in gemini_system
    assert "重听" in gemini_system
    assert "剪辑音频的 0 秒" in gemini_user


SCENARIOS = {
    "early-import": partial(installation, early=True),
    "late-import": partial(installation, early=False),
    "catalog": catalog,
    "preflight": preflight,
    "prefetch-and-dispatch": prefetch_and_dispatch,
    "reasoning-400": partial(reasoning_retry, status=400),
    "reasoning-422": partial(reasoning_retry, status=422),
    "transport-retries": transport_retries,
    "passthrough": passthrough,
    "concurrent-requests": concurrent_requests,
    "proxy-bypass-loopback": proxy_bypass_loopback,
    "prompt-alignment": prompt_alignment,
}


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_correction_process(tmp_path, scenario):
    from nonoka_x import engine_host

    package = engine_host.discover(ROOT / "engines")["finesub-correct"]
    env = engine_host.package_environment(package)
    pytest_root = str(Path(pytest.__file__).resolve().parents[1])
    env["PYTHONPATH"] = os.pathsep.join(part for part in (env.get("PYTHONPATH", ""), pytest_root) if part)
    env.update(VIDEO_ENV)
    env.update({name: str(tmp_path) for name in ("TMPDIR", "TMP", "TEMP", "HOME", "USERPROFILE")})
    result = subprocess.run(
        [sys.executable, "-B", str(Path(__file__).resolve()), scenario], cwd=tmp_path,
        env=env, capture_output=True, text=True, encoding="utf-8", timeout=120,
    )
    assert result.returncode == 0, result.stdout + result.stderr


if __name__ == "__main__":
    root = Path.cwd()
    bridge.bind_package_data({"paths": {"package_data": str(root / "data")}})
    resolve = socket.getaddrinfo

    def loopback_only(host, *args, **kwargs):
        if host not in ("127.0.0.1", b"127.0.0.1"):
            pytest.fail("unexpected external network lookup")
        return resolve(host, *args, **kwargs)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(socket, "getaddrinfo", loopback_only)
        SCENARIOS[sys.argv[1]](root, patch)
