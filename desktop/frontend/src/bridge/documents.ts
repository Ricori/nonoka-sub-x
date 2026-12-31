import { Service as ProviderService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/provider/index.js";
import type { AegStoredDocument, AssImportRef, EditDocument } from "../documents/types.ts";
import type { SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import type { TaskAxis, TaskProjectionPolicy } from "../providers/types.ts";

export interface Peaks {
  per_sec: number;
  duration: number;
  peaks: number[];
}

export interface DocumentBackupOption {
  id: string;
  kind: string;
  label: string;
  rev: number;
  created_at: string;
}

export interface DocumentBackupList {
  document_id: string;
  rev: number;
  source?: EditDocument["version_source"];
  backups: DocumentBackupOption[];
}

export type DocumentReadOutcome =
  | { kind: "saved"; document: EditDocument }
  | { kind: "failed"; error: unknown }
  | { kind: "cancelled" };

export type DocumentSaveOutcome =
  | { kind: "saved"; document: EditDocument }
  | { kind: "conflict"; error: unknown }
  | { kind: "failed"; error: unknown }
  | { kind: "cancelled" };

function isRevisionConflict(error: unknown): boolean {
  const value = error as { code?: unknown; status?: unknown; message?: unknown } | null;
  const message = String(value?.message ?? error ?? "").toLowerCase();
  return value?.status === 409 || value?.code === "revision_conflict"
    || message.includes("revision_conflict") || message.includes("revision conflict");
}

function isDocumentNotFound(error: unknown): boolean {
  const value = error as { code?: unknown; status?: unknown; message?: unknown } | null;
  const message = String(value?.message ?? error ?? "").toLowerCase();
  return value?.status === 404 || value?.code === "document_not_found"
    || message.includes("document_not_found") || message.includes("unknown document");
}

function hasSavedIdentity(document: EditDocument, expectedID: string): boolean {
  return (document.document_id || document.video_id) === expectedID
    && Number.isInteger(document.rev) && document.rev >= 0;
}

/** One earlier version of a document, as the version list shows it */
export interface DocumentVersion {
  rev: number;
  savedAt: string;
  lines: number;
  /** What replaced this version; "" for an ordinary save */
  before: "" | "import" | "task" | "restore";
}

export const documents = {
  async readSaved(documentID: string, signal?: AbortSignal): Promise<DocumentReadOutcome> {
    if (signal?.aborted) return { kind: "cancelled" };
    try {
      const document = await ProviderService.Document(documentID) as unknown as EditDocument;
      if (signal?.aborted) return { kind: "cancelled" };
      if (!document || !hasSavedIdentity(document, documentID)) {
        return { kind: "failed", error: new Error("文档读取未返回匹配的稳定身份和修订号") };
      }
      return { kind: "saved", document };
    } catch (error) {
      if (signal?.aborted) return { kind: "cancelled" };
      return { kind: "failed", error };
    }
  },
  async read(videoID: string): Promise<EditDocument> {
    const outcome = await this.readSaved(videoID);
    if (outcome.kind === "saved") return outcome.document;
    if (outcome.kind === "cancelled") throw new Error("document read cancelled");
    throw outcome.error;
  },
  async backups(videoID: string): Promise<DocumentBackupList> {
    return await ProviderService.DocumentBackups(videoID) as unknown as DocumentBackupList;
  },
  async readBackup(videoID: string, backupID: string, expectedRev: number): Promise<EditDocument> {
    return await ProviderService.ReadDocumentBackup(videoID, {
      backup_id: backupID,
      expected_rev: expectedRev,
    }) as unknown as EditDocument;
  },
  /** Capture the current target revision for a task's atomic result projection. */
  async replacementTaskPolicy(
    videoID: string,
    options: { preserveUserState?: boolean } = {},
  ): Promise<TaskProjectionPolicy> {
    const preserveUserState = options.preserveUserState ?? true;
    const outcome = await this.readSaved(videoID);
    if (outcome.kind === "saved") {
      return {
        resultMode: "replace",
        targetDocumentID: videoID,
        expectedRevision: outcome.document.rev,
        preserveUserState,
        ...(preserveUserState && typeof outcome.document.styles === "string"
          ? { styles: outcome.document.styles } : {}),
      };
    }
    if (outcome.kind === "cancelled") throw new Error("document read cancelled");
    if (isDocumentNotFound(outcome.error)) {
      return { resultMode: "replace", targetDocumentID: videoID, expectedRevision: -1, preserveUserState };
    }
    throw outcome.error;
  },
  async peaks(videoID: string): Promise<Peaks | null> {
    try {
      return await ProviderService.DocumentPeaks(videoID) as unknown as Peaks;
    } catch {
      return null;
    }
  },
  async save(videoID: string, document: EditDocument): Promise<EditDocument> {
    return await ProviderService.SaveDocument(videoID, document as unknown as Record<string, unknown>) as unknown as EditDocument;
  },
  async saveWorkingCopy(videoID: string, document: EditDocument, signal?: AbortSignal): Promise<DocumentSaveOutcome> {
    // Once the request has crossed the bridge, a later cancellation cannot
    // make a committed revision disappear from this session's result.
    if (signal?.aborted) return { kind: "cancelled" };
    try {
      const saved = await this.save(videoID, document);
      if (!saved || !hasSavedIdentity(saved, videoID) || saved.rev <= document.rev) {
        return { kind: "failed", error: new Error("文档保存未返回匹配身份和新修订号") };
      }
      return { kind: "saved", document: saved };
    } catch (error) {
      return isRevisionConflict(error)
        ? { kind: "conflict", error }
        : { kind: "failed", error };
    }
  },
  /** 以前保存过的版本，新的在前 */
  async history(videoID: string): Promise<DocumentVersion[]> {
    const result = await ProviderService.DocumentHistory(videoID) as unknown as {
      versions: Array<{ rev: number; saved_at: string; lines: number; before: DocumentVersion["before"] }>;
    };
    return result.versions.map(({ saved_at, ...version }) => ({ ...version, savedAt: saved_at }));
  },
  async version(videoID: string, rev: number): Promise<EditDocument> {
    return await ProviderService.DocumentVersion(videoID, rev) as unknown as EditDocument;
  },
  /** 恢复到以前的版本；现在这份先存进历史。currentRev 对不上（别处保存过）会报版本冲突 */
  async restore(videoID: string, rev: number, currentRev: number): Promise<EditDocument> {
    return await ProviderService.RestoreDocument(videoID, rev, currentRev) as unknown as EditDocument;
  },
  /** 导入时加轨道：和保存一样，但导入前的那份在历史里标出来、多留一阵 */
  async saveImported(videoID: string, document: EditDocument): Promise<EditDocument> {
    return await ProviderService.SaveDocument(videoID, { ...document, before: "import" } as unknown as Record<string, unknown>) as unknown as EditDocument;
  },
  /** 记下这次任务要落在哪条轴上；传 null 清掉，免得上一次导入的轴影响下一次转写。 */
  async setAxis(
    videoID: string,
    axis: TaskAxis | null,
    intent?: TaskProjectionPolicy,
    taskID?: string,
  ): Promise<void> {
    const value = intent ? {
      kind: "result-policy",
      axis,
      result_mode: intent.resultMode,
      target_document_id: intent.targetDocumentID,
      expected_revision: intent.expectedRevision,
      ...(intent.styles === undefined ? {} : { styles: intent.styles }),
      ...(intent.preserveUserState === undefined ? {} : { preserve_user_state: intent.preserveUserState }),
      ...(taskID ? { task_id: taskID } : {}),
    } : axis;
    await ProviderService.SetDocumentAxis(videoID, value as unknown as Record<string, unknown> | null);
  },
  /** Update only the durable result decision, leaving a task's imported axis intact. */
  async setResultPolicy(
    videoID: string,
    intent: TaskProjectionPolicy,
    retryTaskID?: string,
  ): Promise<void> {
    await ProviderService.SetDocumentAxis(videoID, {
      kind: "result-policy",
      result_mode: intent.resultMode,
      target_document_id: intent.targetDocumentID,
      expected_revision: intent.expectedRevision,
      ...(intent.styles === undefined ? {} : { styles: intent.styles }),
      ...(intent.preserveUserState === undefined ? {} : { preserve_user_state: intent.preserveUserState }),
      ...(retryTaskID ? { retry_task_id: retryTaskID, task_id: retryTaskID } : {}),
    });
  },
  async clearResultPolicy(videoID: string): Promise<void> {
    await ProviderService.SetDocumentAxis(videoID, { kind: "clear-result-policy" });
  },
  /** 中文轴 / 双语轴：不跑任务，直接落成可编辑文档。 */
  async importAxis(input: {
    videoID: string; axis: TaskAxis; title: string; sourcePath: string;
    fingerprint?: string; duration?: number;
    assDocument?: SharedSubtitleDocument;
    aegDocument?: AegStoredDocument;
    styles?: string;
    preserveUserState?: boolean;
    resultMode?: "replace" | "keep";
    targetDocumentID?: string;
    expectedRevision?: number | null;
  }): Promise<EditDocument> {
    return await ProviderService.ImportDocument({
      video_id: input.videoID,
      axis: input.axis as unknown as Record<string, unknown>,
      title: input.title,
      source_path: input.sourcePath,
      fingerprint: input.fingerprint ?? "",
      duration: input.duration ?? 0,
      ass_document: input.assDocument as unknown as Record<string, unknown> | undefined,
      aeg_document: input.aegDocument as unknown as Record<string, unknown> | undefined,
      ...(input.styles === undefined ? {} : { styles: input.styles }),
      ...(input.preserveUserState === undefined ? {} : { preserve_user_state: input.preserveUserState }),
      result_mode: input.resultMode ?? "replace",
      target_document_id: input.targetDocumentID ?? input.videoID,
      expected_revision: input.expectedRevision ?? null,
    }) as unknown as EditDocument;
  },
  /** 打开 ASS：编辑器解析好的句子和样式，连同原文件一起存下；整份替换现有文档 */
  async importAss(input: {
    videoID: string; title: string; sourcePath: string; fingerprint?: string; duration?: number;
    ass: Omit<AssImportRef, "sha"> & { text: string };
    document: Pick<EditDocument, "subtitles" | "tracks" | "track_meta" | "styles">;
  }): Promise<EditDocument> {
    return await ProviderService.ImportDocument({
      video_id: input.videoID,
      title: input.title,
      source_path: input.sourcePath,
      fingerprint: input.fingerprint ?? "",
      duration: input.duration ?? 0,
      ass: input.ass as unknown as Record<string, unknown>,
      document: input.document as unknown as Record<string, unknown>,
    }) as unknown as EditDocument;
  },
  /** Pass the loaded draft's digest when the source must match that revision. */
  async assSource(videoID: string, sha?: string): Promise<{ sha: string; text: string }> {
    const result = await ProviderService.DocumentAss(videoID, sha ?? "") as unknown as { sha: string; text: string };
    return { sha: result.sha, text: result.text };
  },
};
