// Built event lines, kept so a rebuild only lays out the lines that changed.
//
// Building the ASS for the preview runs after every edit. Most lines did not change, and
// laying them out again (per-glyph effects make hundreds of events per line) is what makes a
// rebuild slow. A line's events depend on its words, times, tags, style and track settings,
// on the style sheet and on the font measurements: the key holds the first ones, and the
// whole cache is dropped when the sheet or the measurements change.
//
// Objects that are replaced rather than changed (a lane's `ass`, a K axis) are keyed by
// identity. The cache is bounded by the total length of what it holds.

import { metricsGeneration } from './metrics.ts';

const ids = new WeakMap<object, number>();
let nextId = 1;

/** A number for an object that stays the same while the object does (0 for none) */
export function idOf(value: object | null | undefined): number {
  if (!value) return 0;
  let id = ids.get(value);
  if (id === undefined) {
    id = nextId++;
    ids.set(value, id);
  }
  return id;
}

/** Most characters held at once (about 2 bytes each) */
const MAX_CHARS = 48_000_000;

interface Entry { lines: string[]; size: number; pass: number }

/** Least recently used first */
const entries = new Map<string, Entry>();
let chars = 0;
let scopeSheet: object | null = null;
let scopeMetrics = -1;
let pass = 0;
let depth = 0;

/**
 * Runs one build. Entries the running build has used are not evicted for it: a document whose
 * lines do not all fit would otherwise push out each line just before the next build wants it
 * (a scan in order is LRU's worst case) and never hit at all. Now the lines that fit stay.
 */
export function inBuild<T>(build: () => T): T {
  if (depth++ === 0) pass++;
  try {
    return build();
  } finally {
    depth--;
  }
}

const sizeOf = (lines: readonly string[]) => lines.reduce((n, line) => n + line.length, 0);

/** Drops everything if the sheet or the measurements are not the ones the cache was built with */
function enter(sheet: object) {
  const generation = metricsGeneration();
  if (sheet === scopeSheet && generation === scopeMetrics) return;
  entries.clear();
  chars = 0;
  scopeSheet = sheet;
  scopeMetrics = generation;
}

/** The lines cached under `key` for this sheet, or `make()`'s, kept for next time */
export function cachedLines(sheet: object, key: string, make: () => string[]): string[] {
  enter(sheet);
  const hit = entries.get(key);
  if (hit) {
    entries.delete(key);
    hit.pass = pass;
    entries.set(key, hit);
    return hit.lines;
  }
  const lines = make();
  const size = sizeOf(lines);
  if (size > MAX_CHARS / 4) return lines;
  for (const [oldKey, old] of entries) {
    if (chars + size <= MAX_CHARS || (depth > 0 && old.pass === pass)) break;
    entries.delete(oldKey);
    chars -= old.size;
  }
  if (chars + size > MAX_CHARS) return lines;
  entries.set(key, { lines, size, pass });
  chars += size;
  return lines;
}

/** For tests: forget everything */
export function clearEventCache() {
  entries.clear();
  chars = 0;
  scopeSheet = null;
}
