import type { Capabilities, EngineLayers, ReadinessIssue, TranscriptionEngineInfo } from "../providers/types.ts";
import { CLOUD_TRANSCRIPTION_ENGINE, DEFAULT_TRANSCRIPTION_ENGINE } from "../providers/types.ts";
import { transcriptionEngineLabel } from "../app/format.ts";
import { quotaHintText } from "./quotaHint.ts";

/** One row of the engine list: an engine the local provider registered, or Nonoka Cloud's FineSub. */
export interface EngineChoice {
  id: string;
  label: string;
  kind: TranscriptionEngineInfo["kind"];
  ready: boolean;
  issues: ReadinessIssue[];
  billing: string;
  keys: string[];
  /** 要的运行环境层；读不到（服务未连接）时缺省。云端 FineSub 不要本机的层。 */
  layers?: EngineLayers;
}

/** What the settings page keeps for an engine (`nonoka_x.settings.ENGINE_OPTIONS`), beside its keys. */
export interface EngineSetting {
  name: "paid";
  label: string;
  hint: string;
  /** Used while nothing is saved. */
  initial: string;
  options: Array<{ value: string; label: string }>;
}

const paidSetting = (initial: "on" | "off", hint: string): EngineSetting => ({
  name: "paid", label: "免费额度用完后付费继续", hint, initial, options: [{ value: "off", label: "停下" }, { value: "on", label: "付费继续" }],
});

const ENGINE_SETTINGS: Record<string, EngineSetting[]> = {
  "gemini-transcribe": [paidSetting("off", "免费 Key 当天的次数用完后，接着用 Gemini 付费 Key 转写。只配了付费 Key 时，要打开它才能转写。")],
  "moss-pro": [paidSetting("on", "免费时长用完后，最后一把 Key 按余额付费继续。")],
};

export const engineSettings = (engine: string): EngineSetting[] => ENGINE_SETTINGS[engine] ?? [];

/** The setting as the control shows it. */
export function engineSettingValue(setting: EngineSetting, saved: Record<string, boolean | string> | undefined): string {
  const value = saved?.[setting.name];
  return value === undefined ? setting.initial : typeof value === "boolean" ? (value ? "on" : "off") : value;
}

/** The control's value as the sidecar keeps it; null for the default, which is not kept. */
export const engineSettingUpdate = (setting: EngineSetting, value: string): boolean | null =>
  value === setting.initial ? null : value === "on";

/** 「引擎增强」打开时实际运行的引擎：台词由选中的云端引擎转写（选项 `rows`），说话人由本机 MOSS 判断。 */
export const BOOST_ENGINE = "moss-diarization-aligner";
/** 能增强的云端引擎，同 `nonoka_x.transcription.engines.ROWS_BACKENDS`。 */
const BOOSTABLE = ["mai2", "scribe", "gemini-transcribe"];
const MOSS_ENGINE = "moss-local";

type SavedEngineOptions = Record<string, Record<string, boolean | string>> | undefined;

/** 列表里显示为选中的引擎：增强打开时是出台词的那一家，读不到时为空。 */
export function baseEngine(current: string, saved: SavedEngineOptions): string {
  return current === BOOST_ENGINE ? String(saved?.[BOOST_ENGINE]?.rows ?? "") : current;
}

export interface EngineBoostView {
  on: boolean;
  /** 选中的云端引擎能增强，本机的 MOSS 也装好了。 */
  usable: boolean;
  note: string;
  /** 装好 MOSS 就能用：给出去安装的入口。 */
  installable: boolean;
}

/** 「引擎增强」卡片；选中的不是云端引擎、或本机服务没有这项增强时为 null。 */
export function engineBoostView(choices: EngineChoice[], current: string, saved: SavedEngineOptions): EngineBoostView | null {
  const base = choices.find((item) => item.id === baseEngine(current, saved));
  if (!base || base.kind === "local-gpu" || !choices.some((item) => item.id === BOOST_ENGINE)) return null;
  const on = current === BOOST_ENGINE;
  const blocked = (note: string, installable = false): EngineBoostView => ({ on, usable: false, note, installable });
  if (!BOOSTABLE.includes(base.id)) return blocked(`${base.label} 不支持增强。换成 MAI、Scribe 或 Gemini 后就能打开。`);
  const moss = choices.find((item) => item.id === MOSS_ENGINE);
  if (!moss?.ready) {
    if (moss?.issues.some((issue) => issue.code === "unsupported_platform")) return blocked("只能在有 NVIDIA 显卡的 Windows 电脑上使用。");
    return blocked(on ? "MOSS 模型层还没装。装好或者关掉增强才能开始。" : "先在下方「运行环境」装好 MOSS 模型层才能打开。", true);
  }
  return { on, usable: true, installable: false, note: `${on ? "已打开：" : "打开后，"}由本机的 MOSS 做说话人分离，台词仍由 ${base.label} 转写。` };
}

/**
 * What the list offers: the local provider's engines (FineSub first, as
 * registered), then Nonoka Cloud's FineSub. Until the sidecar has
 * answered, the list has only FineSub, not ready.
 */
export function engineChoices(capabilities: Capabilities | null, cloud: { authenticated: boolean; remaining?: number }): EngineChoice[] {
  const listed = capabilities?.transcription_engines;
  const local: EngineChoice[] = listed
    ? listed.filter((item) => item.kind !== "cloud-service").map((item) => ({
      id: item.id, label: item.label, kind: item.kind, ready: item.ready, issues: item.issues, billing: item.billing, keys: item.keys ?? [],
      ...(item.layers ? { layers: item.layers } : {}),
    }))
    : [{
      id: DEFAULT_TRANSCRIPTION_ENGINE,
      label: transcriptionEngineLabel(DEFAULT_TRANSCRIPTION_ENGINE),
      kind: "local-gpu",
      ready: false,
      issues: [{ code: "sidecar_unavailable", message: "本地服务尚未启动" }],
      billing: "",
      keys: [],
    }];
  const cloudChoice: EngineChoice = {
    id: CLOUD_TRANSCRIPTION_ENGINE,
    label: "Whisper 工程（云端）",
    kind: "cloud-service",
    ready: cloud.authenticated,
    issues: cloud.authenticated ? [] : [{ code: "cloud_signed_out", message: "需要先登录云端账户" }],
    billing: cloud.remaining === undefined ? "每个任务扣一次云端额度"
      : cloud.remaining > 0 ? `每个任务扣一次云端额度，剩余 ${cloud.remaining} 次` : `剩余 0 次。${quotaHintText}`,
    keys: [],
    layers: { required: [], optional: [] },
  };
  return [...local, cloudChoice];
}
