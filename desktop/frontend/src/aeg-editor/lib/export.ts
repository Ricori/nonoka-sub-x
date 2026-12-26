import { desktopWindows } from "../../bridge/windows.ts";
import { mediaLibrary } from "../../bridge/library.ts";
import { buildSrtFrom, type SrtLang } from "./assProjection.ts";
import { retimeEventText } from "../../subtitles/ass/retime.ts";
import { assSec, assTs } from "../../subtitles/format.ts";
import {
  exportAssDocument, importAssDocument, karaokeTemplaterResultState,
} from "../../subtitles/sharedDocument.ts";
import type { SubtitleSource } from "../../subtitles/types.ts";
import { joinPieces, normalizePieces, piecesDuration, srcToOut, type Piece } from "../../subtitles/pieces.ts";
import {
  aegOriginalsAreVisible, aegPreviewOriginalVisibilityProjection,
} from "../../subtitles/aegOriginalVisibility.ts";
import type { CtxItem } from "../types.ts";
import { docSource, buildAss, buildRenderAss } from "./assBuild.ts";
import { captureEditorSession, editorSession, getVid, isCurrentEditorSession } from "../session.ts";
import { docStore } from "../store/docStore.ts";
import { toast, showCtx } from "../store/uiStore.ts";
import { videoSize } from "./media.ts";

const EDIT_SUFFIX = " - 剪辑";
const OUTDATED_TEMPLATER_EXPORT_WARNING = "模板结果可能已过期，将使用当前生成结果导出。";

function piecesAegAss(full: string, pieces: readonly Piece[]): string {
  const document = importAssDocument(full.replace(/\r\n?/g, "\n"));
  const removed = new Map<string, readonly string[]>();
  const map = (time: number) => srcToOut(pieces, time);
  for (const event of document.events) {
    const effect = event.fields.effect?.trim() ?? "";
    if (event.kind === "Comment" && /^(?:template|code)(?:\s|$)/i.test(effect)) continue;

    const start = assSec(event.fields.start ?? "");
    const end = assSec(event.fields.end ?? "");
    const outputStart = map(start);
    const outputEnd = map(end);
    if (outputEnd - outputStart < 0.01) {
      removed.set(event.id, []);
      continue;
    }
    event.fields.start = assTs(outputStart);
    event.fields.end = assTs(outputEnd);
    event.text = retimeEventText(event.text, start, end, map);
  }
  return exportAssDocument(document, removed);
}

interface AegExportScope {
  pieces: Piece[];
  rangeLabel: string;
  edited: boolean;
}

function sourceForSrt(): SubtitleSource {
  const source = docSource();
  const document = docStore.get().assDocument;
  if (!document) return source;
  const segments = [...source.segs, ...source.tracks.flatMap(track => track.segs)];
  const hiddenIDs = aegPreviewOriginalVisibilityProjection(document, segments).hiddenOriginalEventIDs;
  const hideOriginal = <T extends { ja: string; ass_event_ids?: Partial<Record<"ja" | "zh", string>> }>(segment: T): T =>
    segment.ass_event_ids?.ja && hiddenIDs.has(segment.ass_event_ids.ja)
      ? { ...segment, ja: "" }
      : segment;
  return {
    ...source,
    segs: source.segs.map(hideOriginal),
    trackMeta: source.trackMeta ? {
      ...source.trackMeta,
      ja: { ...source.trackMeta.ja, hidden: false },
      zh: { ...source.trackMeta.zh, hidden: false },
    } : null,
    tracks: source.tracks.map(track => ({
      ...track,
      ja: { ...track.ja, hidden: false },
      zh: { ...track.zh, hidden: false },
      segs: track.segs.map(hideOriginal),
    })),
  };
}

async function currentExportScope(): Promise<AegExportScope> {
  const media = editorSession.get().media;
  const mediaID = getVid();
  if (!media || !mediaID || !Number.isFinite(media.duration) || media.duration <= 0) {
    throw new Error("视频时长尚未就绪");
  }
  // NNK boot normalizes the saved video track. exportPieces then joins adjacent cuts.
  const pieces = joinPieces(normalizePieces(await mediaLibrary.getVideoEdit(mediaID)));
  const document = docStore.get().assDocument;
  const visibility = !document || aegOriginalsAreVisible(document) ? "原文显示" : "原文隐藏";
  return {
    pieces: pieces.length ? pieces : [{ t0: 0, t1: media.duration }],
    edited: pieces.length > 0,
    rangeLabel: pieces.length
      ? `剪辑成片　${pieces.length} 段　共 ${piecesDuration(pieces).toFixed(1)} 秒 · ${visibility}`
      : `完整片　共 ${media.duration.toFixed(1)} 秒 · ${visibility}`,
  };
}

function outputName(extension: ".ass" | ".srt" | ".mp4", lang?: SrtLang, edited = false): string {
  const mediaID = getVid();
  const title = docStore.get().title || mediaID;
  const base = title.replace(/\.[a-z0-9]{2,4}$/i, "") || mediaID;
  const range = edited ? EDIT_SUFFIX : "";
  const language = lang === "both" ? "" : lang === "zh" ? " - 译文" : lang === "ja" ? " - 原文" : "";
  return `${base}${range}${language}${extension}`;
}

function warnIfKaraokeTemplaterResultIsOutdated() {
  const document = docStore.get().assDocument;
  if (document && karaokeTemplaterResultState(document, videoSize()) === "outdated") {
    toast(OUTDATED_TEMPLATER_EXPORT_WARNING, true, null, 5000);
  }
}

async function exportAegAss(scope: AegExportScope) {
  const fullAss = buildAss();
  const content = scope.edited ? piecesAegAss(fullAss, scope.pieces) : fullAss;
  const name = outputName(".ass", undefined, scope.edited);
  const ref = editorSession.get().document?.ass_import;
  const saved = ref ? await mediaLibrary.saveSubtitleAs(name, content, ref.encoding, ref.bom) : null;
  const path = ref ? saved?.path : await mediaLibrary.saveSubtitle(name, content);
  const note = ref && saved && saved.encoding !== ref.encoding ? "（有 GBK 存不下的字，已改存为 UTF-8）" : "";
  if (path) toast(`已导出 ${path}${note} · 点此打开所在文件夹`, true,
    () => void mediaLibrary.revealInFolder(path), 5000, true);
}

async function exportAegSrt(lang: SrtLang, scope: AegExportScope, includeScreenText: boolean) {
  const content = buildAegSrt(lang, scope.edited ? scope.pieces : undefined, includeScreenText);
  if (!content.trim()) {
    toast("没有可导出的内容：当前可见字幕中该语言为空");
    return;
  }
  const path = await mediaLibrary.saveSubtitle(outputName(".srt", lang, scope.edited), content);
  if (path) toast(`已导出 ${path} · 点此打开所在文件夹`, true,
    () => void mediaLibrary.revealInFolder(path), 5000, true);
}

export function buildAegSrt(lang: SrtLang, pieces?: readonly Piece[], includeScreenText = true): string {
  return buildSrtFrom(sourceForSrt(), lang, pieces, { includeScreenText });
}

async function openAegVideoExport(scope: AegExportScope) {
  const mediaID = getVid();
  const ass = buildRenderAss();
  const outputAss = scope.edited ? piecesAegAss(ass, scope.pieces) : ass;
  try {
    await desktopWindows.openAegVideoExport(
      mediaID, outputName(".mp4", undefined, scope.edited), outputAss, scope.pieces, scope.rangeLabel, [],
    );
  } catch (error) {
    toast(`无法打开视频导出：${error instanceof Error ? error.message : String(error)}`, true);
  }
}

export function openAegExportMenu(
  event: React.MouseEvent<HTMLButtonElement>,
  runExport: (action: () => Promise<void>) => void,
  includeScreenText = false,
  toggleScreenText: () => void = () => {},
) {
  const identity = captureEditorSession();
  const { media, document } = editorSession.get();
  const names = document?.projection?.correct_only
    ? { both: "转写 + 润色", zh: "润色", ja: "转写" }
    : { both: "双语", zh: "译文", ja: "原文" };
  const item = (label: string, action: (scope: AegExportScope) => Promise<void>): CtxItem => ({
    label,
    onClick: () => runExport(async () => {
      try {
        const scope = await currentExportScope();
        if (isCurrentEditorSession(identity)) await action(scope);
      } catch (error) {
        toast(`导出失败：${error instanceof Error ? error.message : String(error)}`, true);
      }
    }),
  });
  const srt = (lang: SrtLang) => item(`导出 SRT（${lang === "both" ? "" : "仅"}${names[lang]}）`,
    scope => exportAegSrt(lang, scope, includeScreenText));
  const items: CtxItem[] = [
    item("导出 ASS 字幕", scope => {
      warnIfKaraokeTemplaterResultIsOutdated();
      return exportAegAss(scope);
    }),
    "-",
    srt("both"), srt("zh"), srt("ja"),
  ];
  if (docSource().tracks.some(track => track.source?.kind === "screen-text")) {
    items.push({ label: (includeScreenText ? "☑ " : "☐ ") + "SRT 包含文字识别", onClick: toggleScreenText });
  }
  if (media && !media.audioOnly) items.push("-", item("导出视频", scope => {
    warnIfKaraokeTemplaterResultIsOutdated();
    return openAegVideoExport(scope);
  }));
  showCtx(event, items, event.currentTarget);
}
