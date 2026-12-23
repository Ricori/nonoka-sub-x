import { useRef, useState } from "react";
import { Service } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/provider/index.js";
import type { SideTrack } from "../providers/types.ts";
import { fileName, newSideTrack, RELIABILITY, sideTrackProblem, type SideTrackDraft } from "../home/sideTracks.ts";
import { CustomSelect } from "./CustomSelect.tsx";
import { InfoTip } from "./InfoTip.tsx";

const LANGUAGES = [{ value: "ja", label: "日语" }, { value: "zh", label: "中文" }, { value: "en", label: "英语" }, { value: "ko", label: "韩语" }];
const AUDIO = [
  { value: "" as const, label: "请选择", disabled: true },
  { value: "present" as const, label: "听得到", hint: "需要开启说话人分离的复核，才分得清哪些是作品台词" },
  { value: "partial" as const, label: "消过声，可能有残留", hint: "同样需要说话人分离的复核" },
  { value: "absent" as const, label: "完全听不到" },
];
const SOURCES = [{ value: "" as const, label: "请选择", disabled: true }, ...(["official", "fansub", "machine"] as const).map((value) => ({ value, label: RELIABILITY[value].label }))];
const MAX_TRACKS = 8;
const HINT = "陪看动画、电影时，把作品的字幕交给 AI 对照，它能分清哪些是作品台词，也能写准人名；直播弹幕能帮它听懂主播在念哪条、接哪个梗。只作参考，不会写进成品字幕。";

export function SideTracksField({ tracks, language, onChange }: { tracks: SideTrackDraft[]; language: string; onChange: (tracks: SideTrackDraft[]) => void }) {
  const counter = useRef(0);
  const [error, setError] = useState("");
  const add = async (kind: SideTrack["kind"]) => {
    setError("");
    try {
      const path = await Service.ChooseSideTrack(kind);
      if (path) onChange([...tracks, newSideTrack(kind, path, language, `side-${++counter.current}`)]);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  };
  const update = (key: string, patch: Partial<SideTrackDraft>) => onChange(tracks.map((track) => track.key === key ? { ...track, ...patch } : track));
  const full = tracks.length >= MAX_TRACKS;
  return (
    <div className="side-tracks transcription-block-fields">
      <div className="side-tracks-head">
        <span>背景字幕 / 弹幕<InfoTip text={HINT} label="背景字幕与弹幕" /></span>
        <button type="button" className="quiet-button btn-sm" disabled={full} onClick={() => void add("media")}>＋ 作品字幕</button>
        <button type="button" className="quiet-button btn-sm" disabled={full} onClick={() => void add("chat")}>＋ 弹幕</button>
      </div>
      {error && <p className="option-unavailable">{error}</p>}
      {tracks.map((track) => {
        const problem = sideTrackProblem(track);
        return <section key={track.key} className="transcription-section knowledge-context-card">
          <div className="knowledge-context-head">
            <span className="knowledge-context-icon" aria-hidden="true">{track.kind === "media" ? "▤" : "✎"}</span>
            <span><strong title={track.path}>{fileName(track.path)}</strong><small>{track.kind === "media" ? "作品字幕" : "弹幕"}</small></span>
            <span className="knowledge-context-actions">
              <button type="button" className="knowledge-context-remove" aria-label={`移除 ${fileName(track.path)}`} onClick={() => onChange(tracks.filter((item) => item.key !== track.key))}>×</button>
            </span>
          </div>
          <div className="knowledge-context-grid">
            {track.kind === "media" && <label>录像里作品的声音<CustomSelect value={track.audio} options={AUDIO} onChange={(audio) => update(track.key, { audio })} /></label>}
            {track.kind === "media" && <label>字幕来源<CustomSelect value={track.reliability} options={SOURCES} onChange={(reliability) => update(track.key, { reliability })} /></label>}
            <label>语言<CustomSelect value={track.language} options={LANGUAGES} onChange={(value) => update(track.key, { language: value })} /></label>
            <label>{track.kind === "media" ? "作品从录像的哪里开始" : "弹幕时间要加上"}<input inputMode="text" maxLength={16} placeholder={track.kind === "media" ? "例如 2:05；对得上就不填" : "切片从回放 10:00 开始就填 -10:00"} value={track.offset} onChange={(event) => update(track.key, { offset: event.target.value })} /></label>
            <label className="knowledge-context-description">给 AI 的说明<input maxLength={300} value={track.label} onChange={(event) => update(track.key, { label: event.target.value })} /></label>
          </div>
          {problem && <p className="knowledge-required-hint">{problem}</p>}
        </section>;
      })}
    </div>
  );
}
