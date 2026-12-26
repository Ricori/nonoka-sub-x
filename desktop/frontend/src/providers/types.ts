import type { SubtitleImportRole } from "../subtitles/types.ts";
import type { AegStoredDocument } from "../documents/types.ts";

export type ProviderID = "local" | "cloud";
export type TaskState = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export type TaskEventType =
  | "started"
  | "stage"
  | "progress"
  | "warning"
  | "handoff"
  | "log"
  | "completed"
  | "failed"
  | "cancelled";

export interface EngineIdentity {
  name?: "finesub";
  version: string;
  commit: string;
  bundle_id?: string;
}

export interface Capabilities {
  provider: ProviderID;
  adapter_schema: 1;
  artifact_schema: 1;
  engine: EngineIdentity;
  features: {
    raw_srt: boolean;
    translation: boolean;
    video_multimodal: boolean;
    knowledge: boolean;
    resume: boolean;
    diarization: boolean;
  };
  /** 最快的在前，CPU 永远在最后一项，所以 `devices[0]` 就是该机器的默认设备。 */
  devices: Array<{ id: string; name: string; memory_mb: number }>;
  runtime?: {
    ready: boolean;
    issues: Array<{ code: string; message: string }>;
    /** 不阻断运行、但会改变结果或耗时的情况，比如没有 N 卡因而只能走 CPU。 */
    warnings?: Array<{ code: string; message: string }>;
    stages?: Array<{
      id: "media" | "raw-srt" | "harness" | "final-srt" | "knowledge" | "video-multimodal";
      label: string;
      ready: boolean;
      issues: Array<{ code: string; message: string }>;
    }>;
    localAgent?: string;
    /** 托管运行时的安装状态（本地 Provider 才有），这里只读用得到的那部分。 */
    managed?: {
      optional_models?: Array<{ id: string; state: string }>;
    } | null;
  };
  settings?: { llm_key_configured: boolean };
  /** 这个 Provider 能跑的转写引擎，就绪与否都列（provider-spec 4.1.1）。旧 Provider 没有，视为只有 `finesub`。 */
  transcription_engines?: TranscriptionEngineInfo[];
  /** 纠错引擎；界面不提供选择，目前只有 `finesub`。 */
  correction_engines?: CorrectionEngineInfo[];
}

/** 本机 FineSub 是缺省；`finesub-cloud` 是 Nonoka Cloud 的 FineSub，选它时任务交给云端 Provider。 */
export const DEFAULT_TRANSCRIPTION_ENGINE = "finesub";
export const CLOUD_TRANSCRIPTION_ENGINE = "finesub-cloud";

export interface ReadinessIssue {
  code: string;
  message: string;
}

export interface TranscriptionEngineInfo {
  id: string;
  label: string;
  /** `cloud-api` 在本机跑但音频会发给第三方；`cloud-service` 整个任务交给云端 Provider。 */
  kind: "local-gpu" | "cloud-api" | "cloud-service";
  provider: ProviderID;
  ready: boolean;
  issues: ReadinessIssue[];
  features: {
    speakers: boolean;
    word_timestamps: boolean;
    separate: boolean;
    diarization_levels: DiarizationLevel[];
    /** 空数组表示不限。 */
    languages: string[];
  };
  /** 一句计费说明；不计费时为空字符串。 */
  billing: string;
  /** 引擎读的 Key 名；设置页的引擎面板按它列输入框。旧 sidecar 没有。 */
  keys?: string[];
  /** 引擎要的运行环境层与可选的层（WP-UI）；旧 sidecar 没有。 */
  layers?: EngineLayers;
}

/** 运行环境层：`python`、`models`、`tools`，按安装顺序。 */
export interface EngineLayers {
  required: string[];
  optional: string[];
}

export interface CorrectionEngineInfo {
  id: string;
  ready: boolean;
  issues: ReadinessIssue[];
  layers?: EngineLayers;
}

/** 任务用哪个转写引擎。缺省（或整个字段缺省）为 `finesub`；引擎记在请求里，重试与续跑沿用。 */
export interface TranscriptionRequest {
  engine: string;
  /** 交给该引擎的选项，缺省为 `{}`。 */
  options: Record<string, unknown>;
}

export interface LocalSource {
  kind: "local_file";
  path: string;
  title: string;
  fingerprint?: string;
  video_id?: string;
  duration?: number;
}

export interface CloudSource {
  kind: "uploaded_audio";
  object_id: string;
  title: string;
  fingerprint?: string;
  duration?: number;
}

/** 用户导入的已有产物；解析与判型见 subtitles/assAxis.ts。 */
export interface TaskAxis {
  kind: "empty" | "ja" | "zh" | "bi";
  filename: string;
  /** Local-only Aeg source metadata marker; task snapshots preserve it for retry-safe projection. */
  aeg_source?: true;
  /** Local-only route marker: a Japanese ASS task started from the Aeg import path. */
  aeg_import?: true;
  /** Local-only result seed; the task request strips this before reaching NNK. */
  aeg_document?: AegStoredDocument;
  rows: Array<{
    t0: number; t1: number; ja: string; zh: string; spk: string;
    ass_event_ids?: Partial<Record<"ja" | "zh", string>>;
    /** Fallback lane Style when a projected result has no shared ASS source. */
    style?: Partial<Record<"ja" | "zh", string>>;
    source_ass_event_id?: string;
    source_ass_style?: string;
    /** ASS 轴的原事件，以及结果写回该事件的 lane。 */
    src?: string;
    bind?: unknown;
  }>;
  /** Local result-only data. taskAxisForRequest removes this before a provider starts. */
  source_styles?: string;
  /** Explicit choice for nonempty text the importer could not classify. */
  import_role?: SubtitleImportRole;
  /** ASS 轴的原文件：只随 setAxis 存到本机，投影出的文档以它为底写出 */
  ass?: unknown;
}

export const GPU_TIERS = ["auto", "cpu", "entry", "standard", "standard_large_vram", "high"] as const;
export type GpuTier = (typeof GPU_TIERS)[number];

/** 任务指定的知识主体：词条常驻每个纠错窗口，`knowledge=update` 时也是写回目标。 */
export interface KnowledgeSubject {
  /** 知识库里已有主体的 id；新建的主体没有，由 worker 在任务开始前建好（仅 `update`）。 */
  id?: string;
  kind: "streamer" | "work" | "topic";
  /** 源语言或官方名称；自动更新时用它把本次发现归到正确主体。 */
  subject: string;
  /** 逗号、顿号或换行分隔的常用名、旧名、译名。 */
  aliases: string;
  /** 帮助模型消歧的频道、作品、人物关系或领域说明。 */
  description: string;
}

export interface TaskRequest {
  schema: 1;
  provider: ProviderID;
  source: LocalSource | CloudSource;
  target: "raw-srt" | "final-srt" | "screen-text" | "screen-text-inpaint";
  language: string;
  device: string;
  /**
   * 显卡档位。FineSub 0.5.0 用它取代了按 GB 计的显存预算：档位说的是机器是什么，
   * 而不是花多少显存。`auto` 由引擎探测本机显卡，是出厂值；`high` 需要显卡自报
   * 24GB 以上，`auto` 最高只会选到 `standard_large_vram`。
   */
  gpu_tier: GpuTier;
  /**
   * 是否跑人声分离。关掉只在输入本身已是纯人声时才对：产物位置与格式不变
   * （`<stem>-vocal.ogg`，16 kHz 单声道），只是由源音直接转出。本地与云端都支持：
   * 云端关掉时在 CPU 上转出这条轨，不租分离用的 GPU。
   */
  separate: boolean;
  vocal_profile: "cost" | "quality";
  correction: {
    enabled: boolean;
    media: "text" | "audio" | "video";
    retrieval: "none" | "local" | "native";
    difficulty: "efficiency" | "intermediate" | "quality";
    fast: "auto" | "off";
    extra_info: string;
    extra_style: string;
    /** 整行语气词、附和留多少。缺省由引擎定：风格里写了按风格，没写就是标准。 */
    filler_tier?: "keep" | "standard" | "lean";
    /** 重试用尽的那一小段照收、继续往下跑。 */
    accept_flawed?: boolean;
    /** 弹幕怎么挑；缺省 `auto`。 */
    chat_condense?: "auto" | "decisions" | "llm" | "literal";
    /** 作品字幕与弹幕，只给模型参考；只在 `quality` 档的翻译任务里有。 */
    side_tracks?: SideTrack[];
  };
  /** FineSub 0.6.0 起 `collect` 更名为 `read`：只读取知识库，不再收集反馈。 */
  knowledge: "none" | "read" | "update";
  /** 最多 8 个。`read` 可不选（由模型按内容挑选条目），`update` 至少一个。 */
  knowledge_subjects?: KnowledgeSubject[];
  /**
   * 说话人分离（FineSub 0.6.0 `--diarize`），缺省即关闭。结果只决定每行放进哪条
   * 说话人轨，不改变字幕本身；两档「裁判」在 LLM 纠错阶段复核，只在最终字幕下有效。
   */
  diarization?: DiarizationRequest;
  cleanup_intermediate: boolean;
  /** 转写引擎。本机 FineSub 的请求除多这一个字段外与引入引擎选择之前相同。 */
  transcription?: TranscriptionRequest;
  /** 只在日文轴上出现：worker 据它跳过识别，直接补译文。其余轴型不进任务请求 */
  axis?: TaskAxis;
}

/** 一条参考轨：主播陪看的作品的字幕，或观众的弹幕（provider-spec 4.2）。 */
export interface SideTrack {
  kind: "media" | "chat";
  /** 本机文件的绝对路径；任务开始时 sidecar 另存一份。 */
  path: string;
  language: string;
  /** 给模型看的一句说明。 */
  label: string;
  /** 秒：文件的 0 秒在录像的哪里。 */
  offset: number;
  /** 仅作品字幕：录像里听不听得到它的声音。 */
  audio?: "present" | "absent" | "partial";
  /** 仅作品字幕：来源与可信程度，给模型看。 */
  reliability?: string;
}

export type DiarizationLevel = "off" | "acoustics" | "judge-text" | "judge-audio";

export interface DiarizationRequest {
  level: DiarizationLevel;
  /** 上游建议不设：多出来的轨往往是嘉宾或背景人声，上限一紧只会被并进真人的轨里。 */
  max_speakers?: number | null;
}

export interface TaskProjectionPolicy {
  resultMode: "replace" | "keep";
  targetDocumentID: string;
  expectedRevision: number | null;
  /** Machine NNK styles at result creation, persisted with local projection intent. */
  styles?: string;
  /** Whether result projection carries forward the current document's user state. */
  preserveUserState?: boolean;
}

export interface TaskProgress {
  completed: number;
  total: number | null;
  unit: string;
  message: string;
}

export interface TaskError {
  code: string;
  message: string;
  /** 停在一小段怎么重试都不行的地方：重试时可以带着它继续（`retry(id, { acceptFlawed: true })`）。 */
  can_accept_flawed?: boolean;
}

export interface TaskSnapshot {
  schema: 1;
  task_id: string;
  provider: ProviderID;
  /** 附加任务种类（例如 `screen-text` / `screen-text-inpaint`）；语音转写任务为空或 `"speech"`。 */
  kind?: string;
  state: TaskState;
  stage: string;
  progress: TaskProgress | null;
  engine: Pick<EngineIdentity, "version" | "commit">;
  /** 任务所用的转写引擎 ID。旧任务没有：本机的是 `finesub`，云端的是 `finesub-cloud`。 */
  transcription_engine?: string;
  /** 引擎增强的任务才有：台词由哪个云端引擎转写。 */
  transcription_rows?: string;
  requested_capabilities: Record<string, unknown>;
  effective_capabilities: Record<string, unknown>;
  error: TaskError | null;
  last_cursor: number;
  created_at: string;
  started_at?: string;
  /** 当前阶段的开始时间。旧任务和云端任务没有。 */
  stage_started_at?: string;
  /** 运行中需要用户处理的提示，直接显示在任务卡片上。 */
  notice?: string;
  updated_at: string;
}

export interface TaskListItem {
  snapshot: TaskSnapshot;
  media_id: string;
  title: string;
}

export interface TaskEvent {
  cursor: number;
  task_id: string;
  type: TaskEventType;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface TaskEventPage {
  schema: 1;
  task_id: string;
  events: TaskEvent[];
  next_cursor: number;
  state: TaskState;
}

export interface ArtifactEntry {
  uri: string;
  sha256: string;
  bytes: number;
}

/** 一次运行落盘的产物名。本地 worker 报告所有存在的文件，所以跑到哪一步就只有到那一步的产物。
 *  `transcript_json`、`correction_json` 是 Nonoka 自己的格式（投影只读它们）；其余是引擎的私有附件，
 *  核心不解析。云端媒体库只存 Nonoka 的格式和字幕：transcript_json、correction_json、raw_srt、final_srt。 */
export type ArtifactName =
  | "transcript_json"
  | "correction_json"
  | "vocal_audio"
  | "vad_json"
  | "vad_energy_npz"
  | "aligned_json"
  | "stable_json"
  | "raw_srt"
  | "translated_srt"
  | "annotated_csv"
  | "final_srt"
  | "metadata_json";

export interface ArtifactManifest {
  schema: 1;
  task_id: string;
  engine_commit: string;
  artifacts: Partial<Record<ArtifactName, ArtifactEntry>>;
}

export interface ExecutionProvider {
  capabilities(): Promise<Capabilities>;
  listTasks(): Promise<TaskListItem[]>;
  start(request: TaskRequest, options?: { bindDocumentAxis?: boolean }): Promise<TaskSnapshot>;
  status(taskId: string): Promise<TaskSnapshot>;
  events(taskId: string, afterCursor: number): Promise<TaskEventPage>;
  cancel(taskId: string): Promise<TaskSnapshot>;
  retry(taskId: string, options?: { acceptFlawed?: boolean }): Promise<TaskSnapshot>;
  resume(taskId: string): Promise<TaskSnapshot>;
  artifacts(taskId: string): Promise<ArtifactManifest>;
}
