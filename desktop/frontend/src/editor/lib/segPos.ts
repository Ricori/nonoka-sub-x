import { bumpDoc, segsOf } from '../store/docStore';
import { markDirty } from '../store/saveStore';
import { historyGeneration, pushHistory } from './history';
import { laneMetaOf, trackIndexOf } from './styleEdit';
import { syncSubs } from './subtitles';
import { DEFAULT_PLATE_FILL, posFromCover } from '../../subtitles/position';
import type { Lang, Seg, SegmentPos } from '../types';

/**
 * Writes to a segment's own placement (`pos`) and plate (`cover.fill`). These fields live on
 * the seg, not in the style sheet, so dragging one piece of on-screen text never moves another.
 *
 * Panel edits that arrive in a burst (scrubbing a number, dragging a colour) count as one undo
 * step, the same way patchLaneStyle coalesces style edits.
 */

const COALESCE_MS = 800;
let lastEdit: { seg: Seg | null; at: number; gen: number } = { seg: null, at: 0, gen: -1 };

function remember(seg: Seg) {
  const now = Date.now();
  const gen = historyGeneration();
  if (lastEdit.seg !== seg || lastEdit.gen !== gen || now - lastEdit.at > COALESCE_MS) pushHistory();
  lastEdit = { seg, at: now, gen };
}

/** Repaint after an in-place seg change (no history, no coalescing) */
export function refreshSegPos() {
  bumpDoc();
  syncSubs();
  markDirty();
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** Patch `pos` in place; the caller has already pushed history (drag, nudge) */
export function writeSegPos(seg: Seg, patch: Partial<SegmentPos>) {
  if (!seg.pos) return;
  const next = { ...seg.pos, ...patch };
  next.x = clamp01(next.x);
  next.y = clamp01(next.y);
  Object.assign(seg.pos, next);
  if (patch.fs === undefined && "fs" in patch) delete seg.pos.fs;
  refreshSegPos();
}

/** Inspector entry: patch `pos` with a coalesced undo step */
export function setSegPos(seg: Seg, patch: Partial<SegmentPos>) {
  if (!seg.pos) return;
  remember(seg);
  writeSegPos(seg, patch);
}

/** Plate colour `#rrggbb`, or null for "no plate" (the box is still erased at burn time) */
export function setSegFill(seg: Seg, fill: string | null) {
  if (!seg.cover) return;
  remember(seg);
  writeFill(seg, fill);
  refreshSegPos();
}

/** Set the plate colour; switching one off keeps its colour as `bg` so switching it back on restores it */
function writeFill(seg: Seg, fill: string | null) {
  const cover = seg.cover!;
  if (fill === null && typeof cover.fill === "string" && !cover.bg) cover.bg = cover.fill;
  cover.fill = fill;
}

export const plateOn = (seg: Seg) => typeof seg.cover?.fill === "string";

/** The colour a plate gets when switched on: the sampled background, else whatever it had, else black */
const plateColourOf = (seg: Seg) =>
  seg.cover?.bg ?? (typeof seg.cover?.fill === "string" ? seg.cover.fill : DEFAULT_PLATE_FILL);

export function togglePlate(seg: Seg, on: boolean) {
  setSegFill(seg, on ? plateColourOf(seg) : null);
}

/** What the 底板 switch acts on: the lane's segments with a cover box, minus those on a style of their own */
export function plateSegsOfLane(trackId: string, lang: Lang): Seg[] {
  if (!laneMetaOf(trackId, lang)) return [];
  return segsOf(trackIndexOf(trackId)).filter(seg => seg.cover && !seg.style?.[lang]);
}

/** Switch the plates of these segments on or off together, one undo step */
export function setPlates(segs: readonly Seg[], on: boolean) {
  const changing = segs.filter(seg => seg.cover && plateOn(seg) !== on);
  if (!changing.length) return;
  pushHistory();
  lastEdit = { seg: null, at: 0, gen: -1 };
  for (const seg of changing) writeFill(seg, on ? plateColourOf(seg) : null);
  refreshSegPos();
}

/** "Back to the original spot": anchor on the cover box again, at its width */
export function resetSegPos(seg: Seg) {
  if (!seg.pos || !seg.cover) return;
  pushHistory();
  lastEdit = { seg: null, at: 0, gen: -1 };
  Object.assign(seg.pos, posFromCover(seg.cover, seg.pos));
  refreshSegPos();
}
