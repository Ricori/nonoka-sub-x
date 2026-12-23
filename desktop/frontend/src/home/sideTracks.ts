import type { SideTrack } from "../providers/types.ts";

/** 对话框里正在填的一条参考轨；`offset` 是用户打的字，发请求时才解析。 */
export interface SideTrackDraft {
  key: string;
  kind: SideTrack["kind"];
  path: string;
  language: string;
  label: string;
  audio: "" | "present" | "partial" | "absent";
  reliability: "" | "official" | "fansub" | "machine";
  offset: string;
}

/** 来源的几种常见情况，写成模型读得懂的一句话（上游的 `--reliability` 是自由文本）。 */
export const RELIABILITY: Record<Exclude<SideTrackDraft["reliability"], "">, { label: string; text: string }> = {
  official: { label: "官方字幕", text: "官方发行的字幕，台词、人名和专有名词都可靠" },
  fansub: { label: "字幕组字幕", text: "字幕组制作的字幕，台词大体可靠，人名和专有名词可能与官方写法不同" },
  machine: { label: "语音识别或 OCR 生成", text: "由语音识别或 OCR 生成，没有人工校对，有同音错字、漏字，人名不可靠" },
};

export const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** `90`、`1:30`、`1:02:03`、`-10:00` → 秒；不是时间时为 null。空串算 0。 */
export function parseOffset(text: string): number | null {
  const match = /^([+-]?)(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d+)?)$/.exec(text.trim() || "0");
  if (!match) return null;
  const seconds = Number(match[2] ?? 0) * 3600 + Number(match[3] ?? 0) * 60 + Number(match[4]);
  return match[1] === "-" && seconds ? -seconds : seconds;
}

/** 这条还缺什么；填齐时为空串。 */
export function sideTrackProblem(draft: SideTrackDraft): string {
  if (draft.kind === "media" && !draft.audio) return "请选择录像里听不听得到作品的声音";
  if (draft.kind === "media" && !draft.reliability) return "请选择字幕的来源";
  if (!draft.label.trim()) return "请填写说明";
  return parseOffset(draft.offset) === null ? "时间写成秒数或 分:秒" : "";
}

/** 录像里听得到作品的声音：要有说话人复核才分得清谁在说。 */
export const needsJudge = (drafts: SideTrackDraft[]) => drafts.some((draft) => draft.kind === "media" && (draft.audio === "present" || draft.audio === "partial"));

export function newSideTrack(kind: SideTrack["kind"], path: string, language: string, key: string): SideTrackDraft {
  const name = fileName(path);
  return {
    key, kind, path, audio: "", reliability: "", offset: "", language: language === "auto" ? "ja" : language,
    label: kind === "media" ? `主播同步观看的作品的字幕（${name}）` : "直播间观众的实时弹幕",
  };
}

export function sideTrackRequest(drafts: SideTrackDraft[]): SideTrack[] {
  return drafts.map((draft) => ({
    kind: draft.kind, path: draft.path, language: draft.language, label: draft.label.trim(), offset: parseOffset(draft.offset) ?? 0,
    ...(draft.kind === "media" && draft.audio && draft.reliability ? { audio: draft.audio, reliability: RELIABILITY[draft.reliability].text } : {}),
  }));
}
