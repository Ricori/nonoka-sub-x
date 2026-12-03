// A plugin saves the whole document back. One written before lines carried ASS fields reads
// the document, changes words or times, and sends its own copy of each line: the `ass` field
// (the event a line came from, its tags) is then missing, and an opened file would get those
// lines written as new events, tags lost. The host puts `ass` back on the lines it can match.
//
// A line matches a stored one with the same start and end (to the centisecond, what ASS
// keeps), or failing that the one at the same place in its list with the same words in a
// language. Each stored line is used once. Where the words changed, the tags move with them
// (rebaseInline). A line that says `ass` itself, even null, is the plugin's to decide.

import { rebaseInline } from "../richText.ts";
import type { Lang, SegmentAss, SubtitleSegment } from "../types.ts";

type Seg = Record<string, unknown>;

const LANGS: readonly Lang[] = ["ja", "zh"];
const centis = (t: unknown) => Math.round(Number(t) * 100);
const keyOf = (seg: Seg) => `${centis(seg.t0)}|${centis(seg.t1)}`;
const textOf = (seg: Seg, lang: Lang) => (typeof seg[lang] === "string" ? seg[lang] as string : "");

function carried(stored: SubtitleSegment, next: Seg): SegmentAss {
  const ass: SegmentAss = {};
  for (const lang of LANGS) {
    const lane = stored.ass?.[lang];
    if (!lane) continue;
    const before = stored[lang] ?? "", after = textOf(next, lang);
    ass[lang] = lane.inline && before !== after ? { ...lane, inline: rebaseInline(before, after, lane.inline) } : lane;
  }
  return ass;
}

/** `incoming` with `ass` restored from `stored` where a line lost it; the same list when none did */
export function mergeSegsBack(stored: readonly SubtitleSegment[], incoming: unknown): unknown {
  if (!Array.isArray(incoming) || !stored.some(seg => seg.ass)) return incoming;
  const lost = incoming.map(item => !!item && typeof item === "object" && !("ass" in item));
  if (!lost.some(Boolean)) return incoming;
  const used = new Set<SubtitleSegment>();
  // Pre-mark stored segments whose ASS binding was already preserved on an incoming line
  const storedBySrc = new Map<string, SubtitleSegment>();
  for (const seg of stored) {
    for (const lang of LANGS) {
      const src = seg.ass?.[lang]?.src;
      if (src) storedBySrc.set(src, seg);
    }
  }
  const byTime = new Map<string, SubtitleSegment[]>();
  for (const seg of stored) {
    if (!seg.ass) continue;
    const list = byTime.get(keyOf(seg as unknown as Seg)) ?? [];
    list.push(seg);
    byTime.set(keyOf(seg as unknown as Seg), list);
  }
  incoming.forEach((item, index) => {
    if (lost[index] || !item || typeof item !== "object") return;
    const ass = (item as { ass?: SegmentAss | null }).ass;
    if (!ass || typeof ass !== "object") return;
    let matched = false;
    for (const lang of LANGS) {
      const src = ass[lang]?.src;
      const owner = src ? storedBySrc.get(src) : undefined;
      if (owner) { used.add(owner); matched = true; }
    }
    if (!matched) {
      const key = keyOf(item as Seg);
      const candidates = byTime.get(key);
      const hit = candidates?.find(seg => !used.has(seg)
        && LANGS.some(lang => textOf(item as Seg, lang).trim() && seg[lang] === textOf(item as Seg, lang)))
        ?? candidates?.find(seg => !used.has(seg));
      if (hit) used.add(hit);
    }
  });
  const sameWords = (a: SubtitleSegment, b: Seg) =>
    LANGS.some(lang => textOf(b, lang).trim() && a[lang] === textOf(b, lang));
  const match = (next: Seg, index: number): SubtitleSegment | undefined => {
    const candidates = byTime.get(keyOf(next));
    const timed = candidates?.find(seg => !used.has(seg) && sameWords(seg, next))
      ?? candidates?.find(seg => !used.has(seg));
    if (timed) return timed;
    const there = stored[index];
    return there?.ass && !used.has(there) && sameWords(there, next) ? there : undefined;
  };
  return incoming.map((item, index) => {
    if (!lost[index]) return item;
    const seg = match(item as Seg, index);
    if (!seg) return item;
    used.add(seg);
    return { ...(item as Seg), ass: carried(seg, item as Seg) };
  });
}

interface DocLike {
  subtitles?: SubtitleSegment[];
  tracks?: { id?: string; segs?: SubtitleSegment[] }[];
}

/** A plugin's document with `ass` restored from the stored document (default track and each track by id) */
export function mergeAssBack(stored: DocLike, incoming: unknown): unknown {
  if (!incoming || typeof incoming !== "object") return incoming;
  const doc = { ...(incoming as Record<string, unknown>) };
  doc.subtitles = mergeSegsBack(stored.subtitles ?? [], doc.subtitles);
  if (Array.isArray(doc.tracks)) {
    const storedTracks = stored.tracks ?? [];
    const tracks = new Map<string, SubtitleSegment[]>();
    storedTracks.forEach(track => {
      if (track.id) tracks.set(track.id, track.segs ?? []);
    });
    doc.tracks = doc.tracks.map((track, index) => {
      if (!track || typeof track !== "object") return track;
      const id = (track as { id?: string }).id;
      const segs = id ? tracks.get(id) : storedTracks[index]?.segs;
      return segs ? { ...track, segs: mergeSegsBack(segs, (track as { segs?: unknown }).segs) } : track;
    });
  }
  return doc;
}
