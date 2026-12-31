// Which track each event of a file NNK exported came from.
//
// The event's Name is its track. New exports also list the tracks in [Script Info] as
// `NonokaTracks: <json>` (a key, not a `;` comment: Aegisub drops comments when it saves).

import { assNm } from '../format.ts';
import { CN_STYLE, ORIGIN_STYLE, parseSheet } from '../styles.ts';
import type { Lang } from '../types.ts';
import type { AssEvent, AssFile } from './file.ts';

const MARK_KEY = "NonokaTracks";
export const MARK_LINE = /^\s*nonokatracks\s*:/i;

/** Effect of the plates drawn under on-screen text (build.ts plateDialogue) */
const PLATE_EFFECT = /^\s*fo-fx\b/i;

/** `origin` / `cn`, or a speaker-coloured copy of them (speakerColors.ts) */
const BUILTIN_STYLE = new RegExp(`^(${ORIGIN_STYLE}|${CN_STYLE})(?: .* [0-9A-F]{6})?$`);

/** The lane a built-in style belongs to; null for any other style */
export function builtinLangOf(style: string): Lang | null {
  const name = BUILTIN_STYLE.exec(style)?.[1];
  return name ? (name === ORIGIN_STYLE ? "ja" : "zh") : null;
}

export interface TrackMark {
  /** The track's name as the editor shows it */
  name: string;
  /** What its events have in Name: unique in the file */
  actor: string;
  /** Styles its lines use, per lane */
  ja: string[];
  zh: string[];
}

/** Names the visible tracks for export and collects the styles their lines use */
export class TrackMarker {
  private marks = new Map<string, TrackMark>();

  constructor(lines: readonly { trackId: string; name: string }[]) {
    const used = new Set<string>();
    for (const { trackId, name } of lines) {
      if (this.marks.has(trackId)) continue;
      const base = assNm(name) || "轨道";
      let actor = base;
      for (let n = 2; used.has(actor); n++) actor = `${base} (${n})`;
      used.add(actor);
      this.marks.set(trackId, { name, actor, ja: [], zh: [] });
    }
  }

  actorOf(trackId: string): string | undefined {
    return this.marks.get(trackId)?.actor;
  }

  use(trackId: string, lang: Lang, style: string): void {
    const styles = this.marks.get(trackId)?.[lang];
    if (styles && !styles.includes(style)) styles.push(style);
  }

  /** The [Script Info] line, or null when no track has a line */
  line(): string | null {
    const tracks = [...this.marks.values()].filter(mark => mark.ja.length || mark.zh.length)
      .map(({ name, actor, ja, zh }) => ({
        name, ...(actor !== name ? { actor } : {}), ja: [...ja].sort(), zh: [...zh].sort(),
      }));
    return tracks.length ? `${MARK_KEY}: ${JSON.stringify(tracks)}` : null;
  }
}

function readMarks(file: AssFile): TrackMark[] {
  try {
    const raw: unknown = JSON.parse(file.info.get(MARK_KEY.toLowerCase()) ?? "[]");
    const strings = (value: unknown) => (Array.isArray(value) ? value.filter(v => typeof v === "string") : []);
    return (Array.isArray(raw) ? raw : []).filter(item => typeof item?.name === "string").map(item => ({
      name: item.name,
      actor: typeof item.actor === "string" ? item.actor : assNm(item.name),
      ja: strings(item.ja), zh: strings(item.zh),
    }));
  } catch {
    return [];
  }
}

/** Exports without the mark: NNK's own header always puts these two styles first */
function hasBuiltinHeader(file: AssFile): boolean {
  const section = file.sections.find(s => s.name === "v4+ styles");
  if (!section) return false;
  const { order } = parseSheet(file.lines.slice(section.start, section.end).map(l => l.text).join("\n"));
  return order[0] === ORIGIN_STYLE && order[1] === CN_STYLE;
}

export interface OwnTracks {
  /** The Name that says the event's track; null when it does not say one */
  actorOf(event: AssEvent): string | null;
  /** The track's name as the editor showed it */
  nameOf(actor: string): string;
  /** Position among the file's tracks; Infinity when the file does not list it */
  orderOf(actor: string): number;
  /** The lane a style means on this track; null when it does not tell */
  langOf(actor: string, style: string): Lang | null;
}

/** The tracks of a file NNK exported; null for any other file */
export function ownTracksOf(file: AssFile): OwnTracks | null {
  const marks = readMarks(file);
  if (!marks.length && !hasBuiltinHeader(file)) return null;
  const byActor = new Map(marks.map((mark, index) => [mark.actor, { mark, index }]));
  const nameIn = (event: AssEvent) =>
    (PLATE_EFFECT.test(event.fields.effect ?? "") ? "" : (event.fields.name ?? "").trim());
  // Names the file does not list (older exports, renamed in Aegisub) must repeat like speakers do
  const unlisted = file.events.filter(event => event.type.toLowerCase() === "dialogue")
    .map(nameIn).filter(name => name && !byActor.has(name));
  const others = new Set(unlisted);
  if (others.size * 2 > unlisted.length) others.clear();
  if (!marks.length && !others.size) return null;
  return {
    actorOf: event => {
      const name = nameIn(event);
      return byActor.has(name) || others.has(name) ? name : null;
    },
    nameOf: actor => byActor.get(actor)?.mark.name ?? actor,
    orderOf: actor => byActor.get(actor)?.index ?? Infinity,
    langOf: (actor, style) => {
      const mark = byActor.get(actor)?.mark;
      const ja = !!mark?.ja.includes(style), zh = !!mark?.zh.includes(style);
      return ja !== zh ? (ja ? "ja" : "zh") : null;
    },
  };
}
