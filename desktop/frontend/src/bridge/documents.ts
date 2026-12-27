import { Service as ProviderService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/provider/index.js";
import type { AssImportRef, EditDocument } from "../documents/types.ts";
import type { TaskAxis } from "../providers/types.ts";


export interface Peaks {
  per_sec: number;
  duration: number;
  peaks: number[];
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
  async read(videoID: string): Promise<EditDocument> {
    return await ProviderService.Document(videoID) as unknown as EditDocument;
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
  async setAxis(videoID: string, axis: TaskAxis | null): Promise<void> {
    await ProviderService.SetDocumentAxis(videoID, axis as unknown as Record<string, unknown> | null);
  },
  /** 中文轴 / 双语轴：不跑任务，直接落成可编辑文档。 */
  async importAxis(input: {
    videoID: string; axis: TaskAxis; title: string; sourcePath: string;
    fingerprint?: string; duration?: number;
  }): Promise<EditDocument> {
    return await ProviderService.ImportDocument({
      video_id: input.videoID,
      axis: input.axis as unknown as Record<string, unknown>,
      title: input.title,
      source_path: input.sourcePath,
      fingerprint: input.fingerprint ?? "",
      duration: input.duration ?? 0,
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
  /** 文档打开时用的那份 ASS 原文（UTF-8） */
  async assSource(videoID: string): Promise<{ sha: string; text: string }> {
    const result = await ProviderService.DocumentAss(videoID) as unknown as { sha: string; text: string };
    return { sha: result.sha, text: result.text };
  },
};
