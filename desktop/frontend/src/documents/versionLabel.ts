import type { SubtitleVersionSource } from "./types.ts";

export function subtitleSourceFilename(source: SubtitleVersionSource | undefined): string | undefined {
  if (source?.kind !== "subtitle-file") return undefined;
  const filename = String(source.filename || "").replace(/\\/g, "/").split("/").at(-1)?.trim();
  return filename || undefined;
}

export function subtitleSourceLabel(source: SubtitleVersionSource | undefined): string | undefined {
  if (source?.kind === "ai-generated") return "AI生成结果";
  return subtitleSourceFilename(source);
}
