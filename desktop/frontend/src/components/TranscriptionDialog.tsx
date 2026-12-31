import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Service } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/provider/index.js";
import type { MediaEntry } from "../bridge/library.ts";
import { defaultTaskRequest, rebindRequest, requestForTranscriptionEngine } from "../home/defaultRequest.ts";
import { engineLabelsSpeakers, engineOptionFields, engineOptions, type EngineOptionValues } from "../home/engineOptions.ts";
import { cloudAcceptsDuration } from "../home/executionAvailability.ts";
import { needsJudge, sideTrackProblem, sideTrackRequest, type SideTrackDraft } from "../home/sideTracks.ts";
import { CLOUD_TRANSCRIPTION_ENGINE, DEFAULT_TRANSCRIPTION_ENGINE, GPU_TIERS } from "../providers/types.ts";
import type { Capabilities, DiarizationLevel, GpuTier, KnowledgeSubject, TaskAxis, TaskRequest } from "../providers/types.ts";
import type { FineSubSettingsState } from "../bridge/settings.ts";
import type { ExecutionMode } from "../app/types.ts";
import { transcriptionEngineLabel } from "../app/format.ts";
import { QuotaHint } from "./QuotaHint.tsx";
import { baseEngine, BOOST_ENGINE } from "./engineChoices.ts";
import type { SettingsAnchor } from "../pages/SettingsPage.tsx";
import { CustomSelect } from "./CustomSelect.tsx";
import { SideTracksField } from "./SideTracksField.tsx";
import { sourceAxis, type AxisSource } from "./AssImportDialog.tsx";
import { AXIS_KIND_SHORT } from "../subtitles/assAxis.ts";
import { axisAssBinding } from "../subtitles/ass/opened.ts";
import { routeForTaskGroup, routeServesMedia, routeServesNativeSearch, type MediaCapability } from "./llmRouting.ts";
import "./TranscriptionDialog.css";

interface TranscriptionDialogProps {
  entry: MediaEntry;
  localReady: boolean;
  localCapabilities: Capabilities | null;
  cloudCapabilities: Capabilities | null;
  settings: FineSubSettingsState | null;
  localIssue?: string;
  cloudAuthenticated: boolean;
  cloudRemaining?: number;
  /** 设置页选定的转写引擎（`finesub-cloud` 即云端）；对话框不再让选，只显示它和去设置页的入口。 */
  transcriptionEngine: string;
  busy: boolean;
  error: string;
  onClose: () => void;
  onOpenSettings: (anchor: SettingsAnchor) => void;
  onOpenAccount: () => void;
  /** Axis imported on the home screen ("导入字幕文件"): the run fills it in */
  axisSource?: AxisSource;
  /** Back to the import dialog; without it the left button cancels */
  onBack?: () => void;
  onStart: (engine: ExecutionMode, request: TaskRequest, axis: TaskAxis | null) => Promise<void>;
  /** 批量处理：同一份设置画在页面里，开始时给每个视频各出一份请求。此时 `entry` 只用来占位。 */
  batch?: BatchSettings;
}

export interface BatchSettings {
  entries: MediaEntry[];
  /** 页面正显示着；切回来时重读知识库，别处新建的主体才选得到。 */
  visible: boolean;
  onEnqueue: (items: Array<{ entry: MediaEntry; request: TaskRequest }>) => void;
}

const languageOptions = [
  ["ja", "日语"],
  ["zh", "中文"],
  ["en", "英语"],
  ["ko", "韩语"],
  ["auto", "自动检测"],
] as const;

const knowledgeKindOptions: Array<{ value: KnowledgeSubject["kind"]; label: string }> = [
  { value: "streamer", label: "主播 / 频道" },
  { value: "work", label: "作品 / 节目" },
  { value: "topic", label: "其他知识主题" },
];

const emptyKnowledgeSubject = (): KnowledgeSubject => ({
  kind: "streamer",
  subject: "",
  aliases: "",
  description: "",
});

interface KnowledgeEntry {
  id: string;
  name: string;
  category: string;
  intro?: string;
}

/** 已选主体；`key` 只给 React 用：已有主体取 id，新建的草稿取本地序号。 */
interface PickedSubject {
  key: string;
  subject: KnowledgeSubject;
}

const pickEntry = (entry: KnowledgeEntry): PickedSubject => ({
  key: entry.id,
  subject: {
    id: entry.id,
    kind: entry.category === "streamer" ? "streamer" : "topic",
    subject: entry.name,
    aliases: "",
    description: entry.intro ?? "",
  },
});

const entryLabel = (entry: Pick<KnowledgeEntry, "category" | "name">) => `${entry.category === "streamer" ? "主播" : "通用"} · ${entry.name}`;

const ADD_KNOWLEDGE_SUBJECT = "";
const NEW_KNOWLEDGE_SUBJECT = "__new_knowledge_subject__";
// 与引擎 `MAX_KNOWLEDGE_SUBJECTS` 一致：每个纠错窗口都带着全部已选主体，所以这也是提示词体积的上限。
const MAX_KNOWLEDGE_SUBJECTS = 8;

const LLM_KEY_HINT = "尚未配置模型提供商：请到设置里选择提供商与全局模型并保存，否则无法进行 LLM 纠错、翻译与知识处理。";
const RETRIEVAL_KEY_HINT = "需要 Exa、Tavily 或 Gemini 免费池 Key 才能进行本地联网检索。";
const NATIVE_SEARCH_HINT = "请在设置里将「纠错与翻译」和「背景准备与资料研究」设为支持原生检索的模型，并配置对应 Key 或本地 CLI。";

// 说话人分离。每次打开对话框都从关闭开始，不沿用上次的选择。
// 与 `nonoka_x.model_install.DIARIZATION_MODEL_IDS` 一致：两个模型都就绪才能分离。
const DIARIZATION_MODEL_IDS = ["nemotron3", "speaker-embedding"];
// 复核不用单独的模型，用的就是「纠错与翻译」那一格：每个纠错窗多一次调用。
const DIARIZATION_JUDGE_HINT = "实验功能：由 LLM 模型复核说话人，每个窗口多一次调用；只在生成最终字幕时可用";


interface KeyLimits {
  llm: boolean;
  nativeSearch: boolean;
  retrieval: boolean;
  audio: boolean;
  video: boolean;
}

/** 一条轴动辄两三个小时，只有分秒会把「覆盖到 2:41:00」显示成「161:00」。 */
const clock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const tail = `${String(minutes % 60).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
  return minutes < 60 ? `${minutes}:${String(whole % 60).padStart(2, "0")}` : `${Math.floor(minutes / 60)}:${tail}`;
};

// 没有 N 卡的机器上 sidecar 只报一个 `cpu`，所以这里不必单独判断「有没有显卡」
function initialRequest(entry: MediaEntry, capabilities: Capabilities | null): TaskRequest {
  const request = defaultTaskRequest(entry);
  const device = capabilities?.devices[0]?.id;
  if (device) {
    request.device = device;
    // `auto` 会去探测一张不存在的卡，然后按显卡档位算资源预算——跑出来的结果没错
    // （设备意图优先），但预算是假的。选定 CPU 就把档位一起说清楚。
    if (device === "cpu") request.gpu_tier = "cpu";
  }
  return request;
}

/** 设备下拉项；显存只有显卡才有意义，CPU 那一项不挂 GB。 */
function deviceOptions(devices: Capabilities["devices"]): Array<{ value: string; label: string; hint?: string }> {
  // 读不到能力时的兜底：只能说「交给引擎选卡」。
  if (devices.length === 0) return [{ value: "cuda", label: "自动选择 NVIDIA GPU" }];
  return devices.map((device) => device.id === "cpu"
    ? { value: device.id, label: "CPU（不使用显卡）", hint: CPU_DEVICE_HINT }
    : { value: device.id, label: `${device.name} · ${Math.round(device.memory_mb / 1024)} GB` });
}

/** 把用不了的选项拉回可用值；无需改动时返回原对象。`correction` 是第二个分区整体能不能开。 */
function withinLimits(request: TaskRequest, limits: KeyLimits, correction: boolean): TaskRequest {
  const target = request.target === "final-srt" && !correction ? "raw-srt" : request.target;
  const media = (request.correction.media === "audio" && !limits.audio) || (request.correction.media === "video" && !limits.video)
    ? "text"
    : request.correction.media;
  const retrieval = (request.correction.retrieval === "local" && !limits.retrieval) || (request.correction.retrieval === "native" && !limits.nativeSearch)
    ? "none"
    : request.correction.retrieval;
  if (target === request.target && media === request.correction.media && retrieval === request.correction.retrieval) return request;
  return {
    ...request,
    target,
    correction: { ...request.correction, enabled: target === "final-srt", media, retrieval },
  };
}

// 档位名是引擎的（`finesub.speech.runtime.resources`），说明按上游对它们的定义写：
// `entry` 是「基础 GPU 加速」而不是「弱卡专用」，`auto` 探测本机显卡但最高只选到
// `standard_large_vram`，`high` 需要显卡自报 24GB 以上。顺序与 GPU_TIERS 一致，
// 少一个档位就会在这里露出来。
const GPU_TIER_LABELS: Record<GpuTier, string> = {
  auto: "自动检测（推荐）",
  cpu: "不使用显卡",
  entry: "入门 · 基础 GPU 加速",
  standard: "标准",
  standard_large_vram: "标准 · 大显存（12GB 起）",
  high: "高 · 需 24GB 以上",
};
const GPU_TIER_OPTIONS = GPU_TIERS.map((value) => ({ value, label: GPU_TIER_LABELS[value] }));

const RETRIEVAL_OPTIONS: Array<{ value: TaskRequest["correction"]["retrieval"]; label: string; disabled?: boolean; hint?: string }> = [
  { value: "none", label: "不检索" },
  { value: "local", label: "本地检索" },
  { value: "native", label: "模型原生检索" },
];
const MEDIA_SHORT: Record<TaskRequest["correction"]["media"], string> = { text: "参考文本", audio: "参考音频", video: "参考视频" };
const RETRIEVAL_SHORT: Record<TaskRequest["correction"]["retrieval"], string> = { none: "不检索", local: "本地检索", native: "原生检索" };

type FillerTier = NonNullable<TaskRequest["correction"]["filler_tier"]> | "";
const FILLER_OPTIONS: Array<{ value: FillerTier; label: string; hint?: string }> = [
  { value: "", label: "默认", hint: "知识库里的翻译风格写了档位就按它，没写就是「标准」" },
  { value: "keep", label: "保留", hint: "「うん」「へえ」这类整行附和都留下" },
  { value: "standard", label: "标准", hint: "删掉不带信息的整行附和；回答问话的应答、带情绪的感叹和口癖照留" },
  { value: "lean", label: "精简", hint: "整行的语气词和附和能删就删" },
];

/** 少量互斥选项直接平铺成一排按钮，比下拉少点一次。 */
function ChoiceRow<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean; hint?: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="choice-row transcription-block-fields">
      <span>{label}</span>
      <div role="radiogroup" aria-label={label}>
        {options.map((option) => (
          <button key={option.value} type="button" role="radio" aria-checked={value === option.value} className={value === option.value ? "on" : undefined}
            disabled={option.disabled} title={option.hint} onClick={() => onChange(option.value)}>{option.label}</button>
        ))}
      </div>
    </div>
  );
}

const FOLD_KEY = "nonoka.taskDialog.fold.";

/** 分区里不常改的选项收在这里；展开与否记在本机，下次打开照旧。 */
function Fold({ id, summary, children }: { id: string; summary: string; children: ReactNode }) {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(FOLD_KEY + id) === "1"; } catch { return false; } });
  const toggle = () => setOpen((current) => {
    try { localStorage.setItem(FOLD_KEY + id, current ? "0" : "1"); } catch { /* private mode */ }
    return !current;
  });
  return (
    <div className={`block-fold ${open ? "open" : ""}`.trim()}>
      <button type="button" className="block-fold-toggle" aria-expanded={open} onClick={toggle}>
        <span>更多选项</span>
        {!open && summary && <small>{summary}</small>}
        <i aria-hidden="true">›</i>
      </button>
      {open && <div className="block-fold-body">{children}</div>}
    </div>
  );
}

// 纯 CPU 能跑完整条流水线，但人声分离和 Whisper 都是重活：按核心数不同，耗时大致
// 是音频时长的十几到几十倍。不说清楚，用户只会以为卡死了。
const CPU_DEVICE_HINT = "无显卡时的运行方式；整条流水线仍然完整，但耗时通常是音频时长的十几到几十倍";

// 关掉分离不会报错，只会让识别质量整体塌掉——所以这里说清它是给什么输入用的。
const CHINESE_SOURCE_NOTE = "中文素材只做纠错和润色，不翻译。这条路径不读写知识库，翻译风格也不生效，所以这里不再显示它们。";

const SKIP_SEPARATION_HINT = "仅在输入本身就是纯人声（已分离的人声轨、录音棚干声）时关闭；该分离而没分离不会报错，只是识别质量整体下降";

export function TranscriptionDialog(props: TranscriptionDialogProps) {
  const {
    entry, localReady, localCapabilities, cloudCapabilities, settings, localIssue, cloudAuthenticated,
    cloudRemaining, transcriptionEngine, busy, error, onClose, onOpenSettings, onOpenAccount, axisSource, onBack, onStart, batch,
  } = props;
  const inPage = batch !== undefined;
  const onOpenRuntime = () => onOpenSettings("runtime");
  const onOpenKeys = () => onOpenSettings("correction");
  const primaryAction = useRef<HTMLButtonElement>(null);

  // Only empty and Japanese axes reach this dialog; Chinese and bilingual ones are imported as-is
  const axis: TaskAxis | null = useMemo(() => axisSource ? sourceAxis(axisSource) : null, [axisSource]);
  const axisParse = axisSource?.parse ?? null;
  const axisDecoded = axisSource?.decoded ?? null;
  // A Japanese axis skips recognition: only the translation runs, locally
  const translateOnly = axis?.kind === "ja";

  // 各段能不能跑，都从本机的分档就绪状态读：纠错与翻译永远在本机，云端转写的结果
  // 也要回到本机续跑（至少要渲染成字幕），所以本机的「续跑」档是云端转写的前提。
  const localStages = localCapabilities?.runtime?.stages ?? [];
  const stageIssue = (id: string): string => {
    const stage = localStages.find((item) => item.id === id);
    return stage && !stage.ready ? stage.issues[0]?.message || "尚未就绪" : "";
  };
  // 当前引擎来自设置页。`finesub-cloud` 交给云端 Provider，其余都在本机 Provider 下跑。
  const engine: ExecutionMode = transcriptionEngine === CLOUD_TRANSCRIPTION_ENGINE ? "cloud" : "local";
  const listedEngines = localCapabilities?.transcription_engines;
  const engineInfo = engine === "local" ? listedEngines?.find((item) => item.id === transcriptionEngine) ?? null : null;
  // 本机 GPU 引擎（FineSub）才有计算设备、显卡档位和说话人模型这些事。
  const localGpuEngine = engine === "local" && (engineInfo ? engineInfo.kind === "local-gpu" : transcriptionEngine === DEFAULT_TRANSCRIPTION_ENGINE);
  // 引擎增强：台词由哪家云端引擎转写。
  const boostRows = transcriptionEngine === BOOST_ENGINE ? baseEngine(transcriptionEngine, settings?.engineOptions) : "";
  const remoteAudio = engine === "cloud" || engineInfo?.kind === "cloud-api" || transcriptionEngine === BOOST_ENGINE;
  const engineLabel = boostRows ? transcriptionEngineLabel(transcriptionEngine, boostRows) : engineInfo?.label ?? (engine === "cloud" ? "Whisper 工程（云端）" : transcriptionEngineLabel(transcriptionEngine));
  const fineSubLocalUnavailable = !localCapabilities
    ? "本地服务尚未启动"
    : localReady ? "" : localIssue || "本地运行环境尚未就绪";
  // 没装纠错包时续跑档报 missing_engine，但原始字幕由核心自己渲染（4.6 第 33 条）：
  // 它只挡纠错与翻译（那一格看 final-srt 档），不挡转写到原始字幕。
  const correctionPackageMissing = localStages.find((item) => item.id === "harness")?.issues
    .some((issue) => issue.code === "missing_engine") === true;
  const harnessIssue = !localCapabilities
    ? "本地服务尚未启动"
    : correctionPackageMissing ? "" : stageIssue("harness");
  // 列出了引擎、当前引擎却不在其中：它的包被移除了，FineSub 也一样。
  const localEngineGone = engine === "local" && listedEngines !== undefined && engineInfo === null;
  // FineSub 照旧看整体就绪；其他本机引擎看它自己的就绪，再加上转写之后的续跑档。
  // 引擎不在列表里（包被移除）不静默换成别的：拦下，指回设置页。
  const localUnavailable = localCapabilities && localEngineGone ? `转写引擎「${engineLabel}」不可用（可能已被移除），请到设置里重新选择`
    : transcriptionEngine === DEFAULT_TRANSCRIPTION_ENGINE ? fineSubLocalUnavailable
      : !localCapabilities ? "本地服务尚未启动"
        : !engineInfo ? `转写引擎「${engineLabel}」不可用，请到设置里重新选择`
          : !engineInfo.ready ? engineInfo.issues[0]?.message || `${engineLabel} 尚未就绪`
            : harnessIssue;
  // 批量时超长的视频在选择列表里就不让勾，不在这里拦整批。
  const cloudDurationExceeded = !inPage && !cloudAcceptsDuration(entry.duration);
  const cloudUnavailable = !cloudAuthenticated
    ? "需要先登录云端账户"
    : cloudDurationExceeded
      ? `视频时长 ${clock(entry.duration)}，超过云端 2 小时上限`
      : harnessIssue ? `云端识别结果要回到本机继续处理：${harnessIssue}` : "";
  const engineIssue = (engine: ExecutionMode) => engine === "local" ? localUnavailable : cloudUnavailable;
  const [request, setRequest] = useState<TaskRequest>(() => initialRequest(entry, localCapabilities));
  const [knowledgeEntries, setKnowledgeEntries] = useState<KnowledgeEntry[]>([]);
  const [pickedSubjects, setPickedSubjects] = useState<PickedSubject[]>([]);
  const draftCounter = useRef(0);
  const [knowledgeLoading, setKnowledgeLoading] = useState(false);
  const [knowledgeLoaded, setKnowledgeLoaded] = useState(false);
  const [knowledgeLoadError, setKnowledgeLoadError] = useState("");
  const engineCapabilities = engine === "local" ? localCapabilities : cloudCapabilities;
  // 纠错相关的能力看本机：无论谁转写，纠错、翻译和知识库都在本机跑。
  const supportsVideo = localCapabilities?.features.video_multimodal === true;
  const supportsKnowledge = localCapabilities?.features.knowledge === true;
  const finalOutput = request.target === "final-srt";
  // 空轴 / 日文轴的 ASS：每行记下写回哪条事件；空轴只跑原始转写（raw-srt）时没有译文，写回原文轨
  const runAxis: TaskAxis | null = useMemo(() => {
    if (!axis || !axisDecoded || (axis.kind !== "empty" && axis.kind !== "ja")) return axis;
    if (!axis.rows.some(row => row.src)) return axis;
    const targetLang = axis.kind === "empty" && !finalOutput ? "ja" : undefined;
    const bound = axisAssBinding(axis.filename, axisDecoded, axis.rows, axis.kind, targetLang);
    return { ...axis, rows: bound.rows, ass: bound.file };
  }, [axis, axisDecoded, finalOutput]);
  // 引擎对中文素材只纠错、不翻译（日文轴另说，它只有翻译这一件事）。选项留在 state 里不动，
  // 改回别的语言时还在；发请求时才收掉。选「自动检测」事先判断不了，交给引擎，编辑器按实际结果显示。
  const chineseSource = request.language === "zh" && !translateOnly;
  const knowledgeActive = supportsKnowledge && finalOutput && request.knowledge !== "none" && !chineseSource;
  const knowledgeWrites = knowledgeActive && request.knowledge === "update";
  const devices = localCapabilities?.devices ?? [];
  const cpuOnly = (localCapabilities?.runtime?.warnings ?? []).some(
    (warning) => warning.code === "missing_gpu" || warning.code === "gpu_driver_outdated",
  );
  const speakers = axisParse && axisParse.speakers.length >= 2 ? axisParse.speakers : [];
  const [diarizationChoice, setDiarizationChoice] = useState<DiarizationLevel>("off");
  const [asrOptions, setAsrOptions] = useState<EngineOptionValues>({});
  const [sideTracks, setSideTracks] = useState<SideTrackDraft[]>([]);

  const limits = useMemo((): KeyLimits => {
    // 读不到本地设置时不做限制，避免误锁死；真不能跑时任务会在启动那一刻被本机拒绝。
    const keys = settings;
    // 音视频窗看的是「谁来答」，而自引擎 0.5.0 起答的人只有一个：钉住的模型组
    // 替换整条链，后面不再挂任何兜底。所以这里问的是选中的那个模型自己收不收，
    // 与有没有 Gemini Key 无关。引擎 0.6.0 起只剩纠错窗读媒体：本地检索的请求轮
    // 与交付在同一条对话里、由同一个模型完成，所以只看「纠错与翻译」这一格。
    const serves = (capability: MediaCapability) => !keys || routeServesMedia(keys.modelRouting, "correction", capability, keys);
    return {
      // 只认已保存的全局模型：装了 codex CLI、或在设置里选了却没保存，都不算配置好。
      // 这一项不放宽：读不到设置就当没配，纠错与翻译不许打开。
      llm: keys?.llmReady === true,
      nativeSearch: !keys || ["correction", "research"].every((routeID) => routeServesNativeSearch(keys.modelRouting, routeID)),
      retrieval: !keys || keys.retrievalKeyConfigured,
      audio: serves("supportsAudio"),
      // 纯音频素材没有画面可看；引擎遇到也会自己降级成音频，这里提前拦住免得白选。
      video: supportsVideo && serves("supportsVideo") && (inPage || !entry.audioOnly),
    };
  }, [entry.audioOnly, inPage, settings, supportsVideo]);

  // 第二个分区能不能打开：本地服务没起来时连设置都读不到，先说这个；再看模型配了没有，
  // 最后看本机的纠错档（含续跑依赖）是否就绪。
  const correctionIssue = !localCapabilities
    ? "本地服务尚未启动"
    : !limits.llm ? LLM_KEY_HINT : stageIssue("final-srt");
  const correctionAvailable = correctionIssue === "";
  // 缺的是模型配置就去设置页的模型配置，其余（续跑依赖等）去设置页的运行环境。
  const correctionNeedsKeys = localCapabilities !== null && (!limits.llm
    || localStages.find((item) => item.id === "final-srt")?.issues.some((issue) => issue.code === "missing_llm_key") === true);

  // 说话人分离：轴里已经标了说话人时以轴为准，不再分离；日文轴不跑识别，也就无从分离。
  const diarizationAvailable = !translateOnly && speakers.length === 0 && engineCapabilities?.features.diarization === true
    && (engineInfo?.features.diarization_levels ?? ["acoustics"]).some((level) => level !== "off");
  // 引擎声明的档位；没声明（云端）就是全部。
  const levelOffered = (level: DiarizationLevel) => !engineInfo || engineInfo.features.diarization_levels.includes(level);
  // 语言同理：声明了列表才限制，空列表表示不限。
  const languageOffered = (language: string) => !engineInfo || engineInfo.features.languages.length === 0 || engineInfo.features.languages.includes(language);
  // 人声分离：云端 FineSub 与本机 FineSub 都做；其他引擎按声明。
  const separationOffered = engine === "cloud" || (engineInfo?.features.separate ?? localGpuEngine);
  // 本地模型没下载时不让选：先到设置页「运行环境」下载 Whisper 模型层。只有本机的 Whisper 工程要这两个模型。
  // 没报 optional_models（服务未连接）时无从判断，按已安装处理，不在这里拦。
  const optionalModels = localCapabilities?.runtime?.managed?.optional_models ?? [];
  const diarizationModelsMissing = transcriptionEngine === DEFAULT_TRANSCRIPTION_ENGINE && optionalModels.length > 0
    && DIARIZATION_MODEL_IDS.some((id) => optionalModels.find((item) => item.id === id)?.state !== "ready");
  const diarizationSelectable = diarizationAvailable && !diarizationModelsMissing;
  // 裁判在 LLM 纠错阶段运行，要读说话人时间线；云端转写会把时间线连同 stable.json 一起交回本机，
  // 所以两种引擎都能复核。
  const judgeTextAllowed = finalOutput && levelOffered("judge-text");
  const judgeAudioAllowed = finalOutput && limits.audio && levelOffered("judge-audio");
  // 引擎自带说话人时不显示「说话人分离」，直接用它的标注；复核移到「纠错与翻译」的更多选项。
  const ownSpeakers = engineLabelsSpeakers(transcriptionEngine, engineInfo);
  const diarization: DiarizationLevel = !diarizationSelectable ? "off"
    : diarizationChoice === "judge-audio" && !judgeAudioAllowed ? (judgeTextAllowed ? "judge-text" : "acoustics")
      : diarizationChoice === "judge-text" && !judgeTextAllowed ? "acoustics"
        : ownSpeakers && diarizationChoice === "off" ? "acoustics"
          : diarizationChoice;
  const judging = diarization === "judge-text" || diarization === "judge-audio";
  const diarizationOnCpu = localGpuEngine && !ownSpeakers && (cpuOnly || request.device === "cpu");
  const diarizationNote = diarizationAvailable && diarizationModelsMissing ? "说话人分离要用的模型还没装，请先在「设置 → 运行环境」下载 Whisper 模型层"
    : diarization === "off" ? ""
      : diarizationOnCpu ? "本次在 CPU 上运行，约为音频时长的五分之一" : "";

  /** 音视频不可用时，按已保存的纠错路由说明原因。 */
  const mediaHint = useCallback((capability: MediaCapability): string => {
    const label = capability === "supportsAudio" ? "音频" : "视频多模态";
    if (!settings) return `当前模型不支持${label}。`;
    const route = routeForTaskGroup(settings.modelRouting, "correction");
    // 挡住的是配额还是能力？免费池那条与能力位无关，而且现在改 Key 也救不回来：
    // 钉住的是免费池那个目标本身，换 Key 不会换掉它。所以这句指向的是改这一格，
    // 不再是「去设置里填付费 Key」。排在前面，否则会落到下面那句、把用户支去
    // 「改用支持的模型」——而他选的模型明明声明了支持，照着改不会有任何效果。
    if (route.provider === "gemini-free") {
      return `Gemini 免费池不承担${label}窗：整段媒体要先传上 Files API，免费额度下极易撞上 503 与超时，而钉住的模型后面已经没有兜底接手。请到设置里把「纠错与翻译」改指到付费池的 Gemini 模型，或指到自带${label}能力的本地 CLI 模型（例如本地 Antigravity 的 Gemini 3.7 Flash）。`;
    }
    if (!routeServesMedia(settings.modelRouting, "correction", capability, settings)) {
      if (route.provider === "openai-compat") {
        return capability === "supportsAudio"
          ? "OpenAI 兼容提供商不支持单独音频纠错。"
          : "请在设置中为 OpenAI 兼容提供商保存本机回环地址，加载视觉模块并开启「支持视频画面纠错」（仅参考画面，不含音频）。";
      }
      return `「纠错与翻译」当前使用的模型不支持${label}：引擎 0.5.0 起，钉住的模型做不了的调用会直接失败而不是改走别人，所以请到设置里把这一格改指到支持${label}的模型（例如本地 Antigravity 的 Gemini 3.7 Flash，或付费池的 Gemini）。`;
    }
    return `当前模型不支持${label}。`;
  }, [settings]);

  const summary = useMemo(() => {
    if (axis && translateOnly) return `直接翻译导入的 ${axis.rows.length} 条字幕，不重新识别`;
    const heard = request.language === "auto" ? "识别语音（自动判断语言）" : `识别${languageOptions.find(([id]) => id === request.language)?.[1] ?? request.language}`;
    const output = !finalOutput ? "输出原始字幕" : chineseSource ? "AI 纠错润色" : "AI 纠错并翻译成中文";
    const extras = [axis && "套用导入的时间轴", diarization !== "off" && "标出说话人"].filter(Boolean);
    return `${engineLabel} ${heard} → ${output}${extras.length ? `，${extras.join("、")}` : ""}`;
  }, [axis, chineseSource, diarization, engineLabel, finalOutput, request.language, translateOnly]);

  const back = onBack ?? onClose;

  useEffect(() => {
    if (inPage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (busy) return;
      if (event.key === "Escape") {
        event.preventDefault();
        back();
        return;
      }
      if (event.key !== "Enter" || event.defaultPrevented) return;
      // 回车开始任务。焦点在按钮上时浏览器自己会点它，在下拉或输入框里时
      // 回车另有含义（CustomSelect 已经 preventDefault 过），两种都不能再抢。
      const tag = event.target instanceof HTMLElement ? event.target.tagName : "";
      if (tag === "BUTTON" || tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
      const action = primaryAction.current;
      if (action && !action.disabled) {
        event.preventDefault();
        action.click();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [back, busy, inPage]);

  // The start button takes focus: Enter starts, screen readers begin there
  useEffect(() => {
    if (!inPage) primaryAction.current?.focus({ preventScroll: true });
  }, [inPage]);

  // 批量页一直挂着：本地服务重启、改模型配置期间纠错会暂时不可用，恢复后要自动开回来。
  const correctionDropped = useRef(false);
  useEffect(() => {
    if (inPage && !correctionAvailable && finalOutput) correctionDropped.current = true;
    const restore = correctionAvailable && correctionDropped.current;
    if (restore) correctionDropped.current = false;
    setRequest((current) => withinLimits(restore
      ? { ...current, target: "final-srt", correction: { ...current.correction, enabled: true } }
      : current, limits, correctionAvailable));
  }, [correctionAvailable, finalOutput, inPage, limits]);

  // 读取与写回共用一份列表：在两者间切换不重新拉取，也就不会冲掉已选的主体和草稿。
  const shown = batch?.visible ?? true;
  useEffect(() => {
    if (!knowledgeActive || !shown) return;
    let cancelled = false;
    setKnowledgeLoading(true);
    setKnowledgeLoaded(false);
    setKnowledgeLoadError("");
    void (Service.Knowledge({ action: "list" }) as unknown as Promise<{ entries: KnowledgeEntry[] }>).then((data) => {
      if (cancelled) return;
      const entries = data.entries.filter((item) => item.category === "streamer" || item.category === "common");
      setKnowledgeEntries(entries);
      // 已选的主体可能在这期间被删掉了：留着只会让任务一开跑就失败。
      setPickedSubjects((current) => current.filter((item) => !item.subject.id || entries.some((entry) => entry.id === item.subject.id)));
      setKnowledgeLoaded(true);
    }).catch((value) => {
      if (cancelled) return;
      setKnowledgeEntries([]);
      setKnowledgeLoadError(value instanceof Error ? value.message : String(value));
      setKnowledgeLoaded(true);
    }).finally(() => { if (!cancelled) setKnowledgeLoading(false); });
    return () => { cancelled = true; };
  }, [knowledgeActive, shown]);

  // 知识库还是空的、又要写回：没有可选的，直接给出第一条主体的草稿。
  useEffect(() => {
    if (knowledgeWrites && knowledgeLoaded && knowledgeEntries.length === 0) {
      setPickedSubjects((current) => current.length > 0 ? current : [{ key: `draft-${++draftCounter.current}`, subject: emptyKnowledgeSubject() }]);
    }
  }, [knowledgeEntries.length, knowledgeLoaded, knowledgeWrites]);

  // A Japanese axis can only be translated: raw-srt would be refused as invalid_axis.
  // 纠错开不了（比如没配模型）时不强开：开始按钮本来就拦着，开关不该显示成打开。
  useEffect(() => {
    if (!translateOnly || !correctionAvailable) return;
    setRequest((current) => current.target === "final-srt" ? current : {
      ...current,
      target: "final-srt",
      // 纠错参考默认退回纯文本：原文是人写的、已经校对过，再切一遍音频窗只是
      // 多花钱多花时间，需要时用户自己往上加。
      correction: { ...current.correction, enabled: true, media: "text" },
    });
  }, [correctionAvailable, translateOnly]);

  const setCorrection = (on: boolean) => {
    if (on && !correctionAvailable) return;
    setRequest((current) => ({
      ...current,
      target: on ? "final-srt" : "raw-srt",
      correction: { ...current.correction, enabled: on },
    }));
  };

  const setKnowledge = (knowledge: TaskRequest["knowledge"]) => {
    setRequest((current) => ({ ...current, knowledge }));
    // 只读时建不了新主体：草稿留着也发不出去，干脆收起。
    if (knowledge !== "update") setPickedSubjects((current) => current.filter((item) => item.subject.id));
  };

  const addKnowledgeSubject = (choice: string) => {
    if (choice === ADD_KNOWLEDGE_SUBJECT) return;
    if (choice === NEW_KNOWLEDGE_SUBJECT) {
      setPickedSubjects((current) => [...current, { key: `draft-${++draftCounter.current}`, subject: emptyKnowledgeSubject() }]);
      return;
    }
    const entry = knowledgeEntries.find((item) => item.id === choice);
    if (entry) setPickedSubjects((current) => current.some((item) => item.key === entry.id) ? current : [...current, pickEntry(entry)]);
  };

  const removeKnowledgeSubject = (key: string) => {
    setPickedSubjects((current) => current.filter((item) => item.key !== key));
  };

  const updateDraftSubject = (key: string, patch: Partial<KnowledgeSubject>) => {
    setPickedSubjects((current) => current.map((item) => item.key === key ? { ...item, subject: { ...item.subject, ...patch } } : item));
  };

  // 只有写回时才可能有草稿；只读模式下发出去的只有已有主体。
  const knowledgeSubjects = knowledgeActive
    ? pickedSubjects.filter((item) => knowledgeWrites || item.subject.id).map((item) => item.subject)
    : [];
  const pickedExisting = pickedSubjects.filter((item) => item.subject.id);
  const pickedDrafts = knowledgeWrites ? pickedSubjects.filter((item) => !item.subject.id) : [];
  const subjectsFull = knowledgeSubjects.length >= MAX_KNOWLEDGE_SUBJECTS;
  const subjectOptions = knowledgeEntries.filter((entry) => !pickedSubjects.some((item) => item.key === entry.id));

  // 日文轴不跑识别，引擎无从谈起，只看纠错能不能开；其余情况先要选中的引擎能转写。
  // 写回必须有目标：至少一个主体，且每条新建草稿都填了名称。
  const knowledgeSubjectMissing = knowledgeWrites && (
    !knowledgeLoaded || knowledgeSubjects.length === 0 || knowledgeSubjects.some((item) => !item.subject.trim())
  );
  // 参考轨只给翻译任务；批量时每个视频的文件不同，不在这里选。
  const sideTracksOffered = finalOutput && !chineseSource && !inPage;
  const activeSideTracks = sideTracksOffered ? sideTracks : [];
  // 录像里听得到作品的声音，就要有复核来分清哪些是作品台词。
  const judgeMissing = needsJudge(activeSideTracks) && !judging;
  const optionFields = translateOnly ? [] : engineOptionFields(transcriptionEngine);
  const runsOn: ExecutionMode = translateOnly ? "local" : engine;
  const startBlocked = busy
    || (translateOnly ? !correctionAvailable : engineIssue(engine) !== "")
    || (finalOutput && !correctionAvailable)
    || knowledgeSubjectMissing
    || judgeMissing
    || activeSideTracks.some((track) => sideTrackProblem(track) !== "");
  // 引擎记进请求（见 requestForTranscriptionEngine）：选 FineSub 时请求与第一阶段相同。
  const startRequest: TaskRequest = requestForTranscriptionEngine(transcriptionEngine, {
    ...request,
    knowledge: finalOutput && !chineseSource ? request.knowledge : "none",
    knowledge_subjects: knowledgeSubjects,
    correction: {
      ...request.correction,
      ...(chineseSource ? { extra_style: "", filler_tier: undefined } : {}),
      ...(activeSideTracks.length ? { side_tracks: sideTrackRequest(activeSideTracks) } : {}),
    },
    ...(diarization !== "off" ? { diarization: { level: diarization } } : {}),
  }, entry, translateOnly, { ...engineOptions(transcriptionEngine, asrOptions), ...(boostRows ? { rows: boostRows } : {}) });
  const uploadingCloudAudio = busy && runsOn === "cloud";

  const enqueue = () => {
    if (!batch) return;
    batch.onEnqueue(batch.entries.map((item) => {
      // 纯音频没有画面，「参考视频」退成参考音频，模型听不了就只看文本。
      const media = item.audioOnly && startRequest.correction.media === "video" ? limits.audio ? "audio" : "text" : startRequest.correction.media;
      return { entry: item, request: rebindRequest({ ...startRequest, correction: { ...startRequest.correction, media } }, item) };
    }));
  };

  const localBadge = localUnavailable ? "未就绪" : localGpuEngine && cpuOnly ? "可用 · CPU" : "可用";
  const cloudBadge = !cloudAuthenticated ? "未登录" : cloudDurationExceeded ? "时长超限" : harnessIssue ? "需本机环境"
    : cloudRemaining === undefined ? "已登录" : `剩余 ${cloudRemaining} 次`;
  const chosenIssue = engineIssue(engine);
  // 折叠时在按钮上露出当前取值，不展开也知道里面是什么
  const asrFoldSummary = [
    localGpuEngine && (request.device === "cpu" ? "CPU 运行" : "显卡加速"),
    separationOffered && (request.separate ? "人声分离" : "不分离人声"),
    optionFields.length > 0 && (Object.keys(engineOptions(transcriptionEngine, asrOptions)).length ? "已改动转写选项" : "字幕长度、补漏、对齐"),
  ].filter(Boolean).join(" · ");
  const llmFoldSummary = [
    MEDIA_SHORT[request.correction.media],
    RETRIEVAL_SHORT[request.correction.retrieval],
    ownSpeakers && judging && "复核说话人",
    !chineseSource && request.correction.extra_style.trim() && "已填翻译风格",
  ].filter(Boolean).join(" · ");
  const correctionTitle = chineseSource ? "纠错与润色" : "纠错与翻译";

  const localVisionOnly = Boolean(
    settings && routeForTaskGroup(settings.modelRouting, "correction").provider === "openai-compat",
  );
  const videoOptionLabel = localVisionOnly ? "视频画面（仅参考画面，不含音频）" : "视频多模态";
  const videoOptionHint = !limits.video
    ? (entry.audioOnly ? "纯音频素材没有画面" : mediaHint("supportsVideo"))
    : localVisionOnly
      ? "仅参考画面，不含音频；上游窗口视频最高按 0.25 fps（每 4 秒 1 帧）采样，默认每窗最多 12 帧，长窗口实际采样会更稀疏。"
      : undefined;

  const settingsBody = (
    <div className="transcription-settings">
      <section className="transcription-block" aria-labelledby="transcription-block-asr">
        <header className="transcription-block-head">
          <span className="transcription-block-index" aria-hidden="true">1</span>
          <strong id="transcription-block-asr">转写</strong>
        </header>
        {translateOnly ? (
          <p className="transcription-note">已导入原文，跳过转写。</p>
        ) : <>
          <div className={`current-engine ${chosenIssue ? "unavailable" : ""}`.trim()}>
            <span className={`execution-icon ${remoteAudio ? "cloud" : "local"}`} aria-hidden="true">{remoteAudio ? "☁" : "⌁"}</span>
            <span className="current-engine-copy">
              <small>转写引擎</small>
              <strong>{engineLabel}</strong>
            </span>
            <em>{engine === "cloud" ? cloudBadge : localBadge}</em>
            <button type="button" className="quiet-button" onClick={() => onOpenSettings("engine")}>更换</button>
          </div>
          {chosenIssue && <p className="option-unavailable">{chosenIssue}{engine === "cloud" && !cloudAuthenticated
            ? <button onClick={onOpenAccount}>前往登录</button>
            : localGpuEngine || engine === "cloud"
              ? <button onClick={onOpenRuntime}>检查运行环境</button>
              : <button onClick={() => onOpenSettings("engine")}>前往设置</button>}</p>}

          <ChoiceRow label="原始语言" value={request.language} options={languageOptions.map(([value, label]) => ({ value, label, disabled: !languageOffered(value), hint: languageOffered(value) ? undefined : `${engineLabel} 不支持这种语言` }))} onChange={(language) => setRequest((current) => ({ ...current, language }))} />

          {!ownSpeakers && <div className="form-grid transcription-block-fields">
            <label>说话人分离<CustomSelect value={diarization} disabled={!diarizationSelectable} options={[
              { value: "off" as const, label: "关闭" },
              { value: "acoustics" as const, label: "按声音区分说话人", disabled: !levelOffered("acoustics") },
              { value: "judge-text" as const, label: "声音 + 文本复核（实验）", disabled: !judgeTextAllowed, hint: DIARIZATION_JUDGE_HINT },
              { value: "judge-audio" as const, label: "声音 + 音频复核（实验）", disabled: !judgeAudioAllowed, hint: finalOutput && !limits.audio ? mediaHint("supportsAudio") : DIARIZATION_JUDGE_HINT },
            ]} onChange={setDiarizationChoice} /></label>
          </div>}
          {diarizationNote && <p className="transcription-note">{diarizationNote}{diarizationModelsMissing && <button type="button" className="inline-link" onClick={onOpenRuntime}>前往下载</button>}</p>}

          {(localGpuEngine || separationOffered || optionFields.length > 0) && <Fold id="asr" summary={asrFoldSummary}>
            <div className="form-grid">
              {localGpuEngine && <label>计算设备<CustomSelect value={request.device} options={deviceOptions(devices)} onChange={(device) => setRequest((current) => ({ ...current, device, gpu_tier: device === "cpu" ? "cpu" : current.gpu_tier === "cpu" ? "auto" : current.gpu_tier }))} /></label>}
              {localGpuEngine && <label>显卡档位<CustomSelect value={request.gpu_tier} options={GPU_TIER_OPTIONS} onChange={(gpu_tier) => setRequest((current) => ({ ...current, gpu_tier }))} /></label>}
              {optionFields.map((field) => <label key={field.name}>{field.label}<CustomSelect value={asrOptions[field.name] ?? field.initial} options={field.choices} onChange={(value) => setAsrOptions((current) => ({ ...current, [field.name]: value }))} /></label>)}
              {separationOffered && <label>人声分离<CustomSelect value={request.separate ? "on" : "off"} options={[{ value: "on", label: "开启" }, { value: "off", label: "关闭（输入已是纯人声）", hint: SKIP_SEPARATION_HINT }]} onChange={(value) => setRequest((current) => ({ ...current, separate: value === "on" }))} /></label>}
            </div>
          </Fold>}
        </>}
      </section>

      <section className={`transcription-block ${finalOutput ? "" : "collapsed"}`.trim()} aria-labelledby="transcription-block-llm">
        <header className="transcription-block-head">
          <span className="transcription-block-index" aria-hidden="true">2</span>
          <strong id="transcription-block-llm">{correctionTitle}</strong>
          <label className="block-switch" title={correctionIssue || undefined}>
            <input type="checkbox" role="switch" aria-label={correctionTitle} checked={finalOutput} disabled={translateOnly || !correctionAvailable} onChange={(event) => setCorrection(event.target.checked)} />
            <i aria-hidden="true" />
          </label>
        </header>
        {!correctionAvailable && <p className="option-unavailable">{correctionIssue}{correctionNeedsKeys
          ? <button onClick={onOpenKeys}>前往配置</button>
          : <button onClick={onOpenRuntime}>检查运行环境</button>}</p>}

        {finalOutput && <>
          {chineseSource && <p className="transcription-note">{CHINESE_SOURCE_NOTE}</p>}
          {knowledgeActive && <section className="transcription-section knowledge-subject-section">
            <div className="knowledge-subject-picker">
              <label>知识主体<CustomSelect
                value={ADD_KNOWLEDGE_SUBJECT}
                disabled={knowledgeLoading || subjectsFull}
                options={[
                  { value: ADD_KNOWLEDGE_SUBJECT, label: knowledgeLoading ? "正在读取知识库…" : subjectsFull ? `最多选择 ${MAX_KNOWLEDGE_SUBJECTS} 个` : "添加知识主体…", disabled: true },
                  ...subjectOptions.map((entry) => ({ value: entry.id, label: entryLabel(entry), hint: entry.intro || undefined })),
                  ...(knowledgeWrites ? [{ value: NEW_KNOWLEDGE_SUBJECT, label: "＋ 新建知识主体" }] : []),
                ]}
                onChange={addKnowledgeSubject}
              /></label>
              <label className="cleanup-check knowledge-update-check" title="任务结束后把新发现的人名、术语写回所选主体">
                <input type="checkbox" checked={knowledgeWrites} onChange={(event) => setKnowledge(event.target.checked ? "update" : "read")} />
                <span><strong>更新知识库</strong></span>
              </label>
            </div>
            {pickedExisting.length > 0 && <ul className="knowledge-subject-chips" aria-label="已选知识主体">
              {pickedExisting.map((item) => (
                <li key={item.key} title={item.subject.description || undefined}>
                  <span>{entryLabel({ category: item.subject.kind === "streamer" ? "streamer" : "common", name: item.subject.subject })}</span>
                  <button type="button" aria-label={`移除 ${item.subject.subject}`} onClick={() => removeKnowledgeSubject(item.key)}>×</button>
                </li>
              ))}
            </ul>}
            {knowledgeLoadError && <p className="knowledge-load-warning">{knowledgeWrites ? `知识库列表读取失败，仍可新建主体：${knowledgeLoadError}` : `知识库列表读取失败：${knowledgeLoadError}`}</p>}
            {knowledgeWrites && knowledgeLoaded && knowledgeSubjects.length === 0 && <p className="knowledge-required-hint">请至少选择或新建一个知识主体，作为新知识的写回目标。</p>}
          </section>}

          {pickedDrafts.map((item) => {
            const draft = item.subject;
            return <section key={item.key} className="transcription-section knowledge-context-card">
              <div className="knowledge-context-head">
                <span className="knowledge-context-icon" aria-hidden="true">⌁</span>
                <span>
                  <strong>新建知识主体</strong>
                  <small>任务开始前建好词条，引导模型把新发现归到正确主体</small>
                </span>
                <span className="knowledge-context-actions">
                  <em>名称必填</em>
                  <button type="button" className="knowledge-context-remove" aria-label="移除这个新建主体" onClick={() => removeKnowledgeSubject(item.key)}>×</button>
                </span>
              </div>
              <div className="knowledge-context-grid">
                <label>主体类型<CustomSelect value={draft.kind} options={knowledgeKindOptions} onChange={(kind) => updateDraftSubject(item.key, { kind })} /></label>
                <label>知识主体名称<input required maxLength={120} aria-invalid={!draft.subject.trim() || undefined} placeholder={draft.kind === "streamer" ? "例如：主播或频道的官方名称" : draft.kind === "work" ? "例如：作品、系列或节目名" : "例如：组织、游戏或专题名称"} value={draft.subject} onChange={(event) => updateDraftSubject(item.key, { subject: event.target.value })} /></label>
                <label>别名 / 常用译名<input maxLength={300} placeholder="多个名称可用顿号或逗号分隔（可选）" value={draft.aliases} onChange={(event) => updateDraftSubject(item.key, { aliases: event.target.value })} /></label>
                <label className="knowledge-context-description">主体说明<textarea rows={2} maxLength={1200} placeholder="频道定位、所属团体、作品背景等（可选）" value={draft.description} onChange={(event) => updateDraftSubject(item.key, { description: event.target.value })} /></label>
              </div>
              {!draft.subject.trim() && <p className="knowledge-required-hint">填写知识主体名称后才能开始任务。</p>}
            </section>;
          })}

          <div className="prompt-grid single-column transcription-block-fields">
            <label>背景信息<textarea rows={2} maxLength={4000} placeholder="人物、节目、专有名词等，帮 AI 认对名字（可选）" value={request.correction.extra_info} onChange={(event) => setRequest((current) => ({ ...current, correction: { ...current.correction, extra_info: event.target.value } }))} /></label>
          </div>

          {!chineseSource && <ChoiceRow label="语气词" value={(request.correction.filler_tier ?? "") as FillerTier} options={FILLER_OPTIONS}
            onChange={(tier) => setRequest((current) => ({ ...current, correction: { ...current.correction, filler_tier: tier || undefined } }))} />}

          {sideTracksOffered && <SideTracksField tracks={sideTracks} language={request.language} onChange={setSideTracks} />}
          {judgeMissing && <p className="option-unavailable">录像里听得到作品的声音时，要开启说话人复核，才分得清哪些是作品台词。
            {diarizationSelectable && judgeTextAllowed
              ? <button onClick={() => setDiarizationChoice("judge-text")}>开启文本复核</button>
              : diarizationModelsMissing ? <button onClick={onOpenRuntime}>下载说话人模型</button> : "当前引擎或轴不支持，请移除这条字幕。"}</p>}

          <Fold id="llm" summary={llmFoldSummary}>
            <div className="form-grid">
              <label>纠错参考<CustomSelect value={request.correction.media} options={[{ value: "text", label: "仅识别文本" }, { value: "audio" as const, label: "音频", disabled: !limits.audio, hint: limits.audio ? undefined : mediaHint("supportsAudio") }, ...(supportsVideo ? [{ value: "video" as const, label: videoOptionLabel, disabled: !limits.video, hint: videoOptionHint }] : [])]} onChange={(media) => setRequest((current) => ({ ...current, correction: { ...current.correction, media } }))} /></label>
              <label>资料检索<CustomSelect value={request.correction.retrieval} options={RETRIEVAL_OPTIONS.map((option) => option.value === "local" ? { ...option, disabled: !limits.retrieval, hint: limits.retrieval ? undefined : RETRIEVAL_KEY_HINT } : option.value === "native" ? { ...option, disabled: !limits.nativeSearch, hint: limits.nativeSearch ? undefined : NATIVE_SEARCH_HINT } : option)} onChange={(retrieval) => setRequest((current) => ({ ...current, correction: { ...current.correction, retrieval } }))} /></label>
              {ownSpeakers && diarizationSelectable && <label>说话人复核<CustomSelect value={judging ? diarization : "off"} options={[
                { value: "off" as const, label: "关闭" },
                { value: "judge-text" as const, label: "文本复核（实验）", disabled: !judgeTextAllowed, hint: DIARIZATION_JUDGE_HINT },
                { value: "judge-audio" as const, label: "音频复核（实验）", disabled: !judgeAudioAllowed, hint: limits.audio ? DIARIZATION_JUDGE_HINT : mediaHint("supportsAudio") },
              ]} onChange={setDiarizationChoice} /></label>}
            </div>
            {!chineseSource && <div className="prompt-grid single-column transcription-block-fields">
              <label>翻译风格<textarea rows={2} maxLength={4000} placeholder="例如：简洁自然，保留角色名英文（可选）" value={request.correction.extra_style} onChange={(event) => setRequest((current) => ({ ...current, correction: { ...current.correction, extra_style: event.target.value } }))} /></label>
            </div>}
          </Fold>
        </>}
      </section>

      {uploadingCloudAudio && <div className="cloud-submit-progress" role="status" aria-live="polite" aria-busy="true">
        <div>
          <span className="cloud-submit-icon" aria-hidden="true">☁</span>
          <span>
            <strong>正在准备并上传音轨…</strong>
            <small>视频越长，上传所需时间越久；完成后会自动进入任务页面。</small>
          </span>
        </div>
        <span className="cloud-submit-track" aria-hidden="true"><i /></span>
      </div>}
      {!batch && engine === "cloud" && cloudRemaining === 0 && <QuotaHint lead="云端转写剩余 0 次，重跑没取到结果的视频不扣次。" />}
      {error && <p className="transcription-error" role="alert">{error}</p>}
    </div>
  );

  if (batch) {
    const count = batch.entries.length;
    const replacing = batch.entries.filter((item) => item.documentAvailable).length;
    const shortOfRuns = engine === "cloud" && cloudRemaining !== undefined && count > cloudRemaining;
    return (
      <div className="batch-settings">
        {settingsBody}
        {replacing > 0 && <p className="batch-warning">{`选中的视频里有 ${replacing} 个已有字幕，处理完会替换掉`}</p>}
        {shortOfRuns && <p className="batch-warning">{`选了 ${count} 个，云端只剩 ${cloudRemaining} 次；次数用完后剩下的会失败`}</p>}
        {shortOfRuns && <QuotaHint />}
        <footer className="transcription-actions">
          <p className="task-plan" title={summary}><span>每个视频将会</span><em>{summary}</em></p>
          <button className="primary-button" disabled={startBlocked || count === 0} onClick={enqueue}>{count === 0 ? "先选择视频" : `开始处理（${count} 个）`}</button>
        </footer>
      </div>
    );
  }

  return (
    <div className="modal-backdrop transcription-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <section className="transcription-dialog" role="dialog" aria-modal="true" aria-labelledby="transcription-title">
        <header className="transcription-head">
          <div>
            <h2 id="transcription-title">任务设置</h2>
            <p title={entry.sourcePath}>{entry.title}</p>
            {axis && <span className="axis-chip" title={axis.filename}>{`按导入的${AXIS_KIND_SHORT[axis.kind]} · ${axis.filename}`}</span>}
          </div>
          <button type="button" className="transcription-close" aria-label="关闭" disabled={busy} onClick={onClose}>×</button>
        </header>

          {settingsBody}

        <footer className="transcription-actions">
          <p className="task-plan" title={summary}><span>将会</span><em>{summary}</em></p>
          <button disabled={busy} onClick={back}>{onBack ? "上一步" : "取消"}</button>
          <button ref={primaryAction} className="primary-button" disabled={startBlocked} onClick={() => void onStart(runsOn, translateOnly && axis ? { ...startRequest, axis } : startRequest, runAxis)}>{busy ? uploadingCloudAudio ? "上传中…" : "正在启动…" : "开始任务"}</button>
        </footer>
      </section>
    </div>
  );
}
