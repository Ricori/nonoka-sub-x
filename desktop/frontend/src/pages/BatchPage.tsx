import { useMemo, useRef, useState, type ReactNode } from "react";
import type { MediaEntry } from "../bridge/library.ts";
import { mediaLibrary } from "../bridge/library.ts";
import { formatDuration, stageElapsedMs, taskProgress, taskStageLabel } from "../app/format.ts";
import type { TaskHistoryEntry } from "../app/types.ts";
import { CustomSelect } from "../components/CustomSelect.tsx";
import { Notice } from "../components/Notice.tsx";
import type { NoticeTone } from "../components/Notice.tsx";
import type { BatchSettings } from "../components/TranscriptionDialog.tsx";
import type { BatchItem, BatchState, BatchStatus } from "../home/batchQueue.ts";
import { cloudAcceptsDuration } from "../home/executionAvailability.ts";
import { exportSubtitles, type SubtitleFormat } from "../home/exportSubtitles.ts";
import "./BatchPage.css";

interface BatchPageProps {
  active: boolean;
  media: MediaEntry[];
  selected: ReadonlySet<string>;
  setSelected: (selected: ReadonlySet<string>) => void;
  /** 当前转写引擎在云端：超过时长上限的视频不能选。 */
  onCloud: boolean;
  runningTasks: ReadonlyMap<string, TaskHistoryEntry>;
  queue: BatchState;
  importing: boolean;
  message: string;
  messageTone: NoticeTone;
  onDismissMessage: () => void;
  onAddFiles: () => void;
  onOpen: (entry: MediaEntry) => void;
  onEnqueue: BatchSettings["onEnqueue"];
  onStop: () => Promise<void>;
  onResume: () => void;
  onRetryFailed: () => void;
  onRemove: (mediaId: string) => void;
  onClearFinished: () => void;
  /** 设置区由 App 画（它拿着引擎、账户这些状态），这里只给出选中的视频。 */
  renderSettings: (batch: BatchSettings) => ReactNode;
}

const STATUS_LABELS: Record<BatchStatus, string> = {
  waiting: "等待", running: "处理中", done: "完成", failed: "失败", cancelled: "已取消",
};

const FORMAT_OPTIONS: Array<{ value: SubtitleFormat; label: string }> = [
  { value: "ass", label: "ASS（保留说话人和样式）" },
  { value: "srt-both", label: "SRT · 双语" },
  { value: "srt-zh", label: "SRT · 仅译文" },
  { value: "srt-ja", label: "SRT · 仅原文" },
];

type ExportTarget = "source" | "pick";

const TARGET_OPTIONS: Array<{ value: ExportTarget; label: string }> = [
  { value: "source", label: "存到视频所在文件夹" },
  { value: "pick", label: "存到指定文件夹…" },
];

const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, "");

export function BatchPage(props: BatchPageProps) {
  const { active, media, selected, setSelected, onCloud, runningTasks, queue, importing, message, messageTone } = props;
  const [query, setQuery] = useState("");
  const [format, setFormat] = useState<SubtitleFormat>("ass");
  const [target, setTarget] = useState<ExportTarget>("source");
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState<{ text: string; tone: NoticeTone; path: string } | null>(null);
  const [stopping, setStopping] = useState(false);
  const queueSection = useRef<HTMLElement>(null);

  const mediaById = useMemo(() => new Map(media.map((entry) => [entry.id, entry])), [media]);
  const queued = useMemo(() => new Set(queue.items
    .filter((item) => item.status === "waiting" || item.status === "running")
    .map((item) => item.mediaId)), [queue.items]);

  /** 不能选的原因；空串就是能选。 */
  const reasonOff = (entry: MediaEntry): string => !entry.available ? "找不到文件"
    : queued.has(entry.id) ? "已在队列里"
      : runningTasks.has(entry.id) ? "正在处理"
        : onCloud && !cloudAcceptsDuration(entry.duration) ? "超过云端 2 小时上限" : "";

  const listed = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return media
      .filter((entry) => !needle || entry.title.toLocaleLowerCase().includes(needle))
      .sort((left, right) => (right.lastAccess || right.addedAt) - (left.lastAccess || left.addedAt));
  }, [media, query]);
  const picked = media.filter((entry) => selected.has(entry.id) && reasonOff(entry) === "");
  // 全选只勾还没有字幕的，免得顺手把改好的字幕换掉。
  const fresh = listed.filter((entry) => !entry.documentAvailable && reasonOff(entry) === "");
  const allFresh = fresh.length > 0 && fresh.every((entry) => selected.has(entry.id));

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (!next.delete(id)) next.add(id);
    setSelected(next);
  };
  const toggleFresh = () => {
    const next = new Set(selected);
    fresh.forEach((entry) => { if (allFresh) next.delete(entry.id); else next.add(entry.id); });
    setSelected(next);
  };

  const enqueue: BatchSettings["onEnqueue"] = (items) => {
    props.onEnqueue(items);
    setSelected(new Set());
    queueSection.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const count = (status: BatchStatus) => queue.items.filter((item) => item.status === status).length;
  const waiting = count("waiting"), running = count("running"), done = count("done");
  const failed = count("failed") + count("cancelled");
  const exportable = queue.items.filter((item) => item.status === "done")
    .map((item) => mediaById.get(item.mediaId))
    .filter((entry): entry is MediaEntry => entry?.documentAvailable === true);

  const stop = async () => {
    setStopping(true);
    try {
      await props.onStop();
    } finally {
      setStopping(false);
    }
  };

  const exportAll = async () => {
    setExportNote(null);
    try {
      const folder = target === "pick" ? await mediaLibrary.pickSubtitleFolder() : null;
      if (folder === "") return;
      setExporting(true);
      const { saved, failed: missed } = await exportSubtitles(exportable, format, folder);
      const detail = missed.map((item) => `${item.title}：${item.message}`).join("；");
      const folders = new Set(saved.map(folderOf));
      const place = folders.size === 1 ? [...folders][0] : "各自视频所在的文件夹";
      setExportNote({
        text: missed.length === 0 ? `已导出 ${saved.length} 个字幕到 ${place}` : `导出 ${saved.length} 个，失败 ${missed.length} 个。${detail}`,
        tone: missed.length === 0 ? "success" : "warn",
        path: folders.size === 1 ? saved[0]! : "",
      });
    } catch (error) {
      setExportNote({ text: `导出失败：${error instanceof Error ? error.message : String(error)}`, tone: "warn", path: "" });
    } finally {
      setExporting(false);
    }
  };

  const queueRow = (item: BatchItem) => {
    const entry = mediaById.get(item.mediaId);
    const snapshot = item.status === "running" ? runningTasks.get(item.mediaId)?.snapshot : undefined;
    const progress = snapshot ? Math.round(taskProgress(snapshot, stageElapsedMs(snapshot))) : 0;
    const detail = item.status === "failed" ? item.error
      : item.status !== "running" ? ""
        : snapshot ? `${taskStageLabel(snapshot.stage, snapshot.state)} · ${progress}%`
          : item.taskId ? "处理中" : item.request.provider === "cloud" ? "正在上传音轨" : "正在启动";
    return (
      <li key={item.mediaId} className={`batch-queue-row is-${item.status}`}>
        <div className="batch-row-copy">
          <strong title={entry?.title ?? item.title}>{entry?.title ?? item.title}</strong>
          {detail && <small title={detail}>{detail}</small>}
          {item.status === "running" && <span className="batch-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><i style={{ width: `${progress}%` }} /></span>}
        </div>
        <span className="badge batch-status">{item.status === "waiting" && !queue.active ? "已暂停" : STATUS_LABELS[item.status]}</span>
        {item.status === "done" && entry?.documentAvailable && <button type="button" className="accent-button btn-sm" onClick={() => props.onOpen(entry)}>编辑字幕</button>}
        {item.status !== "running" && <button type="button" className="batch-remove" aria-label={`移出队列：${item.title}`} title="移出队列" onClick={() => props.onRemove(item.mediaId)}>×</button>}
      </li>
    );
  };

  return (
    <section className="batch-page" hidden={!active}>
      <Notice message={message} tone={messageTone} autoDismissMs={messageTone === "warn" ? 0 : undefined} onDismiss={props.onDismissMessage} />

      <section className="panel batch-panel" aria-labelledby="batch-pick-title">
        <header className="batch-head">
          <h2 id="batch-pick-title">选择视频{picked.length > 0 && <small>已选 {picked.length} 个</small>}</h2>
          <input type="search" aria-label="搜索标题" placeholder="搜索标题" value={query} onChange={(event) => setQuery(event.target.value)} />
          <button type="button" className="quiet-button btn-sm" title="只勾选还没有字幕的视频" disabled={fresh.length === 0} onClick={toggleFresh}>{allFresh ? "取消全选" : "全选未处理"}</button>
          <button type="button" className="quiet-button btn-sm" disabled={importing} onClick={props.onAddFiles}>{importing ? "正在添加…" : "添加本地文件"}</button>
        </header>
        {listed.length === 0 ? (
          <p className="batch-empty">{media.length === 0 ? "把视频拖进来，或点「添加本地文件」" : "没有匹配的视频"}</p>
        ) : (
          <ul className="batch-media">
            {listed.map((entry) => {
              const off = reasonOff(entry);
              return (
                <li key={entry.id}>
                  <label className={off ? "is-off" : undefined}>
                    <input type="checkbox" checked={!off && selected.has(entry.id)} disabled={off !== ""} onChange={() => toggle(entry.id)} />
                    <span className="batch-title" title={entry.title}>{entry.title}</span>
                    {off ? <span className="badge">{off}</span> : entry.documentAvailable && <span className="badge batch-has-subtitles">已有字幕</span>}
                    <time>{formatDuration(entry.duration)}</time>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="panel batch-panel" aria-labelledby="batch-settings-title">
        <header className="batch-head"><h2 id="batch-settings-title">处理设置<small>所有选中的视频共用</small></h2></header>
        {props.renderSettings({ entries: picked, visible: active, onEnqueue: enqueue })}
      </section>

      <section className="panel batch-panel" ref={queueSection} aria-labelledby="batch-queue-title">
        <header className="batch-head">
          <h2 id="batch-queue-title">队列{queue.items.length > 0 && <small>完成 {done} / {queue.items.length}{failed > 0 ? `，未完成 ${failed}` : ""}</small>}</h2>
          {(queue.active || running > 0) && <button type="button" className="danger-button btn-sm" disabled={stopping || !queue.active} title="取消当前视频并暂停，已完成的环节会保留" onClick={() => void stop()}>{stopping || !queue.active ? "正在停止…" : "停止"}</button>}
          {!queue.active && running === 0 && waiting > 0 && <button type="button" className="primary-button btn-sm" onClick={props.onResume}>继续</button>}
          {failed > 0 && <button type="button" className="quiet-button btn-sm" onClick={props.onRetryFailed}>重试失败的</button>}
          {done + failed > 0 && <button type="button" className="ghost-button btn-sm" title="只清空列表，字幕不受影响" onClick={props.onClearFinished}>清除已结束</button>}
        </header>
        {queue.notice && <p className="batch-warning" role="status">{queue.notice}</p>}
        {queue.items.length === 0
          ? <p className="batch-empty">还没有任务。一次处理一个视频，离开这个页面也会继续。</p>
          : <ul className="batch-queue">{queue.items.map(queueRow)}</ul>}
        {exportable.length > 0 && (
          <footer className="batch-export">
            <CustomSelect<SubtitleFormat> ariaLabel="导出格式" value={format} options={FORMAT_OPTIONS} onChange={setFormat} />
            <CustomSelect<ExportTarget> ariaLabel="保存位置" value={target} options={TARGET_OPTIONS} onChange={setTarget} />
            <button type="button" className="primary-button" disabled={exporting} onClick={() => void exportAll()}>{exporting ? "正在导出…" : `导出字幕（${exportable.length} 个）`}</button>
          </footer>
        )}
        {exportNote && <p className={`batch-export-note ${exportNote.tone}`} role="status">
          <span>{exportNote.text}</span>
          {exportNote.path && <button type="button" className="inline-link" onClick={() => void mediaLibrary.revealInFolder(exportNote.path)}>打开文件夹</button>}
        </p>}
      </section>
    </section>
  );
}
