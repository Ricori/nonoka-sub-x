import type { EditorMode } from "../editor/mode.ts";
import type { MediaEntry } from "../bridge/library.ts";
import { taskActivityText } from "../app/format.ts";
import { activeStates } from "../app/types.ts";
import type { ExecutionProvider, ProviderID, TaskRequest, TaskSnapshot } from "../providers/types.ts";
import { rebindRequest } from "./defaultRequest.ts";

export type BatchStatus = "waiting" | "running" | "done" | "failed" | "cancelled";

export interface BatchItem {
  mediaId: string;
  title: string;
  request: TaskRequest;
  editorMode?: EditorMode;
  status: BatchStatus;
  /** The task that ran (or is running) this item; a retry continues it from its checkpoints. */
  taskId: string;
  error: string;
  /** The user agreed to replace the subtitles this media already had. */
  replace: boolean;
}

export interface BatchState {
  active: boolean;
  items: BatchItem[];
  /** Why the queue is not moving; shown on the page. */
  notice: string;
}

export interface BatchHost {
  provider(id: ProviderID): ExecutionProvider;
  media(id: string): MediaEntry | undefined;
  /** Another task has to end before this item may start. */
  blocked(item: BatchItem): boolean;
  /** Starts a new task the way the single-video dialog does. */
  start(request: TaskRequest, entry: MediaEntry, editorMode?: EditorMode): Promise<TaskSnapshot>;
  /** A task was started or resumed for this media. */
  started(snapshot: TaskSnapshot, entry: MediaEntry): void;
  /** A fresh snapshot of the running task. */
  observed(snapshot: TaskSnapshot): void;
  load(): Promise<unknown>;
  save(state: BatchState): Promise<unknown>;
}

// Failures every other video would hit too, so the queue stops instead of burning through.
const SHARED_FAILURES = new Set([
  "missing_llm_key", "missing_gpu", "gpu_driver_outdated", "missing_model", "missing_dependency",
  "insufficient_disk", "quota_exceeded", "auth_failed",
]);
const MAX_FAILURES_IN_A_ROW = 3;

const BLOCKED_NOTICE = "有别的任务在跑，等它结束后开始";
const errorText = (value: unknown) => value instanceof Error ? value.message : String(value);
const unfinished = (item: BatchItem) => item.status === "waiting" || item.status === "running";

export const batchRemaining = (state: BatchState): number => state.items.filter(unfinished).length;

function restored(value: unknown): BatchState {
  const raw = value as Partial<BatchState> | null;
  const items = (Array.isArray(raw?.items) ? raw.items : []).filter((item) => item?.mediaId && item.request);
  // Closed while the task was being started: its id was never recorded, so start it again.
  const settled = items.map((item): BatchItem => item.status === "running" && !item.taskId ? { ...item, status: "waiting" } : item);
  const running = settled.some((item) => item.status === "running");
  const waiting = settled.filter((item) => item.status === "waiting").length;
  return {
    items: settled,
    active: running,
    notice: !running && waiting > 0 ? `上次还有 ${waiting} 个没处理，点「继续」接着处理` : "",
  };
}

/** Runs queued videos one at a time, each as an ordinary single-video task. */
export class BatchQueue {
  private state: BatchState = { active: false, items: [], notice: "" };
  private readonly host: BatchHost;
  private readonly listeners = new Set<() => void>();
  private loaded = false;
  private busy = false;
  private stopping = 0;
  private failures = 0;

  constructor(host: BatchHost) {
    this.host = host;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly current = (): BatchState => this.state;

  async load(): Promise<void> {
    if (this.loaded) return;
    const stored = restored(await this.host.load().catch(() => null));
    if (this.loaded) return;
    this.loaded = true;
    // Anything added before the file was read goes after what it held.
    const added = this.state.items;
    const ids = new Set(added.map((item) => item.mediaId));
    this.set({
      active: stored.active || this.state.active,
      items: [...stored.items.filter((item) => !ids.has(item.mediaId)), ...added],
      notice: this.state.active ? "" : stored.notice,
    });
  }

  enqueue(entries: ReadonlyArray<{ entry: MediaEntry; request: TaskRequest }>, editorMode?: EditorMode): void {
    const open = new Set(this.state.items.filter(unfinished).map((item) => item.mediaId));
    const added = entries.filter(({ entry }) => !open.has(entry.id)).map(({ entry, request }): BatchItem => ({
      mediaId: entry.id,
      title: entry.title,
      request,
      ...(editorMode === "aeg" ? { editorMode } : {}),
      status: "waiting",
      taskId: "",
      error: "",
      replace: entry.documentAvailable,
    }));
    if (added.length === 0) return;
    const ids = new Set(added.map((item) => item.mediaId));
    this.failures = 0;
    this.set({ active: true, notice: "", items: [...this.state.items.filter((item) => !ids.has(item.mediaId)), ...added] });
    void this.tick();
  }

  resume(): void {
    this.failures = 0;
    this.set({ ...this.state, active: true, notice: "" });
    void this.tick();
  }

  retryFailed(): void {
    this.set({
      ...this.state,
      items: this.state.items.map((item) => item.status === "failed" || item.status === "cancelled"
        ? { ...item, status: "waiting", error: "" }
        : item),
    });
    this.resume();
  }

  remove(mediaId: string): void {
    this.set({ ...this.state, items: this.state.items.filter((item) => item.mediaId !== mediaId || item.status === "running") });
  }

  clearFinished(): void {
    this.set({ ...this.state, items: this.state.items.filter(unfinished) });
  }

  /** Cancels the running video and puts it back in line; its finished stages are kept. */
  async stop(): Promise<void> {
    this.set({ ...this.state, active: false, notice: "" });
    const running = this.state.items.find((item) => item.status === "running");
    // Still being started: `begin` sees the queue stopped and cancels the task itself.
    if (!running?.taskId) return;
    this.patch(running.mediaId, { status: "waiting" });
    this.stopping += 1;
    try {
      this.host.observed(await this.host.provider(running.request.provider).cancel(running.taskId));
    } catch {
      // Already over, or unreachable: continuing asks for its state first.
    } finally {
      this.stopping -= 1;
    }
    if (this.state.active) void this.tick();
  }

  /** Moves the queue one step: follows the running task, or starts the next one. */
  async tick(): Promise<void> {
    if (this.busy || this.stopping > 0 || !this.loaded) return;
    this.busy = true;
    let moved = false;
    try {
      const running = this.state.items.find((item) => item.status === "running");
      if (running) {
        moved = await this.follow(running);
      } else if (this.state.active) {
        const next = this.state.items.find((item) => item.status === "waiting");
        if (next) moved = await this.begin(next);
        else this.set({ ...this.state, active: false, notice: "" });
      }
    } finally {
      this.busy = false;
    }
    if (moved) await this.tick();
  }

  private async follow(item: BatchItem): Promise<boolean> {
    let snapshot: TaskSnapshot;
    try {
      snapshot = await this.host.provider(item.request.provider).status(item.taskId);
    } catch {
      return false; // The service is restarting or offline; ask again on the next tick.
    }
    if (this.find(item.mediaId)?.status !== "running") return false;
    this.host.observed(snapshot);
    if (activeStates.has(snapshot.state)) return false;
    if (snapshot.state === "completed") {
      this.failures = 0;
      this.patch(item.mediaId, { status: "done", error: "" });
    } else if (snapshot.state === "cancelled") {
      this.patch(item.mediaId, { status: "cancelled" });
    } else if (snapshot.state === "interrupted") {
      this.patch(item.mediaId, { status: "waiting" });
      this.pause("处理被中断，点「继续」接着处理");
    } else {
      this.fail(item.mediaId, taskActivityText(snapshot), SHARED_FAILURES.has(snapshot.error?.code ?? ""));
    }
    return true;
  }

  private async begin(item: BatchItem): Promise<boolean> {
    const entry = this.host.media(item.mediaId);
    if (!entry?.available) {
      this.patch(item.mediaId, { status: "failed", error: "找不到视频文件" });
      return true;
    }
    if (this.host.blocked(item)) {
      this.set({ ...this.state, notice: BLOCKED_NOTICE });
      return false;
    }
    this.set({ ...this.state, notice: "" });
    this.patch(item.mediaId, { status: "running", error: "" });
    let snapshot: TaskSnapshot;
    try {
      snapshot = await this.launch(item, entry);
    } catch (error) {
      this.fail(item.mediaId, errorText(error), false);
      return true;
    }
    this.host.started(snapshot, entry);
    this.patch(item.mediaId, { taskId: snapshot.task_id });
    if (!this.state.active) {
      this.patch(item.mediaId, { status: "waiting" });
      const cancelled = await this.host.provider(item.request.provider).cancel(snapshot.task_id).catch(() => null);
      if (cancelled) this.host.observed(cancelled);
      return false;
    }
    return !activeStates.has(snapshot.state);
  }

  private async launch(item: BatchItem, entry: MediaEntry): Promise<TaskSnapshot> {
    const provider = this.host.provider(item.request.provider);
    let previous: TaskSnapshot | null = null;
    if (item.taskId) {
      previous = await provider.status(item.taskId).catch((error: unknown) => {
        // A cloud task we cannot see may still be running, and a new one would be charged.
        if (item.request.provider === "cloud") throw error;
        return null;
      });
      if (previous && (activeStates.has(previous.state) || previous.state === "completed")) return previous;
    }
    // Subtitles that appeared after this was queued are not the queue's to replace.
    if (entry.documentAvailable && !item.replace) throw new Error("排队期间已经有了字幕，没有覆盖；要重新处理请再次加入队列");
    if (previous) return previous.state === "interrupted" ? provider.resume(item.taskId) : provider.retry(item.taskId);
    return this.host.start(rebindRequest(item.request, entry), entry, item.editorMode);
  }

  private fail(mediaId: string, error: string, shared: boolean): void {
    this.failures += 1;
    this.patch(mediaId, { status: "failed", error });
    if (shared) this.pause("队列已暂停：其他视频也会遇到同样的问题，处理好后点「重试失败的」");
    else if (this.failures >= MAX_FAILURES_IN_A_ROW) this.pause(`连续 ${this.failures} 个失败，队列已暂停`);
  }

  private pause(notice: string): void {
    this.set({ ...this.state, active: false, notice });
  }

  private find(mediaId: string): BatchItem | undefined {
    return this.state.items.find((item) => item.mediaId === mediaId);
  }

  private patch(mediaId: string, change: Partial<BatchItem>): void {
    this.set({ ...this.state, items: this.state.items.map((item) => item.mediaId === mediaId ? { ...item, ...change } : item) });
  }

  private set(state: BatchState): void {
    if (state.active === this.state.active && state.notice === this.state.notice && state.items === this.state.items) return;
    this.state = state;
    if (this.loaded) void this.host.save(state).catch(() => undefined);
    for (const listener of this.listeners) listener();
  }
}
