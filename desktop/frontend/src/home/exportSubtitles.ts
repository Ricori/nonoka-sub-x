import { assStyles } from "../bridge/assStyles.ts";
import { documents } from "../bridge/documents.ts";
import { mediaLibrary } from "../bridge/library.ts";
import type { MediaEntry } from "../bridge/library.ts";
import type { EditDocument } from "../documents/types.ts";
import type { SrtLang } from "../subtitles/build.ts";
import { openedAss } from "../subtitles/ass/opened.ts";
import { documentAss, documentSrt, type SubtitleRange } from "../subtitles/document.ts";
import { srtSuffix } from "../subtitles/srtSuffix.ts";

export type SubtitleFormat = "ass" | `srt-${SrtLang}`;

/** 本机默认模板：文档自带样式表时用不上，只给还没迁移过的老文档兜底，与编辑器同口径 */
const storedStyles = async (): Promise<string> => {
  try {
    return (await assStyles.get()) || "";
  } catch {
    return "";
  }
};

/** 不开编辑器，把存着的文档拼成 ASS；与编辑器导出的逐字相同。 */
export async function renderDocumentAss(mediaId: string, document: EditDocument, range?: SubtitleRange): Promise<string> {
  const [styles, media] = await Promise.all([storedStyles(), mediaLibrary.get(mediaId).catch(() => null)]);
  const assText = document.ass_import && !document.aeg_document
    ? await documents.assSource(mediaId, document.ass_import.sha).then((source) => source.text).catch(() => null)
    : null;
  const opened = document.ass_import && assText !== null ? openedAss(assText, document.ass_import) : null;
  const frame = media?.width && media.height ? { x: media.width, y: media.height } : undefined;
  return documentAss(document, styles, range, {}, opened, frame);
}

export interface ExportOutcome {
  /** 写出的文件路径 */
  saved: string[];
  failed: Array<{ title: string; message: string }>;
}

/** 逐个写进 `folder`；不给就各自存到视频旁边。一个失败不影响其他。 */
export async function exportSubtitles(entries: readonly MediaEntry[], format: SubtitleFormat, folder: string | null): Promise<ExportOutcome> {
  const outcome: ExportOutcome = { saved: [], failed: [] };
  for (const entry of entries) {
    try {
      const document = await documents.read(entry.id);
      const base = entry.title.replace(/\.[a-z0-9]{2,4}$/i, "") || entry.id;
      const lang = format === "ass" ? null : format.slice("srt-".length) as SrtLang;
      const content = lang ? documentSrt(document, lang) : await renderDocumentAss(entry.id, document);
      if (!content.trim()) throw new Error("没有这种语言的字幕");
      const name = lang ? `${base}${srtSuffix(lang, content)}.srt` : `${base}.ass`;
      outcome.saved.push(folder === null
        ? await mediaLibrary.saveSubtitleBesideMedia(entry.id, name, content)
        : await mediaLibrary.saveSubtitleToFolder(folder, name, content));
    } catch (error) {
      outcome.failed.push({ title: entry.title, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return outcome;
}
