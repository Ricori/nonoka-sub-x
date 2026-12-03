import { cueStyleIn, type OutputLine } from '../../subtitles/build';
import {
  cleanLane, lineOverrides, setLineFields, withLineTag, type FieldPatch, type LineField,
} from '../../subtitles/ass/lineEdit';
import type { LineSlot } from '../../subtitles/ass/eventText';
import type { KnownTag } from '../../subtitles/ass/tags';
import { getStyleSheet } from '../ass';
import { bumpDoc, docStore, locateSeg } from '../store/docStore';
import { markDirty } from '../store/saveStore';
import { selStore } from '../store/selectionStore';
import type { LaneAss } from '../../subtitles/types';
import type { Lang, Seg } from '../types';
import { outputLines } from './assBuild';
import { historyGeneration, pushHistory } from './history';
import { styleFields } from './styleEdit';
import { syncSubs } from './subtitles';

/**
 * Writes to one line's own ASS binding (`seg.ass[lang]`): style fields as head tags
 * ("this line only"), line tags (`\pos` `\move` `\org` `\clip` `\fad`), event fields.
 *
 * `seg.ass` is immutable (history snapshots share it), so every write puts a new object in.
 * Edits that arrive in a burst (a slider, a drag) are one undo step, as for styles.
 */

const COALESCE_MS = 800;
let lastEdit = { key: "", at: 0, gen: -1 };
const segIds = new WeakMap<Seg, number>();
let nextSegId = 1;
const segTag = (segs: readonly Seg[]) => segs.map(s => {
  let id = segIds.get(s);
  if (!id) { id = nextSegId++; segIds.set(s, id); }
  return id;
}).join(",");

/** One undo step per burst of edits with the same key */
export function rememberLine(key: string) {
  const now = Date.now();
  const gen = historyGeneration();
  if (lastEdit.key !== key || lastEdit.gen !== gen || now - lastEdit.at > COALESCE_MS) pushHistory();
  lastEdit = { key, at: now, gen };
}

/** The next edit starts a new undo step (a drag pushes its own) */
export const forgetLine = () => { lastEdit = { key: "", at: 0, gen: -1 }; };

export const laneAssOf = (seg: Seg, lang: Lang): LaneAss | undefined => seg.ass?.[lang];

/** Puts a lane in place (no history); an empty lane is dropped */
export function writeLaneAss(seg: Seg, lang: Lang, lane: LaneAss | null) {
  const kept = lane ? cleanLane(lane) : null;
  const ass = { ...seg.ass };
  if (kept) ass[lang] = kept;
  else delete ass[lang];
  if (Object.keys(ass).length) seg.ass = ass;
  else delete seg.ass;
}

export function refreshLines() {
  bumpDoc();
  syncSubs();
  markDirty();
}

export const trackIdOf = (ti: number) => {
  if (ti < 0) return "default";
  const track = docStore.get().tracks[ti];
  return track?.id || `track-${ti + 1}`;
};

/** The output line a lane is drawn on */
export const outputLineOf = (trackId: string, lang: Lang): OutputLine | undefined =>
  outputLines().find(line => line.trackId === trackId && line.lang === lang);

/** The style a seg is drawn in on that line, and its fields */
export function baseFieldsOf(seg: Seg, line: OutputLine): Record<string, string> {
  return styleFields(cueStyleIn(getStyleSheet(), seg, line));
}

/** The selected segs that sit on this lane's track (the panel's "selected lines" scope) */
export function selectedOnTrack(trackId: string): Seg[] {
  return [...selStore.get().selSet].filter(seg => {
    const at = locateSeg(seg);
    return !!at && trackIdOf(at.ti) === trackId;
  });
}

/** What a line sets for itself, in the style's vocabulary */
export function lineFieldsOf(seg: Seg, lang: Lang, line: OutputLine): Partial<Record<LineField, string>> {
  return lineOverrides(laneAssOf(seg, lang), baseFieldsOf(seg, line));
}

/** Panel entry: style fields onto these lines (null = back to the style's value) */
export function patchLines(segs: readonly Seg[], lang: Lang, line: OutputLine, patch: FieldPatch) {
  if (!segs.length) return;
  rememberLine("fields:" + segTag(segs) + ":" + lang + ":" + Object.keys(patch).sort().join(","));
  for (const seg of segs) {
    writeLaneAss(seg, lang, setLineFields(laneAssOf(seg, lang), patch, baseFieldsOf(seg, line)));
  }
  refreshLines();
}

/** A line tag on one line; the caller has pushed history (drags) or passes a key to coalesce */
export function setLineTag(seg: Seg, lang: Lang, slot: LineSlot, token: KnownTag | null, key?: string) {
  if (key) rememberLine(key + ":" + segTag([seg]));
  writeLaneAss(seg, lang, withLineTag(laneAssOf(seg, lang), slot, token));
  refreshLines();
}

/** Lines made notes (ASS Comment: not drawn) or back into dialogue; one undo step */
export function setComment(segs: readonly Seg[], lang: Lang, on: boolean) {
  if (!segs.length) return;
  pushHistory();
  for (const seg of segs) writeLaneAss(seg, lang, { ...laneAssOf(seg, lang), comment: on });
  refreshLines();
}

/** Event fields of one line (Layer, margins, Effect, Name, no per-glyph effects) */
export function setLaneFields(seg: Seg, lang: Lang,
  patch: Partial<Pick<LaneAss, "layer" | "margin" | "effect" | "actor" | "noFx">>) {
  rememberLine("event:" + segTag([seg]) + ":" + lang + ":" + Object.keys(patch).sort().join(","));
  writeLaneAss(seg, lang, { ...laneAssOf(seg, lang), ...patch });
  refreshLines();
}
