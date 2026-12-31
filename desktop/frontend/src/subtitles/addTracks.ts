// A subtitle file added to a document that already has subtitles: its lines become new tracks,
// and nothing the document has changes.
//
// The document keeps the ASS file it was opened from (if any), so the added lines are not bound
// to events of their own file: they are written as new lines on export. What only the file can
// hold (karaoke templates, dense typesetting) is not added.

import { ensureAegSegmentIDs } from '../aeg-editor/aegDocumentFormat.ts';
import { editableAegRows, packAegRows } from './aegNnk.ts';
import type { EditDocument, EditTrack } from '../documents/types.ts';
import type { ImportedAss } from './ass/import.ts';
import { rescaleLane, resampleOf } from './ass/rescale.ts';
import { tag } from './ass/tags.ts';
import { DEFAULT_CANVAS } from './canvas.ts';
import { BUILTIN_ASS_STYLES } from './constants.ts';
import { patchStyleText, resampleStyleText, safeStyleName, uniqueStyleName } from './styleEdit.ts';
import { lookOf } from './styleTemplates.ts';
import { CN_STYLE, ORIGIN_STYLE, parseSheet } from './styles.ts';
import type { Lang, LaneAss, LaneMeta, SubtitleSegment } from './types.ts';

const LANGS: readonly Lang[] = ["ja", "zh"];
/** Same as a track made in the editor */
const ROW_HEIGHT = 44;
/** What import.ts calls lines whose style names no speaker */
const UNNAMED = /^(对白|默认轨)(?= · \d+$|$)/;

export interface AddedTrack {
  name: string;
  ja: LaneMeta;
  zh: LaneMeta;
  segs: SubtitleSegment[];
}

export interface AddedSubtitles {
  tracks: AddedTrack[];
  /** The file's own style sheet; without one the lines use the built-in styles */
  styles?: string;
}

export const assTracks = (imported: ImportedAss): AddedSubtitles => ({
  tracks: [{ ...imported.trackMeta, segs: imported.segs }, ...imported.tracks]
    .map(({ name, ja, zh, segs }) => ({ name, ja, zh, segs })),
  styles: imported.styles,
});

/** Lines without styles of their own (SRT). Lines that overlap go to further tracks: a track shows one at a time. */
export function rowTracks(rows: readonly { t0: number; t1: number; ja: string; zh: string }[]): AddedSubtitles {
  const lanes: { end: number; segs: SubtitleSegment[] }[] = [];
  for (const { t0, t1, ja, zh } of [...rows].sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1)) {
    let lane = lanes.find(item => item.end <= t0 + 1e-6);
    if (!lane) lanes.push(lane = { end: 0, segs: [] });
    lane.segs.push({ t0, t1, ja, zh });
    lane.end = t1;
  }
  return {
    tracks: lanes.map(({ segs }, i) => ({
      name: i ? `对白 · ${i + 1}` : "对白",
      ja: { hidden: false, style: ORIGIN_STYLE },
      zh: { hidden: false, style: CN_STYLE },
      segs,
    })),
  };
}

const newTrackId = () => "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function uniqueName(name: string, taken: Set<string>): string {
  let out = name;
  for (let i = 2; taken.has(out); i++) out = `${name} (${i})`;
  taken.add(out);
  return out;
}

/** Every style name the added lines draw with, `\r<style>` tags included */
function usedStyles(tracks: readonly AddedTrack[]): Set<string> {
  const out = new Set<string>();
  for (const track of tracks) {
    for (const lang of LANGS) {
      if (track[lang].style) out.add(track[lang].style);
      for (const seg of track.segs) {
        if (seg.style?.[lang]) out.add(seg.style[lang]);
        for (const op of seg.ass?.[lang]?.inline ?? []) {
          for (const token of op.tags) if (token.k === "tag" && token.n === "r" && token.v) out.add(String(token.v));
        }
      }
    }
  }
  return out;
}

const renameInLane = (lane: LaneAss, names: ReadonlyMap<string, string>): LaneAss => lane.inline ? {
  ...lane,
  inline: lane.inline.map(op => ({
    ...op,
    tags: op.tags.map(token => {
      const to = token.k === "tag" && token.n === "r" && token.v ? names.get(String(token.v)) : undefined;
      return to ? tag("r", to) : token;
    }),
  })),
} : lane;

/**
 * `document` with the file's lines as new tracks after its own.
 * `sheet`: the document's style sheet, or the one it opens with when it has none yet.
 */
export function addSubtitles(document: EditDocument, sheet: string, added: AddedSubtitles, filename: string): EditDocument {
  const canvas = parseSheet(sheet).playRes ?? DEFAULT_CANVAS;
  const from = added.styles ? parseSheet(added.styles).playRes ?? DEFAULT_CANVAS : canvas;
  const moved = from.x !== canvas.x || from.y !== canvas.y;
  const scale = resampleOf(from, canvas);
  const incoming = added.styles && moved ? resampleStyleText(added.styles, from, canvas).text : added.styles ?? "";

  // Styles come along under their own name, or a new one where the document's differs
  const theirs = parseSheet(incoming).fields;
  const names = new Map<string, string>();
  const builtins = parseSheet(BUILTIN_ASS_STYLES).order;
  let styles = sheet;
  for (const name of usedStyles(added.tracks)) {
    if (!theirs[name]) continue;
    const look = lookOf(incoming, name);
    const mine = new Set([...parseSheet(styles).order, ...builtins]);
    const known = mine.has(name);
    if (known && JSON.stringify(lookOf(styles, name)) === JSON.stringify(look)) continue;
    const to = known ? uniqueStyleName(name, [...mine, ...Object.keys(theirs)]) : safeStyleName(name);
    if (to !== name) names.set(name, to);
    styles = patchStyleText(styles, to, look).text;
  }
  const styleOf = (name: string) => names.get(name) ?? name;

  const laneOf = (lane: LaneAss): LaneAss => {
    // Without a Name of its own a line is exported under its track's, which is unique here
    const { src: _src, after: _after, actor: _actor, ...own } = lane;
    return renameInLane(moved ? rescaleLane(own, scale) : own, names);
  };
  const segOf = (seg: SubtitleSegment): SubtitleSegment => {
    const out = { ...seg };
    if (seg.ass) {
      out.ass = {};
      for (const lang of LANGS) if (seg.ass[lang]) out.ass[lang] = laneOf(seg.ass[lang]);
    }
    if (seg.style) {
      out.style = {};
      for (const lang of LANGS) if (seg.style[lang]) out.style[lang] = styleOf(seg.style[lang]);
    }
    return out;
  };

  const stem = filename.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "").trim() || "导入的字幕";
  const taken = new Set([document.track_meta?.name ?? "", ...(document.tracks ?? []).map(track => track.name)]);
  const tracks = added.tracks.filter(track => track.segs.length).map(track => ({
    id: newTrackId(),
    name: uniqueName(track.name.replace(UNNAMED, () => stem), taken),
    // A lane with nothing in it starts folded, like the original lane of a new track
    ja: { hidden: track.ja.hidden || !track.segs.some(seg => seg.ja.trim()), style: styleOf(track.ja.style ?? ORIGIN_STYLE) },
    zh: { hidden: track.zh.hidden, style: styleOf(track.zh.style ?? CN_STYLE) },
    hja: ROW_HEIGHT,
    hzh: ROW_HEIGHT,
    segs: track.segs.map(segOf),
  } as EditTrack));
  const current = editableAegRows(document);
  const combined = { ...current, styles, tracks: [...(current.tracks ?? []), ...tracks] };
  if (!document.aeg_document) return combined;
  // Bind the new lanes immediately so Aeg sees them before the next NNK save.
  ensureAegSegmentIDs(combined);
  return packAegRows(document, combined);
}
