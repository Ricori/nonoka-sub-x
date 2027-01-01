const KNOWN_EXT = /\.(mp4|mkv)$/i;

export function stripVideoExt(name: string): string {
  return name.trim().replace(KNOWN_EXT, '');
}

export function defaultExportStem(defaultName: string, burn: boolean): string {
  const stem = stripVideoExt(defaultName) || 'export';
  return burn ? stem : `${stem} - 无字幕`;
}

export function effectiveExportFileName(
  fileName: string,
  defaultName: string,
  burn: boolean,
  container: 'mp4' | 'mkv',
): string {
  const raw = fileName.trim() || defaultExportStem(defaultName, burn);
  const stem = stripVideoExt(raw) || 'export';
  return `${stem}.${container}`;
}

export function formatExportPreviewPath(
  dir: string,
  fileName: string,
  defaultName: string,
  burn: boolean,
  container: 'mp4' | 'mkv',
): string {
  const trimmedDir = dir.trim();
  if (!trimmedDir) return '';
  const sep = trimmedDir.includes('\\') && !trimmedDir.includes('/') ? '\\' : '/';
  const cleanedDir = trimmedDir.length > 1
    ? trimmedDir.replace(/[\\/]+$/, (match) => (/^[a-zA-Z]:[\\/]+$/.test(trimmedDir) ? sep : match.length === trimmedDir.length ? sep : ''))
    : trimmedDir;
  const fullName = effectiveExportFileName(fileName, defaultName, burn, container);
  return cleanedDir.endsWith('\\') || cleanedDir.endsWith('/')
    ? `${cleanedDir}${fullName}`
    : `${cleanedDir}${sep}${fullName}`;
}
