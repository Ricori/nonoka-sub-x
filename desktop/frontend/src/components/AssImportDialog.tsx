import { useEffect, useMemo, useRef, useState } from "react";
import type { MediaEntry } from "../bridge/library.ts";
import type { EditorMode } from "../editor/mode.ts";
import type { TaskAxis } from "../providers/types.ts";
import { CustomSelect } from "./CustomSelect.tsx";
import {
  AXIS_KIND_HINT, AXIS_KIND_LABEL, createAssAxisSource, parseAxisFile, recolumn,
  type AssAxisSource, type AxisKind, type AxisParse,
} from "../subtitles/assAxis.ts";
import { readSubtitleFile, type DecodedText } from "../subtitles/ass/file.ts";
import { COMMENT_TRACK } from "../subtitles/ass/import.ts";
import { planAssOpen, type AssOpenPlan } from "../subtitles/ass/opened.ts";
import { importAssDocument, type SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import { requiresLosslessAegImport } from "../subtitles/nnkEligibility.ts";
import "./TranscriptionDialog.css";

/** A subtitle file read for import: its rows, the kind the user settled on, and the ASS text */
export interface AxisSource {
  filename: string;
  parse: AxisParse;
  kind: AxisKind;
  /** The decoded ASS file; null for SRT */
  decoded: DecodedText | null;
  aeg?: { document: SharedSubtitleDocument; axis: AssAxisSource; completeOnly: boolean };
}

export const AXIS_FILE_ACCEPT = ".ass,.ssa,.srt";

/** Opens the file picker; resolves null on cancel */
export function pickFile(accept: string): Promise<File | null> {
  return new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.addEventListener("change", () => resolve(input.files?.[0] ?? null), { once: true });
    input.addEventListener("cancel", () => resolve(null), { once: true });
    input.click();
  });
}

export async function readAxisSource(file: File, editorMode: EditorMode = "nnk"): Promise<AxisSource> {
  const decoded = await readSubtitleFile(file);
  const parse = parseAxisFile(decoded.text, file.name);
  if (editorMode === "aeg" && /\.(ass|ssa)$/i.test(file.name)) {
    const document = importAssDocument(decoded.text);
    document.sourceFormat = /\.ssa$/i.test(file.name) ? "ssa" : "ass";
    const axis = createAssAxisSource(document, { preserveSourceIdentity: true });
    const completeOnly = !axis.nativeParse.rows.length || requiresLosslessAegImport(document);
    return { filename: file.name, parse, kind: completeOnly ? "zh" : axis.defaultParse.kind, decoded,
      aeg: { document, axis, completeOnly } };
  }
  if (parse.rows.length === 0) throw new Error(`「${file.name}」里没有读到任何字幕行，换一份试试`);
  // Rows carry their event id only when the file is ASS
  return { filename: file.name, parse, kind: parse.kind, decoded: parse.rows.some(row => row.src) ? decoded : null };
}

export const sourceAxis = (source: AxisSource): TaskAxis =>
  ({ kind: source.kind, filename: source.filename, rows: recolumn(source.parse, source.kind) });

/** Same 2-hour-safe clock as the transcription dialog */
const clock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const tail = `${String(minutes % 60).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
  return minutes < 60 ? `${minutes}:${String(whole % 60).padStart(2, "0")}` : `${Math.floor(minutes / 60)}:${tail}`;
};

const stem = (path: string) => path.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "").trim().toLowerCase();

/** Media whose file name starts the subtitle's (video.mp4 ↔ video.ja.ass); longest match wins */
function guessMedia(filename: string, media: readonly MediaEntry[]): string {
  const name = stem(filename);
  let best = "", length = 0;
  for (const entry of media) {
    for (const candidate of [stem(entry.sourcePath), entry.title.trim().toLowerCase()]) {
      if (candidate && name.startsWith(candidate) && candidate.length > length) {
        best = entry.id;
        length = candidate.length;
      }
    }
  }
  return best;
}

const ADD_MEDIA = "__add_media__";

/** What happens to the subtitles a media already has */
export type AssImportMode = "replace" | "add";
const MODES: ReadonlyArray<[AssImportMode, string]> = [["replace", "替换"], ["add", "加为新轨道"]];

interface AssImportDialogProps {
  source: AxisSource;
  editorMode?: EditorMode;
  media: readonly MediaEntry[];
  /** Media with a task running: their document is about to be replaced anyway */
  runningMedia: { has(id: string): boolean };
  busy: boolean;
  error: string;
  /** Kept mounted (and its choices kept) while the transcription dialog is on top */
  hidden?: boolean;
  onClose: () => void;
  onAddMedia: () => Promise<MediaEntry | null>;
  onImport: (entry: MediaEntry, source: AxisSource, mode: AssImportMode, opened?: AssOpenPlan) => Promise<void>;
  onTranscribe: (entry: MediaEntry, source: AxisSource) => void;
}

export function AssImportDialog(props: AssImportDialogProps) {
  const { media, runningMedia, busy, error, hidden, editorMode, onClose, onAddMedia, onImport, onTranscribe } = props;
  const [source, setSource] = useState(props.source);
  const [readIssue, setReadIssue] = useState("");
  const [adding, setAdding] = useState(false);
  const [addIssue, setAddIssue] = useState("");
  const [comments, setComments] = useState(false);
  const [picked, setPicked] = useState<AssImportMode>("replace");
  const usable = (entry: MediaEntry) => entry.available && !runningMedia.has(entry.id);
  const [mediaID, setMediaID] = useState(() => guessMedia(props.source.filename, media.filter(usable)));
  const fileInput = useRef<HTMLInputElement>(null);
  const primaryAction = useRef<HTMLButtonElement>(null);

  const { parse, kind, decoded, filename } = source;
  const aeg = editorMode === "aeg" ? source.aeg : undefined;
  const entry = media.find(item => item.id === mediaID && usable(item)) ?? null;
  const mode: AssImportMode = entry?.documentAvailable ? picked : "replace";
  const asTracks = mode === "add";
  // A run rewrites the main subtitles, so added lines always go in as they are
  const needsRun = !asTracks && !aeg?.completeOnly && (kind === "empty" || kind === "ja");
  // An SRT with nothing to fill in has no ASS to open as-is
  const canImportOnly = !needsRun || decoded !== null;
  const plan = useMemo(() => decoded && (!aeg || asTracks) ? planAssOpen(filename, decoded, {
    comments,
    ...(kind === "zh" ? { forceLang: "zh" as const } : {}),
  }) : undefined, [aeg, asTracks, comments, decoded, filename, kind]);
  const commentCount = plan?.imported.stats.comments ?? 0;
  // Lines only the ASS file itself can hold; plain comments have their own checkbox
  const left = plan ? plan.imported.stats.passthrough - (comments ? 0 : commentCount) : 0;
  const speakers = parse.speakers.length >= 2 ? parse.speakers : [];
  // Only an empty axis is recognised; overlapping lines there may swap words
  const overlaps = kind === "empty" && !asTracks ? parse.overlaps : 0;
  const coverage = clock(Math.max(...parse.rows.map(row => row.t1)));
  const working = busy || adding;

  // Same "将会 …" line as the task dialog: what the primary button does, then the alternative
  const extras = [speakers.length > 0 && `按说话人分成 ${speakers.length} 轨`, comments && commentCount > 0 && `注释放进「${COMMENT_TRACK}」轨`].filter(Boolean);
  const summary = asTracks ? `把 ${plan ? plan.imported.stats.editable : parse.rows.length} 条字幕加为新轨道`
    : aeg?.completeOnly ? "完整导入 ASS"
    : kind === "empty" ? `转写补上文字（${parse.rows.length} 行）${canImportOnly ? "；也可以先只导入时间轴" : ""}`
    : kind === "ja" ? `翻译补上中文（${parse.rows.length} 行）${canImportOnly ? "；也可以先只导入原文" : ""}`
      : `直接导入 ${parse.rows.length} 条字幕${extras.length ? `，${extras.join("、")}` : ""}`;

  useEffect(() => {
    if (hidden) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (working || event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [hidden, onClose, working]);

  useEffect(() => {
    if (!hidden) primaryAction.current?.focus({ preventScroll: true });
  }, [hidden]);

  const replaceFile = async (file: File) => {
    setReadIssue("");
    try {
      const next = await readAxisSource(file, editorMode);
      setSource(next);
      setComments(false);
      if (!entry) setMediaID(guessMedia(next.filename, media.filter(usable)));
    } catch (value) {
      setReadIssue(value instanceof Error ? value.message : String(value));
    }
  };

  const chooseMedia = async (value: string) => {
    if (value !== ADD_MEDIA) {
      setMediaID(value);
      return;
    }
    setAdding(true);
    setAddIssue("");
    try {
      const added = await onAddMedia();
      if (added) setMediaID(added.id);
    } catch (value) {
      setAddIssue(value instanceof Error ? value.message : String(value));
    } finally {
      setAdding(false);
    }
  };

  const importOnly = () => {
    if (!entry) return;
    void onImport(entry, source, mode, plan);
  };

  if (hidden) return null;

  const mediaOptions = [
    { value: "", label: media.length ? "选择这份字幕对应的媒体…" : "媒体库还是空的", disabled: true },
    ...media.map(item => ({
      value: item.id,
      label: item.title,
      disabled: !usable(item),
      hint: !item.available ? "文件丢失" : runningMedia.has(item.id) ? "有任务正在跑" : item.documentAvailable ? "已有字幕" : undefined,
    })),
    { value: ADD_MEDIA, label: adding ? "正在添加…" : "＋ 添加新媒体…" },
  ];

  return (
    <div className="modal-backdrop transcription-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !working) onClose(); }}>
      <section className="transcription-dialog" role="dialog" aria-modal="true" aria-labelledby="ass-import-title">
        <header className="transcription-head">
          <div>
            <h2 id="ass-import-title">导入字幕文件</h2>
            <p title={filename}>{filename}</p>
          </div>
          <button type="button" className="transcription-close" aria-label="关闭" disabled={working} onClick={onClose}>×</button>
        </header>

        <input
          ref={fileInput}
          type="file"
          accept={AXIS_FILE_ACCEPT}
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Reset so picking the same file again still fires change
            event.target.value = "";
            if (file) void replaceFile(file);
          }}
        />

        <div className="execution-picker">
          <div className="axis-panel">
            <div className="axis-file-line">
              <span title={filename}>{filename}</span>
              <button type="button" disabled={working} onClick={() => fileInput.current?.click()}>换一份</button>
            </div>
            {readIssue && <p className="axis-hint bad">{readIssue}</p>}
            {/* div, not dl: a global dl/dd rule in styles.css would clip the numbers */}
            <div className="axis-stats">
              <div><span>行数</span><strong>{parse.rows.length}</strong></div>
              <div><span>覆盖到</span><strong>{coverage}</strong></div>
              <div><span>说话人</span><strong>{speakers.length > 0 ? `${speakers.length} 位` : "未标注"}</strong></div>
            </div>
            {!aeg?.completeOnly && <>
              <label>字幕类型<CustomSelect value={kind} disabled={working} options={(["empty", "ja", "zh", "bi"] as AxisKind[]).map((value) => ({ value, label: AXIS_KIND_LABEL[value] }))} onChange={(value) => setSource((current) => ({ ...current, kind: value }))} /></label>
              <p className="axis-hint">{asTracks ? "" : AXIS_KIND_HINT[kind] + "；"}判断错了就在上面改</p>
            </>}
            {speakers.length > 0 && <p className="axis-hint ok">{`按 ${speakers.join("、")} 自动分轨`}</p>}
            {overlaps > 0 && <p className="axis-hint warn">{`${overlaps} 处两人同时说话：重叠处的词可能落到相邻那一行，导入后要人工校对`}</p>}
            {!aeg && parse.skipped > 0 && <p className="axis-hint">{`跳过 ${parse.skipped} 条注释或无效行`}</p>}
          </div>

          <div className="axis-panel">
            <label>对应媒体<CustomSelect value={entry ? entry.id : ""} disabled={working} options={mediaOptions} onChange={(value) => void chooseMedia(value)} /></label>
            {addIssue && <p className="axis-hint bad">{addIssue}</p>}
            {entry?.documentAvailable && <>
              <div className="choice-row">
                <span>这个媒体已有字幕</span>
                <div role="radiogroup" aria-label="已有字幕怎么处理">
                  {MODES.map(([value, label]) => <button key={value} type="button" role="radio" aria-checked={mode === value}
                    className={mode === value ? "on" : undefined} disabled={working} onClick={() => setPicked(value)}>{label}</button>)}
                </div>
              </div>
              <p className={"axis-hint" + (asTracks ? "" : " warn")}>{asTracks
                ? "原来的字幕不动，新字幕放进单独的轨道"
                : "原来的字幕会被换掉，可以在编辑器的「历史版本」里找回"}</p>
              {asTracks && left > 0 && <p className="axis-hint warn">{`有 ${left} 行特效或复杂排版加不进来，需要的话请选「替换」`}</p>}
            </>}
            {canImportOnly && commentCount > 0 && <label className="cleanup-check">
              <input type="checkbox" checked={comments} disabled={working} onChange={(event) => setComments(event.target.checked)} />
              <span><strong>{`把 ${commentCount} 行注释放进「${COMMENT_TRACK}」轨`}</strong><small>只显示在时间轴上，不画出来</small></span>
            </label>}
          </div>

          {needsRun && !canImportOnly && <p className="axis-hint">SRT 空轴和日文轴要先跑完任务才能导入</p>}
          {error && <p className="transcription-error" role="alert">{error}</p>}
        </div>

        <footer className="transcription-actions">
          <p className="task-plan" title={summary}><span>将会</span><em>{summary}</em></p>
          <button disabled={working} onClick={onClose}>取消</button>
          {needsRun && canImportOnly && <button disabled={working || !entry} onClick={importOnly}>{busy ? "正在导入…" : "只导入"}</button>}
          {needsRun
            ? <button ref={primaryAction} className="primary-button" disabled={working || !entry} onClick={() => entry && onTranscribe(entry, source)}>{kind === "empty" ? "去转写" : "去翻译"}</button>
            : <button ref={primaryAction} className="primary-button" disabled={working || !entry} onClick={importOnly}>{busy ? "正在导入…" : "导入"}</button>}
        </footer>
      </section>
    </div>
  );
}
