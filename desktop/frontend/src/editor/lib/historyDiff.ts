import type { EditDocument, EditSegment, EditTrack } from '../../documents/types.ts';

// An earlier version of the subtitles against the current one, line by line.

/** One line of the comparison; `then` is null when the line is new since, `now` when it is gone */
export interface HistoryRow {
  t0: number;
  track?: string;
  then: string | null;
  now: string | null;
  /** The line's times now, when they moved */
  retimed?: [number, number];
}

export interface HistoryDiff {
  rows: HistoryRow[];
  /** Something the rows cannot show differs: styles, positions, tracks, effects */
  look: boolean;
}

type Doc = Pick<EditDocument, "subtitles" | "tracks" | "track_meta" | "effects" | "styles">;

const MAIN = "default";
/** Times are saved to the millisecond */
const SAME_TIME = 0.002;

export const isRowChanged = (row: HistoryRow) => row.then !== row.now || !!row.retimed;

export const lineCount = (doc: Pick<Doc, "subtitles" | "tracks">) =>
  (doc.subtitles?.length ?? 0) + (doc.tracks ?? []).reduce((sum, track) => sum + (track.segs?.length ?? 0), 0);

const textOf = (seg: EditSegment) => [seg.zh, seg.ja].map(text => (text ?? "").trim()).filter(Boolean).join("\n");
const near = (a: number, b: number) => Math.abs(a - b) <= SAME_TIME;
const byTime = (a: EditSegment, b: EditSegment) => a.t0 - b.t0 || a.t1 - b.t1;

/**
 * Which current line each earlier line became: the same words at the same time first, then the
 * line it shares most of its time with. Every line is used once.
 */
function matchLines(then: readonly EditSegment[], now: readonly EditSegment[]): Map<EditSegment, EditSegment> {
  const pairs = new Map<EditSegment, EditSegment>();
  const taken = new Set<EditSegment>();
  const pass = (score: (a: EditSegment, b: EditSegment) => number) => {
    let from = 0;
    for (const a of then) {
      if (pairs.has(a)) continue;
      while (from < now.length && now[from].t1 <= a.t0 - SAME_TIME && now[from].t0 < a.t0 - SAME_TIME) from++;
      let best: EditSegment | null = null, most = 0;
      for (let i = from; i < now.length && now[i].t0 < a.t1 + SAME_TIME; i++) {
        if (taken.has(now[i])) continue;
        const value = score(a, now[i]);
        if (value > most) { best = now[i]; most = value; }
      }
      if (best) { pairs.set(a, best); taken.add(best); }
    }
  };
  pass((a, b) => near(a.t0, b.t0) && near(a.t1, b.t1) && textOf(a) === textOf(b) ? 1 : 0);
  pass((a, b) => {
    const shared = (Math.min(a.t1, b.t1) - Math.max(a.t0, b.t0)) / Math.max(1e-3, Math.min(a.t1 - a.t0, b.t1 - b.t0));
    return shared >= 0.5 ? shared + (textOf(a) === textOf(b) ? 1 : 0) : 0;
  });
  return pairs;
}

const lanesOf = (doc: Doc) => [
  { id: MAIN, name: "", segs: doc.subtitles ?? [] },
  ...(doc.tracks ?? []).map((track, i) => ({ id: track.id || `track-${i + 1}`, name: track.name, segs: track.segs ?? [] })),
].map(lane => ({ ...lane, segs: [...lane.segs].sort(byTime) }));

/** JSON with sorted keys and nothing for undefined, null or empty values */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, item]) => [key, canonical(item)] as const)
    .filter(([, item]) => item !== null && item !== undefined));
}
const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

const metaOf = (track: Pick<EditTrack, "name" | "ja" | "zh"> | undefined) => track && {
  name: track.name,
  ja: { hidden: !!track.ja?.hidden, style: track.ja?.style },
  zh: { hidden: !!track.zh?.hidden, style: track.zh?.style },
};
const lookOf = ({ style, pos, cover, ass, k }: EditSegment) => ({ style, pos, cover, ass, k });

export function diffVersions(then: Doc, now: Doc): HistoryDiff {
  const rows: HistoryRow[] = [];
  const nowLanes = new Map(lanesOf(now).map(lane => [lane.id, lane]));
  let look = !same(then.effects ?? [], now.effects ?? [])
    || !same(metaOf(then.track_meta), metaOf(now.track_meta))
    || !same((then.tracks ?? []).map(metaOf), (now.tracks ?? []).map(metaOf))
    // A document from before it had its own sheet draws with the default one
    || !!(then.styles?.trim() && now.styles?.trim() && then.styles.trim() !== now.styles.trim());

  const compare = (name: string, before: readonly EditSegment[], after: readonly EditSegment[]) => {
    const track = name ? { track: name } : {};
    const pairs = matchLines(before, after);
    const used = new Set(pairs.values());
    for (const seg of before) {
      const other = pairs.get(seg);
      if (!other) { rows.push({ t0: seg.t0, ...track, then: textOf(seg), now: null }); continue; }
      const moved = !near(seg.t0, other.t0) || !near(seg.t1, other.t1);
      rows.push({
        t0: seg.t0, ...track, then: textOf(seg), now: textOf(other),
        ...(moved ? { retimed: [other.t0, other.t1] as [number, number] } : {}),
      });
      look ||= !same(lookOf(seg), lookOf(other));
    }
    for (const seg of after) if (!used.has(seg)) rows.push({ t0: seg.t0, ...track, then: null, now: textOf(seg) });
  };

  for (const lane of lanesOf(then)) {
    compare(lane.name, lane.segs, nowLanes.get(lane.id)?.segs ?? []);
    nowLanes.delete(lane.id);
  }
  for (const lane of nowLanes.values()) compare(lane.name, [], lane.segs);
  rows.sort((a, b) => a.t0 - b.t0);
  return { rows, look };
}
