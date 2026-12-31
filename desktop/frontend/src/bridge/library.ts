import { Service as LibraryService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/library/index.js";
import type {
  CacheStatus,
  Entry as MediaEntry,
  ImportResult,
} from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/library/models.js";

export type { CacheStatus, MediaEntry, ImportResult };

export interface AudioWaveformColumn {
  peakMin: number;
  peakMax: number;
  averageMin: number;
  averageMax: number;
}

export interface AudioWaveformResult {
  start: number;
  duration: number;
  sampleRate: number;
  columns: AudioWaveformColumn[] | null;
}

export interface AudioSpectrumResult {
  start: number;
  duration: number;
  sampleRate: number;
  columns: number;
  bins: number;
  /** 未着色的小端 Float32 对数幅值。 */
  magnitudes: string;
}

export const mediaLibrary = {
  async list(): Promise<MediaEntry[]> {
    return (await LibraryService.List()) ?? [];
  },
  get: LibraryService.Get,
  pickAndImport: LibraryService.PickAndImport,
  importPaths: LibraryService.Import,
  thumbnail: LibraryService.ThumbnailDataURL,
  rename: LibraryService.Rename,
  deleteDocument: LibraryService.DeleteDocument,
  remove: LibraryService.Remove,
  relink: LibraryService.PickRelink,
  mediaURL: LibraryService.MediaURL,
  previewURL: LibraryService.PreviewURL,
  buildProxy: LibraryService.BuildProxy,
  /** 读拖进窗口的字幕文件：拖放只给路径，这里换成和文件选择框一样的 File */
  async readSubtitle(path: string): Promise<File> {
    const bytes = Uint8Array.from(atob((await LibraryService.ReadSubtitle(path)) ?? ""), (char) => char.charCodeAt(0));
    return new File([bytes], path.split(/[\\/]/).pop() ?? path);
  },
  saveSubtitle: LibraryService.SaveSubtitle,
  /** 按打开时的编码另存（GBK / UTF-16 / UTF-8 与 BOM）；GBK 装不下的字退回 UTF-8 BOM，结果里说明 */
  async saveSubtitleAs(name: string, content: string, encoding: string, bom: boolean): Promise<{ path: string; encoding: string } | null> {
    const result = await LibraryService.SaveSubtitleAs(name, content, encoding, bom) as { path?: string; encoding?: string } | null;
    return result?.path ? { path: result.path, encoding: result.encoding ?? encoding } : null;
  },
  /** 批量导出：选一次文件夹，逐个写进去；重名自动加序号，不覆盖 */
  pickSubtitleFolder: LibraryService.PickSubtitleFolder,
  saveSubtitleToFolder: LibraryService.SaveSubtitleToFolder,
  /** 存到视频自己所在的文件夹，同样不覆盖 */
  saveSubtitleBesideMedia: LibraryService.SaveSubtitleBesideMedia,
  exportVideo: LibraryService.ExportVideo,
  exportVideoRange: LibraryService.ExportVideoRange,
  cancelExport: LibraryService.CancelExport,
  transcodeToH264: LibraryService.TranscodeToH264,
  cancelTranscode: LibraryService.CancelTranscode,
  /** LaMa 抹掉画面原字，整片另存到原视频旁边（原视频不动） */
  eraseScreenText: LibraryService.EraseScreenText,
  cancelEraseScreenText: LibraryService.CancelEraseScreenText,
  /** 播放器松开旧文件后，把媒体换成抹字后的视频 */
  useErasedVideo: LibraryService.UseErasedVideo,
  restoreOriginalVideo: LibraryService.RestoreOriginalVideo,
  spectrogramTile: LibraryService.SpectrogramTile,
  filmstripTile: LibraryService.FilmstripTile,
  audioSpectrum: LibraryService.AudioSpectrum,
  audioWaveform: LibraryService.AudioWaveform,
  videoFrameIndex: LibraryService.VideoFrameIndex,
  cancelVideoFrameIndex: LibraryService.CancelVideoFrameIndex,
  async getVideoEdit(id: string): Promise<{ t0: number; t1: number }[]> {
    return (await LibraryService.GetVideoEdit(id))?.pieces ?? [];
  },
  setVideoEdit: LibraryService.SetVideoEdit,
  revealInFolder: LibraryService.RevealInFolder,
  cacheStatus: LibraryService.CacheStatus,
  cacheMedia: LibraryService.CacheMedia,
  setCacheLimitGB: LibraryService.SetCacheLimitGB,
  clearVideoCache: LibraryService.ClearVideoCache,
  setActiveMedia: LibraryService.SetActiveMedia,
};
