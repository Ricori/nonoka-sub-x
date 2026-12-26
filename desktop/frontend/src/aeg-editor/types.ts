import type { EditDocument, EditSegment } from "../documents/types.ts";
import type { SubtitleEffectBinding } from "../subtitles/types.ts";
import type { SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";

export type Lang = "ja" | "zh";
export type Ti = number;
export type Peaks = { per_sec: number; duration: number; peaks: number[] };

export interface Seg extends EditSegment {
  ass_event_ids?: Partial<Record<Lang, string>>;
  aeg_source_reference?: { text: string; lowConfidence: boolean };
}

export type LaneMeta = EditDocument["track_meta"]["ja"];
export interface Track {
  id: string;
  name: string;
  ja: LaneMeta;
  zh: LaneMeta;
  hja: number;
  hzh: number;
  segs: Seg[];
  [extension: string]: unknown;
}
export type TrackMeta = {
  name: string;
  ja: LaneMeta;
  zh: LaneMeta;
  [extension: string]: unknown;
};

export interface CtxItemObject {
  label: string;
  shortcut?: string;
  accessKey?: string;
  focusReturnTarget?: HTMLElement;
  focusOnOpen?: boolean;
  onClick: () => void;
  children?: CtxItem[];
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
}
export type CtxItem = "-" | CtxItemObject;
export type TrackPopTarget = { kind: "track"; ti: number } | { kind: "default"; lang: Lang };

export interface Snapshot {
  segs: Seg[];
  tracks: Track[];
  trackMeta: TrackMeta | null;
  effects: SubtitleEffectBinding[];
  styles: string;
  assDocument: SharedSubtitleDocument | null;
  legacyOriginalOutputEnabled?: boolean;
  curTrack: number;
  sel: number;
  t: number;
}
