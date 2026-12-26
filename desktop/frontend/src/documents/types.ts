import type {
  KaraokeUnit, SegmentAss, SegmentCover, SegmentPos, SegmentStyle, SubtitleEffectBinding, TrackSource,
  SubtitleImportRole,
} from '../subtitles/types.ts';
import type { SharedSubtitleDocument } from '../subtitles/sharedDocument.ts';

export interface AegStoredEvent {
  id: string;
  kind: "Dialogue" | "Comment";
  format: string[];
  prefix: string;
  ending: string;
  fields: Record<string, string>;
  segment_id?: string;
  side?: "ja" | "zh";
  text?: string;
}

export type AegStoredNode =
  | { kind: "raw"; text: string; ending: string }
  | { kind: "event"; eventId: string; ending?: string }
  | { kind: "style"; name: string; occurrence?: number };

export interface AegStoredDocument {
  schema: 1;
  body_format: "ass";
  source_format?: "ass" | "ssa";
  show_original?: boolean;
  events: AegStoredEvent[];
  nodes: AegStoredNode[];
  karaoke_templater_input_fingerprint?: string;
  karaoke_templater_video_size?: { width: number; height: number } | null;
  [extension: string]: unknown;
}

export interface EditSegment {
  /** Stable shared-row identity used by the approved Aeg document extension. */
  id?: string;
  t0: number;
  t1: number;
  ja: string;
  zh: string;
  /** Per-side Style name; an omitted side follows the containing lane's shared style. */
  style?: SegmentStyle;
  /** In-memory row-to-ASS Event links; persisted links live in aeg_document.events[]. */
  ass_event_ids?: Partial<Record<"ja" | "zh", string>>;
  /** 逐字（K 轴）时间，只描述原文 */
  k?: KaraokeUnit[];
  /** Exact ASS K-tag sequence captured when this NNK K source was established. */
  nnk_k_source_ass_karaoke_tag_signature?: string;
  words?: unknown[];
  low_conf?: boolean;
  pos?: SegmentPos;
  cover?: SegmentCover;
  ass?: SegmentAss;
}

export interface LaneMeta {
  hidden: boolean;
  style: string | null;
  /** @deprecated Preserved for old documents; output follows `hidden`. */
  output?: boolean;
  /** @deprecated 旧版轨道渐变；载入后迁移到 effects。 */
  fadeInMs?: number;
  /** @deprecated 旧版轨道渐变；载入后迁移到 effects。 */
  fadeOutMs?: number;
  [extension: string]: unknown;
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
  [extension: string]: unknown;
}

export interface AssImportRef {
  sha: string;
  file: string;
  encoding: "utf-8" | "utf-16le" | "utf-16be" | "gbk";
  bom: boolean;
  /** Ranges of source events kept in the file without becoming editable rows. */
  passthrough: [number, number][];
}

export interface EditDocument {
  schema: 1;
  video_id: string;
  title: string;
  source: string;
  fp: string | null;
  rev: number;
  document_id?: string;
  subtitles: EditSegment[];
  tracks: EditTrack[];
  track_meta: { name: string; ja: LaneMeta; zh: LaneMeta; [extension: string]: unknown };
  effects?: SubtitleEffectBinding[];
  /** Stable shared rows that still retain raw ASS K tags from an accepted NNK import. */
  nnk_k_source_segment_ids?: string[];
  /** Per-video shared [V4+ Styles] section. Aeg's runtime ASS view is transient. */
  styles?: string;
  /** Legacy shared ASS source, read only while migrating to the Aeg extension. */
  ass_document?: SharedSubtitleDocument;
  /** Aeg-specific ASS data; shared rows and styles remain authoritative above. */
  aeg_document?: AegStoredDocument;
  /** Native NNK ASS import source, stored as UTF-8 alongside the shared document. */
  ass_import?: AssImportRef;
  import_role?: SubtitleImportRole;
  version_source?: SubtitleVersionSource;
  versions?: SubtitleVersionOption[];
  latest_result_document_id?: string | null;
  source_task_id?: string;
  result_created_at?: string;
  result_conflict?: boolean;
  version_kind?: string;
  original_output_enabled?: boolean;
  edit_baseline?: { ass_document?: SharedSubtitleDocument; [extension: string]: unknown };
  /** correct_only：中文素材只纠错，subtitles 的 ja 是忠实转写、zh 是润色稿（成品字幕） */
  projection: { schema: 1; mode: "stable" | "final"; correct_only?: boolean };
  created_at?: string;
  updated_at?: string;
  [extension: string]: unknown;
}

export interface SubtitleVersionSource {
  kind: string;
  filename?: string;
}

export interface SubtitleVersionOption {
  document_id: string;
  version_id: string;
  label: string;
  kind: string;
  version_source?: SubtitleVersionSource;
  created_at?: string;
  archived_at?: string;
  current?: boolean;
}
