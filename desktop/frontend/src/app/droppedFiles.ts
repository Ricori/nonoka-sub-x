// Mirrors supportedExtensions in desktop/internal/library/service.go.
const mediaExtensions = new Set([
  "mp4", "m4v", "mov", "mkv", "webm",
  "mp3", "m4a", "aac", "flac", "wav", "ogg", "oga", "opus",
]);

// Mirrors ReadSubtitle in desktop/internal/library/subtitle_read.go.
const subtitleExtensions = new Set(["ass", "ssa", "srt"]);

export interface DroppedFiles {
  media: string[];
  subtitles: string[];
  /** How many files were neither */
  ignored: number;
}

export function sortDroppedFiles(paths: readonly string[]): DroppedFiles {
  const files: DroppedFiles = { media: [], subtitles: [], ignored: 0 };
  for (const path of paths) {
    const extension = path.split(".").pop()?.toLowerCase() ?? "";
    if (mediaExtensions.has(extension)) files.media.push(path);
    else if (subtitleExtensions.has(extension)) files.subtitles.push(path);
    else files.ignored += 1;
  }
  return files;
}
