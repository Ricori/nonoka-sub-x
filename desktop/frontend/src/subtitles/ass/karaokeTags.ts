// The K axis ⇄ a line's `\k` tags.
//
// A line read from an ASS file keeps its `\k` tags where they were written; its K axis is
// read from them (`kFromOps`), so the file goes back out as it came in and editing the words
// moves the tags with them (richText.ts). Changing the K axis rewrites the tags (`withKOps`).
// A source line without `\k` tags keeps its K axis beside the words instead
// (SubtitleSegment.k); a translation line is timed by its tags or not at all.
//
// Semantics follow libass: each karaoke tag starts a syllable that runs to the next one;
// several in one block make empty syllables (gaps) before the last; `\kt` sets the running
// time; durations are centiseconds from the event's start.

import { karaokeFromDuration, karaokeGlyphs, karaokeMatches, unitGlyphs } from '../karaoke.ts';
import type { KaraokeUnit, Lang, SubtitleSegment } from '../types.ts';
import type { InlineOp } from './eventText.ts';
import { normalizeOps } from './inlineEdit.ts';
import { tag, type TagToken } from './tags.ts';

export type KTag = "k" | "K" | "kf" | "ko";

const K_NAMES = new Set(["k", "K", "kf", "ko"]);
const isKaraoke = (token: TagToken): boolean => token.k === "tag" && (K_NAMES.has(token.n) || token.n === "kt");

/** Whether the line times its syllables with `\k` tags */
export const hasKTags = (ops: readonly InlineOp[] | undefined): boolean =>
  !!ops?.some(op => op.tags.some(isKaraoke));

/** The kind of `\k` the line uses (its first one), or null */
export function kTagOf(ops: readonly InlineOp[] | undefined): KTag | null {
  for (const op of ops ?? []) {
    for (const token of op.tags) if (token.k === "tag" && K_NAMES.has(token.n)) return token.n as KTag;
  }
  return null;
}

/**
 * The K axis the `\k` tags describe, in absolute seconds (the event starts at `t0`), or null
 * when the line has none. Words before the first tag are a syllable of no length.
 */
export function kFromOps(plain: string, ops: readonly InlineOp[] | undefined, t0: number): KaraokeUnit[] | null {
  if (!hasKTags(ops)) return null;
  const syllables: { at: number; start: number; dur: number }[] = [];
  let cs = 0;
  for (const op of normalizeOps(ops!)) {
    for (const token of op.tags) {
      if (token.k !== "tag") continue;
      if (token.n === "kt") cs = Number(token.v) || 0;
      else if (K_NAMES.has(token.n)) {
        const dur = Math.max(0, Number(token.v) || 0);
        syllables.push({ at: Math.min(op.at, plain.length), start: cs, dur });
        cs += dur;
      }
    }
  }
  if (!syllables.length) return null;
  const units: KaraokeUnit[] = [];
  const lead = plain.slice(0, syllables[0].at);
  if (karaokeGlyphs(lead).length) units.push({ t0, t1: t0, text: lead });
  syllables.forEach((s, i) => {
    const end = i + 1 < syllables.length ? syllables[i + 1].at : plain.length;
    units.push({ t0: t0 + s.start / 100, t1: t0 + (s.start + s.dur) / 100, text: plain.slice(s.at, end) });
  });
  return units;
}

/** Plain-text offset of each visible glyph (the glyphs karaokeGlyphs counts), and the end */
function glyphOffsets(plain: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < plain.length;) {
    const g = String.fromCodePoint(plain.codePointAt(i)!);
    if (!/^\s$/u.test(g) && g !== "\n") out.push(i);
    i += g.length;
  }
  return out;
}

/**
 * The ops with their `\k` tags rewritten from `units` (absolute seconds; the event starts at
 * `t0`). A gap before a unit becomes an empty syllable. Units that no longer cover the words
 * (the text changed since) are spread evenly instead. Other tags stay where they are.
 */
export function withKOps(plain: string, ops: readonly InlineOp[] | undefined, units: readonly KaraokeUnit[],
  t0: number, t1: number, kind: KTag): InlineOp[] {
  const kept = (ops ?? []).map(op => ({ ...op, tags: op.tags.filter(t => !isKaraoke(t)) }));
  const fit = karaokeMatches([...units], plain) ? units : karaokeFromDuration(plain, t0, t1);
  if (!fit.length) return normalizeOps(kept);
  const offsets = glyphOffsets(plain);
  const added: InlineOp[] = [];
  let glyph = 0;
  let cursor = 0;
  const csOf = (t: number) => Math.max(0, Math.round((t - t0) * 100));
  fit.forEach((unit, i) => {
    const at = i === 0 ? 0 : (offsets[glyph] ?? plain.length);
    glyph += unitGlyphs(unit);
    const start = Math.max(cursor, csOf(unit.t0));
    const end = Math.max(start, csOf(unit.t1));
    const tags: TagToken[] = [];
    if (start > cursor) tags.push(tag(kind, start - cursor));
    tags.push(tag(kind, end - start));
    added.push({ at, tags });
    cursor = end;
  });
  // The karaoke tags lead their block, as Aegisub writes them
  return normalizeOps([...added, ...kept].sort((a, b) => a.at - b.at));
}

/**
 * The K axis of a lane: from its `\k` tags when it has them, otherwise (source lane only) the
 * one stored beside the words. A translation lane is timed by `\k` tags or not at all.
 */
export function laneK(segment: SubtitleSegment, lang: Lang): KaraokeUnit[] | undefined {
  const lane = segment.ass?.[lang];
  return kFromOps(segment[lang] || "", lane?.inline, segment.t0) ?? (lang === "ja" ? segment.k : undefined);
}
