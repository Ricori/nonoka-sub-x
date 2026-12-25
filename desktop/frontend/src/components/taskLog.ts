import { transcriptionEngineLabel } from "../app/format.ts";
import type { ProviderID, TaskEvent } from "../providers/types.ts";

export type TaskLogTone =
  | "started"
  | "stage"
  | "progress"
  | "handoff"
  | "log"
  | "notice"
  | "warning"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskLogEntry {
  cursor: number;
  timestamp: string;
  label: string;
  tone: TaskLogTone;
  text: string;
}

const OPERATOR_ONLY_WARNINGS = ["routing-", "srt-line-budget", "unverified-accelerator", "resource-budget"];
const LOCAL_HIDDEN_WARNINGS = ["routing-", "srt-line-budget", "moss-local-fp8"];

const RAW_TYPE_LABELS: Record<string, string> = {
  started: "启动",
  stage: "阶段",
  progress: "进度",
  warning: "警告",
  handoff: "交接",
  log: "日志",
  completed: "完成",
  failed: "失败",
  cancelled: "取消",
};

const FRIENDLY_STAGE_LABELS: Record<string, string> = {
  queued: "等待调度",
  starting: "准备运行环境",
  "gpu-queued": "等待语音处理",
  pipeline: "准备处理",
  vocal: "处理音频",
  asr: "语音识别",
  transcript: "语音识别",
  aligned: "语音识别",
  "postprocess-queued": "等待字幕处理",
  stable: "整理识别结果",
  diarize: "说话人分离",
  handoff: "取回识别结果",
  "speaker-tracks": "分轨字幕",
  "raw-srt": "生成字幕",
  "llm-queued": "等待纠错与翻译",
  research: "检索背景信息",
  "speaker-judge": "核对说话人",
  "translated-srt": "纠错与翻译",
  proofread: "字幕校对",
  "final-srt": "整理最终字幕",
  "screen-text": "画面文字识别",
  "screen-translate": "画面文字翻译",
  "screen-text-inpaint": "画面文字抹除",
  downloading: "下载资源",
  verifying: "校验资源",
  extracting: "解压资源",
  activating: "启用环境",
  completed: "处理完成",
  failed: "处理失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

const PROGRESS_UNITS: Record<string, string> = {
  window: "段",
  windows: "段",
  block: "块",
  blocks: "块",
  interval: "段",
  intervals: "段",
  clip: "条",
  clips: "条",
  item: "条",
  items: "条",
  段: "段",
  条: "条",
  批: "批",
};

const HIDDEN_LOG_MESSAGES = new Set([
  "wrote subtitle",
  "stage timing",
  "timing",
  "correction window done",
  "knowledge subject initialized",
  "asr stabilize",
  "kb-name-check",
  "no scraped title",
  "no asr context",
  "diarization backend differs",
  "moss-local rescue",
  "moss-local vram",
  "agent-session-keep",
  "correction window held for one retry",
]);

const INTERNAL_CHUNK_ID = /^\d{3,}$/;
const INTERNAL_BLOCK_TIMECODE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const HAS_CJK = /[\u4e00-\u9fff]/;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function value(payload: Record<string, unknown>, key: string): string {
  return String(payload[key] ?? "");
}

function sameProgress(left: TaskEvent, right: TaskEvent): boolean {
  return left.type === "progress"
    && right.type === "progress"
    && value(left.payload, "stage") === value(right.payload, "stage")
    && value(left.payload, "completed") === value(right.payload, "completed")
    && value(left.payload, "total") === value(right.payload, "total")
    && value(left.payload, "unit") === value(right.payload, "unit")
    // A minute counter's message names its part: the next part starts a line of its own.
    && (value(left.payload, "unit") !== "分钟" || value(left.payload, "message") === value(right.payload, "message"));
}

/** Minute counters of one part: the friendly log keeps one line and moves it on. */
function sameMinuteCounter(left: TaskEvent, right: TaskEvent): boolean {
  return left.type === "progress"
    && right.type === "progress"
    && value(left.payload, "unit") === "分钟"
    && value(right.payload, "unit") === "分钟"
    && value(left.payload, "stage") === value(right.payload, "stage")
    && value(left.payload, "message") === value(right.payload, "message");
}

function isSyntheticCompletionProgress(event: TaskEvent): boolean {
  if (event.type !== "progress") return false;
  const payload = event.payload ?? {};
  return !text(payload.stage)
    && text(payload.unit) === "%"
    && Number(payload.completed ?? 0) >= 100
    && Number(payload.total ?? 0) === 100;
}

export function friendlyStageLabel(stage: string): string {
  return FRIENDLY_STAGE_LABELS[stage] ?? stage;
}

function formatDurationHours(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "不到 1 分钟";
  const totalMinutes = hours * 60;
  if (totalMinutes < 1) return "不到 1 分钟";
  if (totalMinutes < 60) return `约 ${Math.round(totalMinutes)} 分钟`;
  const wholeHours = Math.floor(totalMinutes / 60);
  const remMinutes = Math.round(totalMinutes % 60);
  return remMinutes >= 5 ? `约 ${wholeHours} 小时 ${remMinutes} 分钟` : `约 ${wholeHours} 小时`;
}

function formatCloudAsrCost(message: string): string {
  // e.g. "MAI-Transcribe-2.5（vercel）按音频时长计费：这次要上传 0.03 小时音频"
  const maiMatch = message.match(/^(.+?)(?:（[^）]+）)?\s*按音频时长计费[：:]\s*这次要上传\s*([\d.]+)\s*小时音频$/);
  if (maiMatch) {
    const [, engine, hoursStr] = maiMatch;
    return `${engine} 按音频时长计费，本次将上传${formatDurationHours(Number(hoursStr))}音频`;
  }
  // e.g. "Scribe 按音频时长计费：这次用 key xxx 上传 0.03 小时音频"
  const cleaned = message.replace(/([\d.]+)\s*小时音频/g, (_, hoursStr: string) => `${formatDurationHours(Number(hoursStr))}音频`);
  return cleaned.replace(/^Scribe(?=[\s：:])/, "ElevenLabs Scribe");
}

function formatCloudAsrUpload(message: string): string {
  const match = message.match(/^音频发给\s+(.+?)\s+转写/);
  if (match) {
    return `正在将音频上传至 ${match[1]} 进行语音识别（音频将发送至云端）`;
  }
  return message.replace(/[；;]\s*影响[：:]\s*音频离开本机/, "（音频将发送至云端）");
}

function formatWarningText(code: string, payload: Record<string, unknown>): string {
  const message = text(payload.message) || text(payload.detail);
  const impact = text(payload.impact);
  const action = text(payload.action);

  if (code === "app_shutdown") return "应用关闭导致任务中断";
  if (code === "process_recovered") return "重启后检测到上次任务意外中断";
  if (code === "moss-local-kernels") return "MOSS 0.9B 显卡加速未启用，识别会慢约一倍；原因见「原始日志」";

  const parts = [
    message,
    impact ? `影响：${impact}` : "",
    action ? `建议：${action}` : "",
  ].filter(Boolean);
  return parts.join("；") || code || "发生警告";
}

function formatStageDetail(stage: string, message: string): string {
  if (!message) return "";
  if (stage === "diarize") {
    const match = message.match(/^说话人来自\s+(\S+)\s+的标签/);
    if (match) {
      return `使用 ${transcriptionEngineLabel(match[1])} 的说话人标记`;
    }
  }
  return message;
}

function formatTranslatedSummary(body: string): string | null {
  const pick = (key: string): number | null => {
    const match = body.match(new RegExp(`${key}\\s+(\\d+)`));
    return match ? Number(match[1]) : null;
  };
  const windows = pick("窗口");
  if (windows === null) return null;
  const calls = pick("调用") ?? 0;
  const retries = pick("重试") ?? 0;
  const filtered = pick("内容过滤") ?? 0;
  const parts = [`纠错与翻译完成：共处理 ${windows} 段`];
  if (calls > 0) parts.push(`调用模型 ${calls} 次`);
  if (retries > 0) parts.push(`重试 ${retries} 次`);
  if (filtered > 0) parts.push(`触发内容过滤 ${filtered} 次`);
  return parts.join("，");
}

function formatStableSummary(body: string): string | null {
  const match = body.match(/段\s+(\d+)\s*->\s*(\d+)/);
  if (!match) return null;
  const inputCount = Number(match[1]);
  const outputCount = Number(match[2]);
  return inputCount === outputCount
    ? `识别结果整理完成：共 ${outputCount} 段`
    : `识别结果整理完成：由 ${inputCount} 段整理为 ${outputCount} 段`;
}

function formatFriendlyLogEvent(event: TaskEvent, provider: ProviderID): TaskLogEntry | null {
  if (provider === "cloud") return null;

  const payload = event.payload ?? {};
  const code = text(payload.code);
  const level = text(payload.level);
  const message = text(payload.message) || text(payload.detail);
  const fields = record(payload.fields);

  if (code === "srt-line-budget") return null;

  if (level === "warning") {
    if (LOCAL_HIDDEN_WARNINGS.some((prefix) => code.startsWith(prefix))) return null;
    if (code === "cloud-asr-cost") {
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "提示",
        tone: "notice",
        text: formatCloudAsrCost(message),
      };
    }
    if (code === "cloud-asr-upload") {
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "提示",
        tone: "notice",
        text: formatCloudAsrUpload(message),
      };
    }
    return {
      cursor: event.cursor,
      timestamp: event.timestamp,
      label: "警告",
      tone: "warning",
      text: formatWarningText(code, payload),
    };
  }

  // Internal option-drop / plumbing / debug telemetry hidden in friendly view.
  if (Array.isArray(fields?.dropped) || message.includes("不用这些选项，已忽略")) return null;
  if (message.startsWith("纠错输入：")) return null;
  if (message.startsWith("第一版不接 Silero")) return null;
  if (HIDDEN_LOG_MESSAGES.has(message)) return null;
  if (/^(?:mai2|scribe|moss-pro|gemini-35t)(?:\s+repair)?\s+call$/i.test(message)) return null;
  if (/^(?:knowledge shadow scan|knowledge landed scan|knowledge exposure log|style usage booking)/i.test(message)) return null;
  if (/^(?:final-srt|raw-srt|translated-srt):\s*单行超\s*\d+\s*字/.test(message)) return null;
  if (/来自预设\s+\S+（命令行未指定）/.test(message)) return null;

  if (message === "correction plan") {
    const windows = Number(fields?.windows ?? 0);
    if (!Number.isFinite(windows) || windows <= 0) return null;
    const reused = fields?.reused_plan === true;
    return {
      cursor: event.cursor,
      timestamp: event.timestamp,
      label: "详情",
      tone: "log",
      text: reused ? `沿用已有分段方案，共 ${windows} 段` : `纠错与翻译已分段，共 ${windows} 段`,
    };
  }

  if (message === "llm api call") {
    const why = text(fields?.why);
    const sec = Number(fields?.sec ?? 0);
    const duration = Number.isFinite(sec) && sec > 0 ? `（耗时 ${Math.round(sec)} 秒）` : "";
    if (why) {
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "警告",
        tone: "warning",
        text: `模型请求异常：${why}${duration}`,
      };
    }
    if (duration) {
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "提示",
        tone: "notice",
        text: `模型响应较慢${duration}`,
      };
    }
    return null;
  }

  const transcribedMatch = message.match(/^(.+?)\s*转写完成$/);
  if (transcribedMatch) {
    const engine = transcribedMatch[1];
    const lines = Number(fields?.lines);
    const speakers = Number(fields?.speakers);
    const parts = [`${engine} 语音识别完成`];
    if (Number.isFinite(lines) && lines >= 0) parts.push(`共 ${lines} 句`);
    if (Number.isFinite(speakers) && speakers > 0) parts.push(`识别到 ${speakers} 位说话人`);
    return {
      cursor: event.cursor,
      timestamp: event.timestamp,
      label: "详情",
      tone: "log",
      text: parts.join("，"),
    };
  }

  if (message.startsWith("translated-srt:")) {
    const formatted = formatTranslatedSummary(message.slice("translated-srt:".length));
    if (!formatted) return null;
    return {
      cursor: event.cursor,
      timestamp: event.timestamp,
      label: "详情",
      tone: "log",
      text: formatted,
    };
  }

  if (message.startsWith("stable:")) {
    const formatted = formatStableSummary(message.slice("stable:".length));
    if (!formatted) return null;
    return {
      cursor: event.cursor,
      timestamp: event.timestamp,
      label: "详情",
      tone: "log",
      text: formatted,
    };
  }

  if (message.startsWith("aligned:")) {
    const rest = message.slice("aligned:".length).trim();
    if (!rest) return null;
    return {
      cursor: event.cursor,
      timestamp: event.timestamp,
      label: "详情",
      tone: "log",
      text: `语音识别完成：${rest}`,
    };
  }

  // Hide unknown pure-ASCII internal debug lines; keep Chinese user-facing logs.
  if (!message || !HAS_CJK.test(message)) return null;
  return {
    cursor: event.cursor,
    timestamp: event.timestamp,
    label: "详情",
    tone: "log",
    text: message,
  };
}

function formatFriendlyEvent(event: TaskEvent, provider: ProviderID, completionMessage: string): TaskLogEntry | null {
  const payload = event.payload ?? {};
  const stage = text(payload.stage);
  const stageLabel = stage ? friendlyStageLabel(stage) : "";
  const message = text(payload.message) || text(payload.detail);

  switch (event.type) {
    case "started": {
      const startText = message || (stage === "queued" ? "任务已加入队列" : "任务已开始处理");
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "开始",
        tone: "started",
        text: stageLabel && stage !== "queued" ? `${stageLabel} · ${startText}` : startText,
      };
    }

    case "stage": {
      const detail = formatStageDetail(stage, message);
      const stageText = [stageLabel, detail].filter(Boolean).join(" · ") || "处理中";
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "阶段",
        tone: "stage",
        text: stageText,
      };
    }

    case "progress": {
      const completed = Number(payload.completed ?? 0);
      const total = Number(payload.total ?? 0);
      const rawUnit = text(payload.unit);
      const usefulDetail = message && !INTERNAL_CHUNK_ID.test(message) && !INTERNAL_BLOCK_TIMECODE.test(message)
        ? message
        : "";
      let counter: string;
      if (rawUnit === "%") {
        counter = `${completed}%`;
      } else {
        const unitLabel = PROGRESS_UNITS[rawUnit] ?? rawUnit;
        const suffix = unitLabel ? ` ${unitLabel}` : "";
        if (total > 0) {
          counter = completed > 0 ? `已完成 ${completed}/${total}${suffix}` : `${completed}/${total}${suffix}`;
        } else {
          counter = `已完成 ${completed}${suffix}`;
        }
      }
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "进度",
        tone: "progress",
        text: [stageLabel, counter, usefulDetail].filter(Boolean).join(" · "),
      };
    }

    case "handoff": {
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "交接",
        tone: "handoff",
        text: message || [stageLabel, "切换处理阶段"].filter(Boolean).join(" · "),
      };
    }

    case "warning": {
      const code = text(payload.code);
      if (provider === "cloud" && OPERATOR_ONLY_WARNINGS.some((prefix) => code.startsWith(prefix))) {
        return null;
      }
      if (provider !== "cloud" && LOCAL_HIDDEN_WARNINGS.some((prefix) => code.startsWith(prefix))) {
        return null;
      }
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "警告",
        tone: "warning",
        text: formatWarningText(code, payload),
      };
    }

    case "log":
      return formatFriendlyLogEvent(event, provider);

    case "completed":
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "完成",
        tone: "completed",
        text: message || completionMessage || "处理完成",
      };

    case "failed":
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "失败",
        tone: "failed",
        text: [stageLabel, message].filter(Boolean).join(" · ") || "任务失败",
      };

    case "cancelled":
      return {
        cursor: event.cursor,
        timestamp: event.timestamp,
        label: "取消",
        tone: "cancelled",
        text: message || "任务已取消",
      };

    default:
      return formatFriendlyLogEvent(event, provider);
  }
}

/**
 * Turns raw task events into a concise, human-readable timeline for both local
 * and cloud tasks, hiding internal engine diagnostics that remain available
 * in raw log mode.
 */
export function friendlyTaskLog(events: TaskEvent[], provider: ProviderID): TaskLogEntry[] {
  const hasCompleted = events.some((event) => event.type === "completed");
  let completionMessage = "";
  const collapsed: TaskEvent[] = [];

  for (const event of events) {
    if (hasCompleted && isSyntheticCompletionProgress(event)) {
      const message = text(event.payload?.message);
      if (message) completionMessage = message;
      continue;
    }
    const previous = collapsed.at(-1);
    if (previous && sameProgress(previous, event)) {
      collapsed[collapsed.length - 1] = event;
      continue;
    }
    collapsed.push(event);
  }

  const entries: TaskLogEntry[] = [];
  let shown: TaskEvent | undefined;
  for (const event of collapsed) {
    const entry = formatFriendlyEvent(event, provider, completionMessage);
    if (!entry) continue;
    if (shown && sameMinuteCounter(shown, event)) {
      entries[entries.length - 1] = entry;
      shown = event;
      continue;
    }
    shown = event;
    const previous = entries.at(-1);
    if (previous && previous.tone === entry.tone && previous.label === entry.label && previous.text === entry.text) {
      continue;
    }
    entries.push(entry);
  }
  return entries;
}

// A structured field (the stabilizer's `tags`, for one) is worth reading as
// JSON; `String()` renders every one of them as `[object Object]`.
function fieldText(value: unknown): string {
  if (value !== null && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function rawEventText(event: TaskEvent): string {
  const payload = event.payload ?? {};
  const stage = text(payload.stage);
  const message = text(payload.message) || text(payload.detail);
  if (event.type === "progress") {
    const completed = Number(payload.completed ?? 0);
    const total = Number(payload.total ?? 0);
    const unit = text(payload.unit);
    const counter = total > 0 ? `${completed}/${total} ${unit}`.trim() : `${completed} ${unit}`.trim();
    return [stage, counter, message].filter(Boolean).join(" · ");
  }
  const fields = record(payload.fields)
    ? Object.entries(payload.fields as Record<string, unknown>).map(([key, item]) => `${key}=${fieldText(item)}`).join(" ")
    : "";
  const detail = [message, text(payload.impact), text(payload.action), fields].filter(Boolean).join(" · ");
  return [stage, text(payload.code), detail].filter(Boolean).join(" · ") || RAW_TYPE_LABELS[event.type] || event.type;
}

/**
 * Lossless raw event view for troubleshooting and bug reports.
 */
export function rawTaskLog(events: TaskEvent[]): TaskLogEntry[] {
  return events.map((event) => {
    const tone = (event.type in RAW_TYPE_LABELS ? event.type : "log") as TaskLogTone;
    return {
      cursor: event.cursor,
      timestamp: event.timestamp,
      label: RAW_TYPE_LABELS[event.type] ?? event.type,
      tone,
      text: rawEventText(event),
    };
  });
}

/**
 * Cloud workers cross several containers, each of which has useful operator
 * diagnostics.  A task timeline is for users rather than operators: retain
 * lifecycle, handoffs, changed progress and actionable warnings, while hiding
 * diagnostics that remain available in Modal's own logs.
 *
 * Local logs stay unchanged because they are the only diagnostics available
 * for a process running on the user's machine.
 */
export function visibleTaskEvents(events: TaskEvent[], provider: ProviderID): TaskEvent[] {
  if (provider !== "cloud") return events;

  const visible: TaskEvent[] = [];
  for (const event of events) {
    if (event.type === "log") continue;
    if (event.type === "warning" && OPERATOR_ONLY_WARNINGS.some((code) => value(event.payload, "code").startsWith(code))) continue;

    const previous = visible.at(-1);
    if (previous && sameProgress(previous, event)) {
      visible[visible.length - 1] = event;
      continue;
    }
    visible.push(event);
  }
  return visible;
}
