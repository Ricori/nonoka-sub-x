// A document opened from an ASS file: what the editor sends when opening it, and how its
// subtitles are written back over the file for preview, export and cut export.

import type { AssImportRef, EditDocument, EditTrack } from '../../documents/types.ts';
import type { BuildAssOptions } from '../build.ts';
import { assTs } from '../format.ts';
import { srcToOut, type Piece } from '../pieces.ts';
import type { StyleSheet } from '../styles.ts';
import type { AxisRow } from '../assAxis.ts';
import type { Lang, LaneAss, SubtitleSource } from '../types.ts';
import {
  DEFAULT_EVENT_FORMAT, eventLine, parseAssFile, serializeAssFile, type AssFile, type DecodedText,
} from './file.ts';
import {
  eventLaneAss, importAss, importedStyles, parseAssTime, ranges, type ImportedAss, type ImportOptions,
} from './import.ts';
import { parseEventText } from './eventText.ts';
import { retimeEventText } from './retime.ts';
import { writeImportedAss } from './write.ts';

/** The file a document patches, parsed, and what the document recorded about it */
export interface OpenedAss {
  file: AssFile;
  ref: AssImportRef;
}

export interface AssOpenPlan {
  imported: ImportedAss;
  /** What documents.importAss sends */
  ass: Omit<AssImportRef, "sha"> & { text: string };
  document: Pick<EditDocument, "subtitles" | "tracks" | "track_meta" | "styles">;
}

/** Parses a decoded file into the document it opens as */
export function planAssOpen(name: string, decoded: DecodedText, options: ImportOptions = {}): AssOpenPlan {
  const file = parseAssFile(decoded.text);
  const imported = importAss(file, options);
  // Row heights are left out: the editor gives a track without them the default
  const tracks = imported.tracks.map(track => ({ ...track, id: track.id ?? "" }) as unknown as EditTrack);
  return {
    imported,
    ass: {
      text: decoded.text, file: name, encoding: decoded.encoding, bom: decoded.bom,
      passthrough: imported.passthrough,
    },
    document: {
      subtitles: imported.segs,
      tracks,
      track_meta: { ...imported.trackMeta, ja: { ...imported.trackMeta.ja }, zh: { ...imported.trackMeta.zh } },
      styles: imported.styles,
    },
  };
}

export function openedAss(text: string, ref: AssImportRef): OpenedAss {
  return { file: parseAssFile(text), ref };
}

/** The document's subtitles written over its file */
export function writeOpenedAss(opened: OpenedAss, source: SubtitleSource, docStyles: string, sheet: StyleSheet,
  options: BuildAssOptions = {}): string {
  return writeImportedAss(opened.file, { passthrough: opened.ref.passthrough }, source, docStyles, sheet, options);
}

/**
 * A whole ASS file mapped onto an edited cut: every event's times (and the times inside its
 * tags) move with the kept pieces; a Dialogue whose time falls in what was cut out goes.
 * Unlike piecesAss this keeps everything else of the file (comments, [Fonts], ...) and reads
 * the file's own Format.
 */
export function retimeAssFile(text: string, pieces: readonly Piece[]): string {
  const file = parseAssFile(text);
  const format = file.eventFormat.length ? file.eventFormat : DEFAULT_EVENT_FORMAT;
  const map = (t: number) => srcToOut(pieces, t);
  const drop = new Set<number>();
  const rewrite = new Map<number, string>();
  for (const event of file.events) {
    // Comments (notes, templates, code) stay verbatim at their original times
    if (event.type.toLowerCase() !== "dialogue") continue;
    const t0 = parseAssTime(event.fields.start ?? ""), t1 = parseAssTime(event.fields.end ?? "");
    if (!Number.isFinite(t0) || !Number.isFinite(t1)) continue;
    const a = map(t0), b = map(t1);
    if (b - a < 0.01) {
      drop.add(event.line);
      continue;
    }
    const prevText = event.fields.text ?? "";
    const nextText = retimeEventText(prevText, t0, t1, map);
    const sameTimes = Math.round(t0 * 100) === Math.round(a * 100) && Math.round(t1 * 100) === Math.round(b * 100);
    if (sameTimes && nextText === prevText) continue;
    rewrite.set(event.line, eventLine(event.type, format, {
      ...event.fields,
      ...(sameTimes ? {} : { start: assTs(a), end: assTs(b) }),
      text: nextText,
    }));
  }
  const lines = file.lines.flatMap((line, i) => (drop.has(i) ? []
    : [rewrite.has(i) ? { text: rewrite.get(i)!, eol: line.eol } : line]));
  return serializeAssFile({ ...file, lines });
}

/** Where an axis row's result is written back: one lane bound to one event */
export interface AxisBind {
  lang: Lang;
  lane: LaneAss;
  /** The event's style, kept for the bound lane */
  style: string;
  /** The event's words; its inline tags only fit while the lane still says this */
  plain: string;
}

/** The file an ASS axis came from, sent with it so the run's document can patch it */
export interface AxisAssFile extends Omit<AssImportRef, "sha"> {
  text: string;
  /** importedStyles: the document gets the file's canvas and styles */
  styles: string;
}

/**
 * An ASS axis a run fills in (empty or Japanese): which event each row writes back to.
 *
 * Empty axis: the translation goes into the event, keeping its style, Name and line tags;
 * the recognised Japanese becomes a new line right after it, in the source style. Japanese
 * axis: the event keeps its Japanese (tags and all), the translation is the new line after
 * it. Events no row is bound to -- comments, notes, and every event but the first of those
 * that share one row (same start, end and speaker: nothing tells them apart) -- stay in the
 * file as they were.
 */
export function axisAssBinding<R extends AxisRow>(name: string, decoded: DecodedText, rows: readonly R[],
  kind: "empty" | "ja", targetLang?: Lang): { file: AxisAssFile; rows: (R & { bind?: AxisBind })[] } {
  const file = parseAssFile(decoded.text);
  const byId = new Map(file.events.map((event, index) => [event.id, { event, index }]));
  const bound = new Set<number>();
  const lang: Lang = targetLang ?? (kind === "empty" ? "zh" : "ja");
  const out = rows.map(row => {
    const hit = row.src ? byId.get(row.src) : undefined;
    if (!hit) return { ...row };
    bound.add(hit.index);
    const text = parseEventText(hit.event.fields.text ?? "");
    const lane = eventLaneAss(hit.event, text);
    // An empty axis's words are replaced: the old inline tags have nothing left to sit on
    if (kind === "empty") delete lane.inline;
    return { ...row, bind: { lang, lane, style: (hit.event.fields.style ?? "").trim(), plain: text.plain } };
  });
  const passthrough = ranges(file.events.map((_, index) => index).filter(index => !bound.has(index)));
  return {
    file: {
      text: decoded.text, file: name, encoding: decoded.encoding, bom: decoded.bom,
      passthrough, styles: importedStyles(file),
    },
    rows: out,
  };
}
