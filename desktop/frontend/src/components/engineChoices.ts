import type { Capabilities, EngineLayers, ReadinessIssue, TranscriptionEngineInfo } from "../providers/types.ts";
import { CLOUD_TRANSCRIPTION_ENGINE, DEFAULT_TRANSCRIPTION_ENGINE } from "../providers/types.ts";
import { transcriptionEngineLabel } from "../app/format.ts";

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
  name: "paid" | "rows";
  label: string;
  hint: string;
  /** Used while nothing is saved; "" when the user has to choose. */
  initial: string;
  options: Array<{ value: string; label: string }>;
}

const paidSetting = (initial: "on" | "off", hint: string): EngineSetting => ({
  name: "paid", label: "免费额度用完后付费继续", hint, initial, options: [{ value: "off", label: "停下" }, { value: "on", label: "付费继续" }],
});

const ENGINE_SETTINGS: Record<string, EngineSetting[]> = {
  "gemini-transcribe": [paidSetting("off", "免费 Key 当天的次数用完后，接着用 Gemini 付费 Key 转写。只配了付费 Key 时，要打开它才能转写。")],
  "moss-pro": [paidSetting("on", "免费时长用完后，最后一把 Key 按余额付费继续。")],
  "moss-diarization-aligner": [{
    name: "rows", label: "台词来源", hint: "台词和时间由这一家云端引擎转写，说话人由本机的 MOSS 判断。它的 Key 在它自己那一行配置。", initial: "",
    options: [{ value: "mai2", label: "MAI-Transcribe-2.5" }, { value: "scribe", label: "ElevenLabs Scribe" }, { value: "gemini-transcribe", label: "Gemini Transcribe 1" }],
  }],
};

export const engineSettings = (engine: string): EngineSetting[] => ENGINE_SETTINGS[engine] ?? [];

/** The setting as the control shows it. */
export function engineSettingValue(setting: EngineSetting, saved: Record<string, boolean | string> | undefined): string {
  const value = saved?.[setting.name];
  return value === undefined ? setting.initial : typeof value === "boolean" ? (value ? "on" : "off") : value;
}

/** The control's value as the sidecar keeps it; null for the default, which is not kept. */
export const engineSettingUpdate = (setting: EngineSetting, value: string): boolean | string | null =>
  value === setting.initial ? null : setting.name === "paid" ? value === "on" : value;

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
    billing: cloud.remaining === undefined ? "每个任务扣一次云端额度" : `每个任务扣一次云端额度，剩余 ${cloud.remaining} 次`,
    keys: [],
    layers: { required: [], optional: [] },
  };
  return [...local, cloudChoice];
}
