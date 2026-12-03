// Writes an imported document back over the file it came from.
//
// The file is the base: every line is copied as it was unless the editor changed what it
// says. A lane bound to an event (`ass.<lane>.src`) whose fields and text still say the same
// as the event writes the event's original line; a changed one rewrites only the fields that
// changed. Events the editor never showed (passthrough) are copied, deleted lines are left
// out, hidden lanes become Comment lines. New lines go right after the event they came from
// (a split or a line typed next to an imported one); lines made entirely in NNK (new tracks,
// on-screen text) are built by the usual builder and appended at the end of [Events].

import { buildAssFrom, fxEventsOf, outputLinesOf, type BuildAssOptions, type OutputLine } from '../build.ts';
import { resolveLaneEffects } from '../effects.ts';
import { assTs } from '../format.ts';
import {
  formatStyleExtLine, FIELD_FALLBACK, parseSheet, parseStyleExtLine, resolveStyleIn, type StyleFields,
  type StyleSheet,
} from '../styles.ts';
import type {
  AssStyle, Lang, LaneAss, LaneMeta, SubtitleEffectBinding, SubtitleSegment, SubtitleSource,
} from '../types.ts';
import { parseEventText, serializeEventText, type LineTags } from './eventText.ts';
import {
  DEFAULT_EVENT_FORMAT, dominantEol, eventLine, playResOf, splitEventFields, type AssEvent, type AssFile, type AssLine,
} from './file.ts';
import { centis, FX_OUTPUT, FX_SOURCE, inRanges, parseAssTime } from './import.ts';
import { layoutRich, richAssText } from './layoutRich.ts';
import { tag } from './tags.ts';
import { cachedLines, idOf, inBuild } from '../eventCache.ts';

/** [Script Info] WrapStyle; libass reads a missing or odd value as 0 */
export function fileWrapStyle(file: AssFile): number {
  const value = Number(file.info.get("wrapstyle"));
  return Number.isInteger(value) && value >= 0 && value <= 3 ? value : 0;
}

export interface ImportRef {
  /** Event index ranges kept only in the file (ImportedAss.passthrough) */
  passthrough: [number, number][];
}

interface LaneOut {
  seg: SubtitleSegment;
  lang: Lang;
  lane: LaneAss;
  hidden: boolean;
  style: string;
  trackId: string;
  effects: SubtitleEffectBinding[];
}

const LANGS: readonly Lang[] = ["zh", "ja"];
const DEFAULT_TRACK_ID = "default";

/** Every lane of every segment, with what the document says about how it is shown */
function lanesOf(source: SubtitleSource, sheet: StyleSheet): { bound: LaneOut[]; native: SubtitleSource } {
  const bound: LaneOut[] = [];
  const visit = (segs: SubtitleSegment[], meta: { ja: LaneMeta; zh: LaneMeta }, trackId: string) => {
    for (const seg of segs) {
      if (!seg.ass) continue;
      for (const lang of LANGS) {
        const own = seg.ass[lang];
        // A lane the editor added beside an imported one is written next to it
        const sibling = seg.ass[lang === "ja" ? "zh" : "ja"];
        const lane: LaneAss | undefined = own ?? (seg[lang].trim() && sibling
          ? { after: sibling.src ?? sibling.after, actor: sibling.actor, layer: sibling.layer }
          : undefined);
        if (!lane) continue;
        const named = seg.style?.[lang];
        bound.push({
          seg, lang, lane,
          hidden: meta[lang].hidden,
          style: named && sheet.styleMap[named] ? named : resolveStyleIn(sheet, meta[lang].style || "", lang),
          trackId,
          effects: resolveLaneEffects(source.effects, trackId, lang),
        });
      }
    }
  };
  if (source.trackMeta) visit(source.segs, source.trackMeta, DEFAULT_TRACK_ID);
  source.tracks.forEach((track, index) => visit(track.segs, track, track.id || `track-${index + 1}`));
  // Segments with no ASS binding at all are NNK's own: the usual builder writes them
  const plain = (segs: SubtitleSegment[]) => segs.filter(seg => !seg.ass);
  const native: SubtitleSource = {
    ...source,
    segs: plain(source.segs),
    tracks: source.tracks.map(track => ({ ...track, segs: plain(track.segs) })),
  };
  return { bound, native };
}

/** The line tags a lane is written with: a track's fade effect only where the line has none */
function lineTagsOf(out: LaneOut): LineTags {
  const line = out.lane.line ?? {};
  const fade = out.effects.find(effect => effect.templateId === "fade");
  if (!fade || line.fade) return line;
  const ms = (key: string) => Math.max(0, Math.round(Number(fade.params[key] ?? 200)));
  const fadeIn = ms("inMs"), fadeOut = ms("outMs");
  return fadeIn || fadeOut ? { ...line, fade: tag("fad", [fadeIn, fadeOut]) } : line;
}

/** How the editor's lines are written: as they are, or broken where NNK's layout breaks them */
interface TextMode {
  sheet: StyleSheet;
  /** The file's WrapStyle; set only when rendering */
  wrapStyle?: number;
}

/** What a lane's output depends on besides the sheet (see eventCache) */
const laneKey = (out: LaneOut, mode: TextMode): string =>
  [out.trackId, out.lang, out.style, out.hidden ? 1 : 0, mode.wrapStyle ?? "", JSON.stringify(out.effects),
    out.seg.t0, out.seg.t1, idOf(out.lane), idOf(out.seg.k), out.seg[out.lang]].join("\u0001");

function textOf(out: LaneOut, mode: TextMode): string {
  const plain = out.seg[out.lang];
  const lane = { ...out.lane, line: lineTagsOf(out) };
  const style = mode.sheet.styleMap[out.style];
  const wrapStyle = mode.wrapStyle;
  if (wrapStyle !== undefined && style && plain.trim()) {
    // Laying a line out is the slow part: kept per lane
    return cachedLines(mode.sheet, "text\u0001" + laneKey(out, mode), () => {
      const layout = layoutRich(plain, lane, style, mode.sheet, { wrapStyle });
      return [layout.textLines.length > 1 ? richAssText(plain, lane, layout)
        : serializeEventText({ plain, line: lane.line, inline: out.lane.inline ?? [] })];
    })[0];
  }
  return serializeEventText({ plain, line: lane.line, inline: out.lane.inline ?? [] });
}

/** The fields the lane says, in the event's own vocabulary */
function fieldsOf(out: LaneOut, mode: TextMode): Record<string, string> {
  const margin = out.lane.margin ?? [0, 0, 0];
  return {
    layer: String(out.lane.layer ?? 0),
    start: assTs(out.seg.t0),
    end: assTs(out.seg.t1),
    style: out.style,
    name: out.lane.actor ?? "",
    marginl: String(margin[0]),
    marginr: String(margin[1]),
    marginv: String(margin[2]),
    effect: out.lane.effect ?? "",
    text: textOf(out, mode),
  };
}

/** Whether a field written as `next` says the same as the event's `prev` */
function sameField(key: string, prev: string, next: string): boolean {
  if (key === "start" || key === "end") return centis(parseAssTime(prev)) === centis(parseAssTime(next));
  if (key === "text") return prev === next || serializeEventText(parseEventText(prev)) === next;
  const a = prev.trim(), b = next.trim();
  if (a === b) return true;
  const na = Number(a), nb = Number(b);
  return a !== "" && b !== "" && Number.isFinite(na) && na === nb;
}

/** The event's line as it must now be written: the original when nothing changed */
function rewriteEvent(event: AssEvent, original: string, out: LaneOut, format: readonly string[],
  mode: TextMode): string {
  const type = out.hidden || out.lane.comment ? "Comment" : "Dialogue";
  const next = fieldsOf(out, mode);
  let changed = type.toLowerCase() !== event.type.toLowerCase();
  const fields: Record<string, string> = {};
  for (const key of format) {
    const prev = event.fields[key] ?? "";
    const same = key === "text" ? canonOf(event) === next[key] : !(key in next) || sameField(key, prev, next[key]);
    if (!same) {
      fields[key] = next[key];
      changed = true;
    } else fields[key] = prev;
  }
  return changed ? eventLine(type, format, fields) : original;
}

function newEventLine(out: LaneOut, format: readonly string[], mode: TextMode): string {
  return eventLine(out.hidden || out.lane.comment ? "Comment" : "Dialogue", format, fieldsOf(out, mode));
}

/**
 * A lane under its track's per-glyph effect, as lines: the lane itself kept as a Comment
 * (Effect `nnk-fx-src`, its text as the editor holds it, so the file opens again as it was),
 * then the effect's events (Effect `nnk-fx`). Null when no effect applies.
 */
function fxLines(out: LaneOut, format: readonly string[], mode: TextMode): string[] | null {
  const style = mode.sheet.styleMap[out.style];
  if (out.hidden || out.lane.comment || !style || !out.seg[out.lang].trim()) return null;
  // Empty means no effect applies (an effect always writes its source line)
  const lines = cachedLines(mode.sheet, `fx\u0001${format.join(",")}\u0001${laneKey(out, mode)}`,
    () => fxLinesOf(out, style, format, mode) ?? []);
  return lines.length ? lines : null;
}

function fxLinesOf(out: LaneOut, style: AssStyle, format: readonly string[], mode: TextMode): string[] | null {
  const line: OutputLine = {
    arr: [], lang: out.lang, style: out.style, name: out.lane.actor ?? "",
    meta: { hidden: false, style: out.style }, trackId: out.trackId, effects: out.effects,
  };
  const built = fxEventsOf(line, out.seg, style, mode.sheet, null);
  if (!built) return null;
  const text = serializeEventText({ plain: out.seg[out.lang], line: out.lane.line ?? {}, inline: out.lane.inline ?? [] });
  const source = eventLine("Comment", format, { ...fieldsOf(out, mode), effect: FX_SOURCE, text });
  return [source, ...built.map(event => eventLine("Dialogue", format, {
    layer: String(event.layer), start: assTs(event.t0), end: assTs(event.t1), style: out.style,
    name: event.name ?? out.lane.actor ?? "", marginl: "0", marginr: "0", marginv: "0", effect: FX_OUTPUT,
    text: event.text,
  }))];
}

/** NNK-built Dialogue lines, re-ordered into the file's own Format */
function nativeLines(native: SubtitleSource, sheet: StyleSheet, format: readonly string[],
  options: BuildAssOptions): string[] {
  const hasText = (segs: SubtitleSegment[]) => segs.some(seg => seg.ja.trim() || seg.zh.trim());
  if (!hasText(native.segs) && !native.tracks.some(track => hasText(track.segs))) return [];
  if (!outputLinesOf(native, sheet).length) return [];
  return buildAssFrom(native, sheet, options).split("\n")
    .filter(line => line.startsWith("Dialogue:"))
    .map(line => eventLine("Dialogue", format, splitEventFields(line.slice("Dialogue:".length).trimStart(),
      DEFAULT_EVENT_FORMAT)));
}

/** [Script Info] with PlayResX/PlayResY set (the lines rewritten where they are, else added under the header) */
function withPlayRes(body: readonly AssLine[], playRes: { x: number; y: number }, eol: string): AssLine[] {
  const out = body.map(line =>
    /^\s*playresx\s*:/i.test(line.text) ? { ...line, text: `PlayResX: ${playRes.x}` }
      : /^\s*playresy\s*:/i.test(line.text) ? { ...line, text: `PlayResY: ${playRes.y}` }
        : line);
  const add: AssLine[] = [];
  if (!body.some(line => /^\s*playresx\s*:/i.test(line.text))) add.push({ text: `PlayResX: ${playRes.x}`, eol });
  if (!body.some(line => /^\s*playresy\s*:/i.test(line.text))) add.push({ text: `PlayResY: ${playRes.y}`, eol });
  if (add.length && out.length && !out[0].eol) out[0] = { ...out[0], eol };
  out.splice(out.length ? 1 : 0, 0, ...add);
  return out;
}

function sameStyle(orig: StyleFields, cur: StyleFields, format: readonly string[]): boolean {
  return format.every(key => sameField(key, orig[key] ?? "", cur[key] ?? orig[key] ?? ""));
}

/** Rewrites the [V4+ Styles] section: unchanged styles as written, edited ones in the file's Format */
function writeStyles(body: readonly AssLine[], docStyles: string, used: Set<string>, sheet: StyleSheet,
  eol: string): AssLine[] {
  const orig = parseSheet(body.map(l => l.text).join("\n"));
  const cur = parseSheet(docStyles);
  const formatLine = body.find(l => /^\s*format\s*:/i.test(l.text));
  const format = formatLine
    ? formatLine.text.slice(formatLine.text.indexOf(":") + 1).split(",").map(s => s.trim().toLowerCase())
    : Object.keys(FIELD_FALLBACK);
  const styleText = (name: string, fields: StyleFields) =>
    "Style: " + format.map(key => (key === "name" ? name : fields[key] ?? FIELD_FALLBACK[key] ?? "")).join(",");

  const out: AssLine[] = [];
  let lastStyle = -1;
  for (const line of body) {
    if (parseStyleExtLine(line.text)) continue;   // written fresh below
    const one = /^\s*style\s*:/i.test(line.text) ? parseSheet(`Format: ${format.join(",")}\n${line.text}`) : null;
    if (one && one.order.length) {
      const name = one.order[0];
      const now = cur.fields[name];
      if (!now) continue;   // deleted in the editor
      out.push(sameStyle(one.fields[name], now, format) ? line : { text: styleText(name, now), eol: line.eol || eol });
      lastStyle = out.length - 1;
      continue;
    }
    out.push(line);
  }
  // Styles the editor added, and the built-in ones if a line ends up using them
  const added: AssLine[] = [];
  for (const name of cur.order) {
    if (!orig.fields[name]) added.push({ text: styleText(name, cur.fields[name]), eol });
  }
  const builtin = parseSheet(sheet.stylesBlock).fields;
  for (const name of used) {
    if (orig.fields[name] || cur.fields[name] || !builtin[name]) continue;
    added.push({ text: styleText(name, builtin[name]), eol });
  }
  for (const [name, ext] of Object.entries(cur.ext)) {
    const text = formatStyleExtLine(name, ext);
    if (text) added.push({ text, eol });
  }
  const at = lastStyle >= 0 ? lastStyle + 1 : out.length;
  if (at > 0 && !out[at - 1].eol) out[at - 1] = { ...out[at - 1], eol };
  out.splice(at, 0, ...added);
  return out;
}

/** What an event's text says, ignoring how its tags were laid out (cached per parsed file) */
const canonText = new WeakMap<AssEvent, string>();
function canonOf(event: AssEvent): string {
  let text = canonText.get(event);
  if (text === undefined) {
    text = serializeEventText(parseEventText(event.fields.text ?? ""));
    canonText.set(event, text);
  }
  return text;
}

/**
 * The document as an ASS file, written over `file`. `docStyles` is the document's style
 * sheet text; `sheet` the composed sheet the editor renders with.
 */
export function writeImportedAss(file: AssFile, ref: ImportRef, source: SubtitleSource, docStyles: string,
  sheet: StyleSheet, options: BuildAssOptions = {}): string {
  return inBuild(() => writeImported(file, ref, source, docStyles, sheet, options));
}

function writeImported(file: AssFile, ref: ImportRef, source: SubtitleSource, docStyles: string,
  sheet: StyleSheet, options: BuildAssOptions): string {
  const eol = dominantEol(file);
  const format = file.eventFormat.length ? file.eventFormat : DEFAULT_EVENT_FORMAT;
  const { bound, native } = lanesOf(source, sheet);
  const mode: TextMode = { sheet, wrapStyle: options.render ? fileWrapStyle(file) : undefined };
  const bySrc = new Map<string, LaneOut>();
  const after = new Map<string, LaneOut[]>();
  const orphans: LaneOut[] = [];
  const known = new Set(file.events.map(e => e.id));
  for (const out of bound) {
    if (out.lane.src && known.has(out.lane.src) && !bySrc.has(out.lane.src)) bySrc.set(out.lane.src, out);
    else if (out.lane.after && known.has(out.lane.after)) {
      const list = after.get(out.lane.after) ?? [];
      list.push(out);
      after.set(out.lane.after, list);
    } else orphans.push(out);
  }
  const used = new Set<string>();
  const written = (out: LaneOut) => { used.add(out.style); return out; };

  // [Events]: the file's lines with bound events rewritten, then what NNK adds
  const eventsSection = file.sections.find(s => s.name === "events");
  const eventsAt = new Map(file.events.map((event, index) => [event.line, { event, index }]));
  const events: AssLine[] = [];
  let lastEvent = -1;
  let formatAt = -1;
  if (eventsSection) {
    for (let i = eventsSection.start; i < eventsSection.end; i++) {
      const line = file.lines[i];
      const hit = eventsAt.get(i);
      if (!hit) {
        if (formatAt < 0 && /^\s*format\s*:/i.test(line.text)) formatAt = events.length;
        events.push(line);
        continue;
      }
      const { event, index } = hit;
      if (inRanges(ref.passthrough, index)) {
        events.push(line);
        used.add((event.fields.style ?? "").trim());
      } else {
        const out = bySrc.get(event.id);
        const fx = out && fxLines(written(out), format, mode);
        if (fx) events.push(...fx.map(text => ({ text, eol: line.eol || eol })));
        else if (out) events.push({ text: rewriteEvent(event, line.text, written(out), format, mode), eol: line.eol || eol });
      }
      for (const out of (after.get(event.id) ?? []).sort((a, b) => a.seg.t0 - b.seg.t0)) {
        const lines = fxLines(written(out), format, mode) ?? [newEventLine(out, format, mode)];
        events.push(...lines.map(text => ({ text, eol })));
      }
      lastEvent = events.length - 1;
    }
  } else {
    events.push({ text: "[Events]", eol }, { text: "Format: " + DEFAULT_EVENT_FORMAT.join(", "), eol });
    formatAt = 1;
  }
  const tail = [
    ...orphans.sort((a, b) => a.seg.t0 - b.seg.t0)
      .flatMap(out => fxLines(written(out), format, mode) ?? [newEventLine(out, format, mode)]),
    ...nativeLines(native, sheet, format, options),
  ].map(text => ({ text, eol }));
  if (tail.length) {
    for (const lineOut of outputLinesOf(native, sheet)) used.add(lineOut.style);
    const at = lastEvent >= 0 ? lastEvent + 1 : formatAt >= 0 ? formatAt + 1 : events.length;
    if (at > 0 && !events[at - 1].eol) events[at - 1] = { ...events[at - 1], eol };
    events.splice(at, 0, ...tail);
  }

  // Assemble: every section as it was, except the ones the editor rewrites
  const stylesSection = file.sections.find(s => s.name === "v4+ styles" || s.name === "v4 styles");
  const infoSection = file.sections.find(s => s.name === "script info");
  const filePlayRes = playResOf(file);
  const resampled = sheet.playRes.x !== filePlayRes.x || sheet.playRes.y !== filePlayRes.y;
  const out: AssLine[] = [];
  for (let i = 0; i < file.lines.length;) {
    if (resampled && infoSection && i === infoSection.start) {
      out.push(...withPlayRes(file.lines.slice(infoSection.start, infoSection.end), sheet.playRes, eol));
      i = infoSection.end;
    } else if (stylesSection && i === stylesSection.start) {
      out.push(...writeStyles(file.lines.slice(stylesSection.start, stylesSection.end), docStyles, used, sheet, eol));
      i = stylesSection.end;
    } else if (eventsSection && i === eventsSection.start) {
      out.push(...events);
      i = eventsSection.end;
    } else out.push(file.lines[i++]);
  }
  if (!eventsSection) {
    if (out.length && !out[out.length - 1].eol) out[out.length - 1] = { ...out[out.length - 1], eol };
    out.push(...events);
  }
  return out.map(line => line.text + line.eol).join("");
}
