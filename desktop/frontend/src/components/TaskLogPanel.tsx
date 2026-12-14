import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openQQGroup, QQ_GROUP_URL } from "../app/community.ts";
import type { ProviderID, TaskEvent, TaskEventPage } from "../providers/types.ts";
import { friendlyTaskLog, rawTaskLog } from "./taskLog.ts";
import "./TaskLogPanel.css";

/** Reading a task's events is a provider capability. The page passes in the
    matching provider's reader rather than coupling the panel to either one. */
export type TaskLogSource = (taskId: string, afterCursor: number) => Promise<TaskEventPage>;

const logPollIntervalMs = 6_000;
const logLineLimit = 1000;
const followThresholdPx = 24;

function eventTime(value: string): string {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return "--:--:--";
  return new Date(parsed).toLocaleTimeString("zh-CN", { hour12: false });
}

export function TaskLogPanel({ taskId, active, failed = false, provider, source }: { taskId: string; active: boolean; failed?: boolean; provider: ProviderID; source: TaskLogSource }) {
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [follow, setFollow] = useState(true);
  const [showRaw, setShowRaw] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef(0);

  // Events are append-only and cursor addressed, so a running task is polled
  // from the last cursor seen rather than re-read from the beginning.
  useEffect(() => {
    let cancelled = false;
    // A slow response (a cold API container can take longer than the poll
    // interval) must not overlap the next pull: both would ask from the same
    // cursor, and the later one to land appended its events a second time.
    let inFlight = false;
    cursorRef.current = 0;
    setEvents([]);
    setError("");
    const pull = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const page = await source(taskId, cursorRef.current);
        if (cancelled) return;
        setError("");
        const fresh = page.events.filter((event) => event.cursor > cursorRef.current);
        if (fresh.length === 0) return;
        cursorRef.current = fresh[fresh.length - 1].cursor;
        setEvents((current) => [...current, ...fresh].slice(-logLineLimit));
      } catch (value) {
        if (!cancelled) setError(value instanceof Error ? value.message : String(value));
      } finally {
        inFlight = false;
      }
    };
    void pull();
    if (!active) return () => { cancelled = true; };
    const timer = window.setInterval(() => void pull(), logPollIntervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [active, source, taskId]);

  const entries = useMemo(
    () => (showRaw ? rawTaskLog(events) : friendlyTaskLog(events, provider)),
    [events, provider, showRaw],
  );

  useEffect(() => {
    const body = bodyRef.current;
    if (body && follow) body.scrollTop = body.scrollHeight;
  }, [entries, follow]);

  const lines = useMemo(
    () => entries.map((entry) => `${eventTime(entry.timestamp)} [${entry.label}] ${entry.text}`),
    [entries],
  );

  const copy = useCallback(() => {
    navigator.clipboard.writeText(lines.join("\n")).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => setCopied(false));
  }, [lines]);

  const subtitle = active
    ? showRaw
      ? "引擎原始输出"
      : provider === "cloud"
        ? "云端处理进度"
        : "任务处理进度"
    : `共 ${entries.length} 条记录`;

  return (
    <section className="task-log-panel">
      <header className="task-log-heading">
        <strong>{showRaw ? "原始日志" : "处理日志"}</strong>
        <small>{subtitle}</small>
        <button
          aria-pressed={showRaw}
          className={showRaw ? "active" : undefined}
          disabled={events.length === 0}
          onClick={() => setShowRaw((current) => !current)}
          title={showRaw ? "切回简洁易读的处理日志" : "查看引擎原始输出，便于排查问题"}
          type="button"
        >
          原始日志
        </button>
        <button disabled={lines.length === 0} onClick={copy} type="button">{copied ? "已复制" : "复制全部"}</button>
      </header>
      <div
        className={showRaw ? "task-log-body is-raw" : "task-log-body"}
        onScroll={(event) => {
          const body = event.currentTarget;
          setFollow(body.scrollHeight - body.scrollTop - body.clientHeight <= followThresholdPx);
        }}
        ref={bodyRef}
      >
        {entries.length === 0
          ? <p className="task-log-empty">{error || (active ? "等待任务输出…" : "该任务没有留下日志记录。")}</p>
          : entries.map((entry) => (
            <p className={`task-log-line task-log-${entry.tone}`} key={entry.cursor}>
              <time>{eventTime(entry.timestamp)}</time>
              <b>{entry.label}</b>
              <span>{entry.text}</span>
            </p>
          ))}
      </div>
      {error && entries.length > 0 && <p className="task-log-error">{error}</p>}
      {failed && (
        <p className="task-log-help">
          <span>遇到解决不了的报错？可切换到「原始日志」后点「复制全部」，再</span>
          <a
            href={QQ_GROUP_URL}
            onClick={(event) => {
              event.preventDefault();
              openQQGroup();
            }}
          >
            加入 QQ 交流群反馈 ↗
          </a>
        </p>
      )}
      {!follow && active && (
        <button className="task-log-follow" onClick={() => setFollow(true)} type="button">回到最新 ↓</button>
      )}
    </section>
  );
}
