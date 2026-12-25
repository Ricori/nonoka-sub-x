import assert from "node:assert/strict";
import test from "node:test";

import { friendlyTaskLog, rawTaskLog, visibleTaskEvents } from "../src/components/taskLog.ts";

function event(cursor, type, payload = {}) {
  return { cursor, task_id: "vid_test", type, timestamp: `2026-09-03T00:00:${String(cursor).padStart(2, "0")}Z`, payload };
}

test("cloud task log keeps key events and hides operator diagnostics", () => {
  const input = [
    event(1, "started", { stage: "queued" }),
    event(2, "log", { stage: "starting", message: "正在准备云端运行环境" }),
    event(3, "handoff", { stage: "vocal", message: "正在启动 Vocal GPU 阶段" }),
    event(4, "warning", { code: "routing-preset", message: "unused audio binding" }),
    event(7, "warning", { code: "routing-profile", message: "provider calibration" }),
    event(8, "warning", { code: "srt-line-budget", message: "/__modal/volumes/vo-x/tasks/vid_test/subtitle.srt: Segment 1 line has 25.5 weighted characters; limit is 25." }),
    event(5, "warning", { code: "resource-budget", message: "peak_mem exceeds the standard_large_vram tier limit" }),
    event(9, "warning", { code: "unverified-accelerator", message: "ASR runs on Tesla T4" }),
    event(10, "warning", { code: "nemotron3-download", message: "首次使用：正在下载说话人分离模型" }),
    event(6, "completed"),
  ];

  assert.deepEqual(visibleTaskEvents(input, "cloud").map(({ cursor }) => cursor), [1, 3, 10, 6]);
  assert.deepEqual(
    friendlyTaskLog(input, "cloud").map(({ cursor, label, tone, text }) => ({ cursor, label, tone, text })),
    [
      { cursor: 1, label: "开始", tone: "started", text: "任务已加入队列" },
      { cursor: 3, label: "交接", tone: "handoff", text: "正在启动 Vocal GPU 阶段" },
      { cursor: 10, label: "警告", tone: "warning", text: "首次使用：正在下载说话人分离模型" },
      { cursor: 6, label: "完成", tone: "completed", text: "处理完成" },
    ],
  );
});

test("unchanged consecutive cloud progress heartbeats occupy one line", () => {
  const input = [
    event(1, "progress", { stage: "translated-srt", completed: 0, total: 1, unit: "window", message: "first" }),
    event(2, "progress", { stage: "translated-srt", completed: 0, total: 1, unit: "window", message: "latest" }),
    event(3, "progress", { stage: "translated-srt", completed: 1, total: 1, unit: "window" }),
  ];

  const visible = visibleTaskEvents(input, "cloud");
  assert.deepEqual(visible.map(({ cursor }) => cursor), [2, 3]);
  assert.equal(visible[0].payload.message, "latest");

  assert.deepEqual(
    friendlyTaskLog(input, "cloud").map(({ cursor, text }) => ({ cursor, text })),
    [
      { cursor: 2, text: "纠错与翻译 · 0/1 段 · latest" },
      { cursor: 3, text: "纠错与翻译 · 已完成 1/1 段" },
    ],
  );
});

test("local task log rewrites engine events into concise Chinese and hides debug noise", () => {
  const input = [
    event(1, "log", {
      message: "MAI-Transcribe-2.5 不用这些选项，已忽略：separate、vocal_profile、device、gpu_tier",
      fields: { dropped: ["separate", "vocal_profile", "device", "gpu_tier"], engine: "mai2" },
    }),
    event(2, "started", {}),
    event(3, "log", {
      level: "warning",
      code: "cloud-asr-cost",
      message: "MAI-Transcribe-2.5（vercel）按音频时长计费：这次要上传 0.03 小时音频",
    }),
    event(4, "log", { message: "mai2 call", fields: { end: 107.4, start: 0, via: "vercel" } }),
    event(5, "log", {
      level: "warning",
      code: "cloud-asr-upload",
      message: "音频发给 MAI-Transcribe-2.5 转写；影响：音频离开本机",
    }),
    event(6, "log", { message: "MAI-Transcribe-2.5 转写完成", fields: { lines: 63, speakers: 2 } }),
    event(7, "log", { message: "纠错输入：由 transcript.json 转成的 stable，说话人来自各行标签" }),
    event(8, "stage", { stage: "diarize", message: "说话人来自 mai2 的标签" }),
    event(9, "stage", { stage: "raw-srt", message: "正在处理" }),
    event(10, "log", { message: "wrote subtitle", fields: { path: "C:\\temp\\a.srt" } }),
    event(11, "log", { message: "stage timing", fields: { elapsed_sec: "0.032", stage: "raw_srt" } }),
    event(12, "stage", { stage: "translated-srt", message: "正在处理" }),
    event(13, "warning", {
      code: "routing-preset",
      message: "多模态组: 组内没有成员支持音频（nonoka-openai-compat-c58157df4da3），带媒体的调用会在能力过滤后无候选可用",
    }),
    event(14, "log", { message: "knowledge shadow scan: 0 new matched event(s) across 1 window(s) at rev:5" }),
    event(15, "log", { message: "correction plan", fields: { driver: "serial", reused_plan: false, windows: 1 } }),
    event(16, "progress", { stage: "translated-srt", completed: 1, total: 1, unit: "windows", message: "0001" }),
    event(17, "log", { message: "correction window done", fields: { chunk: "0001", completed: 1, total: 1 } }),
    event(18, "log", {
      message: "translated-srt: 窗口 1，拆窗 0，调用 1，重试 0，修复轮 0，内容过滤 0，capable 调用 1，重答 0，可并几乎没并 0",
    }),
    event(19, "log", { message: "knowledge landed scan: 0 new event(s) at rev:5" }),
    event(20, "log", { message: "final-srt: 单行超 25 字的段（编号，按段内最长行分档） 26-30 字：11" }),
    event(21, "log", { message: "final-srt: 单行超 25 字的段（编号，按段内最长行分档） 26-30 字：11" }),
    event(22, "stage", { stage: "final-srt", message: "正在处理" }),
    event(23, "log", { message: "stage timing", fields: { elapsed_sec: "64.037", stage: "llm_harness" } }),
    event(24, "progress", { completed: 100, total: 100, unit: "%", message: "字幕已完成" }),
    event(25, "completed", {}),
  ];

  assert.deepEqual(
    friendlyTaskLog(input, "local").map(({ label, tone, text }) => ({ label, tone, text })),
    [
      { label: "开始", tone: "started", text: "任务已开始处理" },
      { label: "提示", tone: "notice", text: "MAI-Transcribe-2.5 按音频时长计费，本次将上传约 2 分钟音频" },
      { label: "提示", tone: "notice", text: "正在将音频上传至 MAI-Transcribe-2.5 进行语音识别（音频将发送至云端）" },
      { label: "详情", tone: "log", text: "MAI-Transcribe-2.5 语音识别完成，共 63 句，识别到 2 位说话人" },
      { label: "阶段", tone: "stage", text: "说话人分离 · 使用 MAI-Transcribe-2.5 的说话人标记" },
      { label: "阶段", tone: "stage", text: "生成字幕 · 正在处理" },
      { label: "阶段", tone: "stage", text: "纠错与翻译 · 正在处理" },
      { label: "详情", tone: "log", text: "纠错与翻译已分段，共 1 段" },
      { label: "进度", tone: "progress", text: "纠错与翻译 · 已完成 1/1 段" },
      { label: "详情", tone: "log", text: "纠错与翻译完成：共处理 1 段，调用模型 1 次" },
      { label: "阶段", tone: "stage", text: "整理最终字幕 · 正在处理" },
      { label: "完成", tone: "completed", text: "字幕已完成" },
    ],
  );

  // Raw mode preserves all 25 events for troubleshooting.
  assert.equal(rawTaskLog(input).length, 25);
});

test("local friendly log surfaces slow/failed LLM calls and real failures", () => {
  const input = [
    event(1, "log", { message: "第一版不接 Silero：MOSS Pro 的空档不补问，段内时间按字数插值" }),
    event(2, "log", { level: "warning", code: "moss-local-fp8", message: "fp8 K/V unavailable; K/V stay bf16" }),
    event(3, "log", { message: "llm api call", fields: { sec: 72.4 } }),
    event(4, "log", { message: "llm api call", fields: { why: "429 rate limited", sec: 3.1 } }),
    event(5, "log", { message: "stable: 段 70 -> 63，移除短语 2，丢弃可疑段 1，标记 3" }),
    event(6, "failed", { stage: "translated-srt", message: "API key invalid" }),
  ];

  assert.deepEqual(
    friendlyTaskLog(input, "local").map(({ label, tone, text }) => ({ label, tone, text })),
    [
      { label: "提示", tone: "notice", text: "模型响应较慢（耗时 72 秒）" },
      { label: "警告", tone: "warning", text: "模型请求异常：429 rate limited（耗时 3 秒）" },
      { label: "详情", tone: "log", text: "识别结果整理完成：由 70 段整理为 63 段" },
      { label: "失败", tone: "failed", text: "纠错与翻译 · API key invalid" },
    ],
  );
});

test("local MOSS keeps one progress line per part and says when acceleration is off", () => {
  const minutes = (cursor, completed, part) => event(cursor, "progress", {
    stage: "asr", completed, total: 20, unit: "分钟", message: `正在识别第 ${part} 段`,
  });
  const input = [
    event(1, "log", { message: "moss-local vram", fields: { free_gib: 7.1 } }),
    event(2, "log", { level: "warning", code: "moss-local-kernels", message: "MOSS fused kernels unavailable" }),
    minutes(3, 0, 1),
    minutes(4, 4, 1),
    event(5, "log", { message: "moss-local rescue", fields: { kind: "kv" } }),
    minutes(6, 9, 1),
    minutes(7, 9, 2),
  ];
  assert.deepEqual(friendlyTaskLog(input, "local").map(({ text }) => text), [
    "MOSS 0.9B 显卡加速未启用，识别会慢约一倍；原因见「原始日志」",
    "语音识别 · 已完成 9/20 分钟 · 正在识别第 1 段",
    "语音识别 · 已完成 9/20 分钟 · 正在识别第 2 段",
  ]);
});

test("local task logs remain complete in visibleTaskEvents", () => {
  const input = [event(1, "log"), event(2, "warning", { code: "routing-profile" })];
  assert.equal(visibleTaskEvents(input, "local"), input);
});
