import type {
  KaraokeUnit, SegmentAss, SegmentCover, SegmentPos, SegmentStyle, SubtitleEffectBinding, TrackSource,
} from '../subtitles/types.ts';

export interface EditSegment {
  t0: number;
  t1: number;
  ja: string;
  zh: string;
  /** 逐字（K 轴）时间，只描述原文 */
  k?: KaraokeUnit[];
  words?: unknown[];
  low_conf?: boolean;
  /** 这一句单独绑的样式，按 lane 分；没写的跟随轨道样式 */
  style?: SegmentStyle;
  pos?: SegmentPos;
  cover?: SegmentCover;
  ass?: SegmentAss;
}

export interface LaneMeta {
  hidden: boolean;
  style: string | null;
}

export interface EditTrack {
  id: string;
  name: string;
  source?: TrackSource;
  ja: LaneMeta;
  zh: LaneMeta;
  hja: number;
  hzh: number;
  segs: EditSegment[];
}

export interface AssImportRef {
  sha: string;
  /** 打开时的文件名 */
  file: string;
  encoding: "utf-8" | "utf-16le" | "utf-16be" | "gbk";
  bom: boolean;
  /** 只存不编辑的事件（下标区间，id 为 "e" + 下标） */
  passthrough: [number, number][];
}

export interface EditDocument {
  schema: 1;
  video_id: string;
  title: string;
  source: string;
  fp: string | null;
  rev: number;
  subtitles: EditSegment[];
  tracks: EditTrack[];
  track_meta: { name: string; ja: LaneMeta; zh: LaneMeta };
  effects?: SubtitleEffectBinding[];
  /** 这个视频的 [V4+ Styles] 原文；老文档没有，打开时拿本机默认模板当种子 */
  styles?: string;
  /** correct_only：中文素材只纠错，subtitles 的 ja 是忠实转写、zh 是润色稿（成品字幕） */
  projection: { schema: 1; mode: "stable" | "final"; correct_only?: boolean };
  /** 从 ASS 文件打开的文档：原文件存在文档旁边，导出时以它为底只改动过的行 */
  ass_import?: AssImportRef;
  created_at?: string;
  updated_at?: string;
}
