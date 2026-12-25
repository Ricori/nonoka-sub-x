import { CLOUD_TRANSCRIPTION_ENGINE, DEFAULT_TRANSCRIPTION_ENGINE, type TranscriptionEngineInfo } from "../providers/types.ts";

/**
 * 任务设置里「更多选项」给各转写引擎的那几项。取值与缺省都跟引擎（`nonoka_x.transcription.joint.Options`），
 * 只把改动过的发出去：缺省值以引擎为准，不在这里再写一份。
 */
export interface EngineOptionField {
  name: "split_length_scale" | "repair" | "song_rescue" | "aligner" | "fallback" | "overlap_cue";
  label: string;
  /** 缺省的那一项。 */
  initial: string;
  choices: Array<{ value: string; label: string; hint?: string }>;
}

export type EngineOptionValues = Partial<Record<EngineOptionField["name"], string>>;

const ON_OFF = [{ value: "on", label: "开启" }, { value: "off", label: "关闭" }];

const LENGTH: EngineOptionField = {
  name: "split_length_scale", label: "字幕长度", initial: "1",
  choices: [{ value: "0.8", label: "短一些" }, { value: "1", label: "标准" }, { value: "1.25", label: "长一些" }],
};
const REPAIR: EngineOptionField = {
  name: "repair", label: "补问漏掉的话", initial: "on",
  choices: [{ value: "on", label: "开启" }, { value: "off", label: "关闭", hint: "漏转的空档不再补问，MAI 经 Vercel 转写时也不再补回被打成星号的词" }],
};
const SONG: EngineOptionField = { name: "song_rescue", label: "补回漏掉的歌", initial: "auto", choices: [{ value: "auto", label: "开启" }, { value: "off", label: "关闭" }] };
const ALIGNER: EngineOptionField = {
  name: "aligner", label: "强制对齐", initial: "auto",
  choices: [
    { value: "auto", label: "自动" },
    { value: "on", label: "所有语言都用", hint: "对齐模型没有专门训练过的语言也用它，准确度不保证" },
    { value: "off", label: "关闭" },
  ],
};
const FALLBACK: EngineOptionField = {
  name: "fallback", label: "备用转写", initial: "",
  choices: [
    { value: "", label: "不用" },
    { value: "mai2", label: "MAI-Transcribe-2.5" },
    { value: "scribe", label: "ElevenLabs Scribe" },
    { value: "gemini-transcribe", label: "Gemini Transcribe 1" },
  ],
};
const OVERLAP: EngineOptionField = { name: "overlap_cue", label: "合并被插话切开的字幕", initial: "on", choices: ON_OFF };

const FIELDS: Record<string, EngineOptionField[]> = {
  mai2: [LENGTH, REPAIR, SONG, OVERLAP],
  scribe: [LENGTH, REPAIR, SONG, OVERLAP],
  "gemini-transcribe": [LENGTH, REPAIR, SONG, ALIGNER, OVERLAP],
  "qwen-asr": [LENGTH, REPAIR, SONG, ALIGNER, FALLBACK, OVERLAP],
  "moss-pro": [LENGTH, SONG, ALIGNER, FALLBACK, OVERLAP],
  "moss-local": [LENGTH, SONG, ALIGNER, OVERLAP],
  "moss-diarization-aligner": [LENGTH, REPAIR, SONG, OVERLAP],
};

/** 引擎转写时自己就标出说话人，不用另选「说话人分离」。Whisper 工程（本机与云端）要单独跑一步，不算。 */
export const engineLabelsSpeakers = (engine: string, info?: TranscriptionEngineInfo | null): boolean =>
  engine !== DEFAULT_TRANSCRIPTION_ENGINE && engine !== CLOUD_TRANSCRIPTION_ENGINE && (info?.features.speakers ?? true);

/** 这个引擎能调的项；Whisper 工程（本机与云端）没有。 */
export const engineOptionFields = (engine: string): EngineOptionField[] => FIELDS[engine] ?? [];

/** 发给引擎的选项：只有与缺省不同的。 */
export function engineOptions(engine: string, values: EngineOptionValues): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  for (const field of engineOptionFields(engine)) {
    const value = values[field.name] ?? field.initial;
    if (value === field.initial || !field.choices.some((choice) => choice.value === value)) continue;
    options[field.name] = field.name === "split_length_scale" ? Number(value) : field.name === "overlap_cue" ? value === "on" : value;
  }
  return options;
}
