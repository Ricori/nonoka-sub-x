import type { EditDocument, EditTrack } from "../../documents/types.ts";
import { normalizeKaraoke } from "../../subtitles/karaoke.ts";
import { normalizeSegCover, normalizeSegPos, trimLaneOverlaps } from "../../subtitles/position.ts";
import { normalizeSegAss } from "../../subtitles/segment.ts";
import { isScreenTextStyleName, parseSheet, styleLine } from "../../subtitles/styles.ts";
import { ROW_H0, ROW_MAX, ROW_MIN } from "../constants.ts";
import type { Lang, Seg, Track } from "../types.ts";
import { clampN } from "../utils.ts";

/**
 * The lanes a track shows. On-screen text tracks have just the translation: what was read stays in
 * `ja` for reference, but there is no source lane to show, select or style.
 */
export function laneLangsOf(track: Parameters<typeof isOcrTrack>[0]): Lang[] {
  return isOcrTrack(track) ? ["zh"] : ["ja", "zh"];
}

/** Whether a track belongs to the on-screen text add-on (`ocr*` id or `source.kind === "screen-text"`). */
export function isOcrTrack(track: { id?: string; source?: { kind?: string } | null } | null | undefined): boolean {
  if (!track) return false;
  return track.source?.kind === "screen-text" || (typeof track.id === "string" && track.id.startsWith("ocr"));
}

/** Aeg distinguishes an explicitly blank Style from an inherited Style. */
function normalizeSegStyle(raw: unknown, shared: boolean): Seg["style"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: NonNullable<Seg["style"]> = {};
  for (const lang of ["ja", "zh"] as Lang[]) {
    const name = (raw as Record<string, unknown>)[lang];
    if (typeof name === "string" && (shared || name)) out[lang] = name;
  }
  return Object.keys(out).length ? out : undefined;
}

export function mapSegs(items: readonly unknown[] | null | undefined, shared = false): Seg[] {
  const out = (items ?? []).map((item) => {
    const value = item as Partial<Seg>;
    const segment: Seg = {
      t0: Number(value.t0) || 0,
      t1: Number(value.t1) || 0,
      ja: value.ja || "",
      zh: value.zh || "",
    };
    if (typeof value.id === "string") segment.id = value.id;
    if (Array.isArray(value.words) && value.words.length) segment.words = value.words;
    const karaoke = normalizeKaraoke(value.k);
    if (karaoke.length) segment.k = karaoke;
    if (value.low_conf) segment.low_conf = true;
    const style = normalizeSegStyle(value.style, shared);
    if (style) segment.style = style;
    const pos = normalizeSegPos(value.pos);
    if (pos) segment.pos = pos;
    const cover = normalizeSegCover(value.cover);
    if (cover) segment.cover = cover;
    const ass = normalizeSegAss(value.ass);
    if (ass) segment.ass = ass;
    const sourceRef = (value as { aeg_source_reference?: unknown }).aeg_source_reference;
    if (sourceRef && typeof sourceRef === "object"
      && typeof (sourceRef as { text?: unknown }).text === "string"
      && typeof (sourceRef as { lowConfidence?: unknown }).lowConfidence === "boolean") {
      segment.aeg_source_reference = {
        text: (sourceRef as { text: string }).text,
        lowConfidence: (sourceRef as { lowConfidence: boolean }).lowConfidence,
      };
    }
    return segment;
  }).sort((left, right) => left.t0 - right.t0);
  // Positioned segs (on-screen text) may overlap on purpose; never trim them
  return shared ? out : trimLaneOverlaps(out);
}

/** Only the fields of a known source kind survive; anything else is dropped */
export function normalizeTrackSource(raw: unknown): Track["source"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  if (value.kind !== "screen-text") return undefined;
  const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : "");
  return { kind: "screen-text", task: text("task"), region: text("region"), label: text("label"), hash: text("hash") };
}

export function mapDocumentTracks(rawTracks: readonly EditTrack[] | null | undefined, shared = false): Track[] {
  return (rawTracks ?? []).map((track, index) => {
    const out: Track = {
      id: track.id || `t${Date.now().toString(36)}${index}`,
      name: track.name || `轨道 ${index + 1}`,
      ja: {
        hidden: !!track.ja?.hidden,
        style: track.ja?.style || null,
        ...(typeof track.ja?.output === "boolean" ? { output: track.ja.output } : {}),
      },
      zh: {
        hidden: !!track.zh?.hidden,
        style: track.zh?.style || null,
        ...(typeof track.zh?.output === "boolean" ? { output: track.zh.output } : {}),
      },
      hja: clampN(Number(track.hja), ROW_MIN, ROW_MAX, ROW_H0),
      hzh: clampN(Number(track.hzh), ROW_MIN, ROW_MAX, ROW_H0),
      segs: mapSegs(track.segs, shared),
    };
    const source = normalizeTrackSource(track.source);
    if (source) out.source = source;
    return out;
  });
}

/**
 * Replace local `ocr*` tracks with incoming server `ocr*` tracks while preserving every non-OCR
 * track in its original order.
 */
export function mergeOcrTracks(localTracks: readonly Track[], incomingTracks: readonly Track[]): {
  tracks: Track[];
  ocrCount: number;
} {
  const kept = localTracks.filter((track) => !isOcrTrack(track));
  const incomingOcr = incomingTracks.filter((track) => isOcrTrack(track));
  return {
    tracks: [...kept, ...incomingOcr],
    ocrCount: incomingOcr.length,
  };
}

/** Deterministic JSON with sorted object keys so comparing two server documents ignores key order. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",") + "}";
}

function nonOcrStylesFingerprint(styles: string | undefined): string {
  const sheet = parseSheet(styles ?? "");
  const lines: string[] = [];
  for (const name of sheet.order) {
    if (isScreenTextStyleName(name)) continue;
    lines.push(styleLine(name, sheet.fields[name]));
  }
  return canonicalJson({ playRes: sheet.playRes, lines, ext: sheet.ext });
}

/**
 * Fingerprint of everything in a server document EXCEPT `ocr*` tracks, auto-generated `文字识别*`
 * styles (and `rev`). Used on 409 save conflict: if the server's non-OCR content matches our
 * baseline, only a background screen-text run moved the document and we can safely rebase and
 * retry once.
 */
function nonOcrAegDocument(doc: EditDocument["aeg_document"]): unknown {
  if (!doc) return null;
  const ocrStyle = (node: { kind: string; name?: string }) =>
    node.kind === "style" && typeof node.name === "string" && isScreenTextStyleName(node.name);
  return {
    ...doc,
    nodes: Array.isArray(doc.nodes) ? doc.nodes.filter(node => !ocrStyle(node)) : doc.nodes,
  };
}

export function nonOcrHash(doc: Partial<EditDocument> | null | undefined): string {
  if (!doc) return "";
  const nonOcrTracks = (doc.tracks ?? []).filter((track) => !isOcrTrack(track));
  return canonicalJson({
    title: doc.title ?? "",
    subtitles: doc.subtitles ?? [],
    tracks: nonOcrTracks,
    track_meta: doc.track_meta ?? null,
    aeg_document: nonOcrAegDocument(doc.aeg_document),
    effects: doc.effects ?? [],
    styles: nonOcrStylesFingerprint(doc.styles),
  });
}

// ── Python-compatible segments_hash (matches `nonoka_x.screen_text.segments_hash`) ──

function pyRound(raw: unknown, places: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** places;
  const scaled = num * factor;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded: number;
  if (Math.abs(diff - 0.5) < 1e-12) {
    rounded = floor % 2 === 0 ? floor : floor + 1;
  } else {
    rounded = Math.round(scaled);
  }
  const out = rounded / factor;
  return Object.is(out, -0) ? 0 : out;
}

function pyFloatJson(value: number): string {
  const normalized = Object.is(value, -0) ? 0 : value;
  return Number.isInteger(normalized) ? `${normalized}.0` : String(normalized);
}

/** JSON with object keys sorted, as Python's `json.dumps(sort_keys=True, separators=(",", ":"))` */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(v => (v === undefined ? "null" : sortedJson(v))).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${sortedJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Canonical JSON matching `nonoka_x.screen_text.segments_hash` before SHA-256. */
export function segmentsHashCanonical(segs: readonly Seg[]): string {
  const rows = segs.map((seg) => {
    const pos = seg.pos;
    const box = seg.cover?.box ?? [];
    const boxStr = box.map((v) => pyFloatJson(pyRound(v, 3))).join(",");
    const ass = seg.ass && Object.keys(seg.ass).length ? `,${JSON.stringify(sortedJson(seg.ass))}` : "";
    return `[${pyFloatJson(pyRound(seg.t0, 2))},${pyFloatJson(pyRound(seg.t1, 2))},`
      + `${JSON.stringify(String(seg.ja ?? ""))},${JSON.stringify(String(seg.zh ?? ""))},`
      + `${pyFloatJson(pyRound(pos?.x ?? 0, 3))},${pyFloatJson(pyRound(pos?.y ?? 0, 3))},[${boxStr}]${ass}]`;
  });
  return `[${rows.join(",")}]`;
}

/** SHA-256 hex digest matching `nonoka_x.screen_text.segments_hash`. */
export async function segmentsHash(segs: readonly Seg[]): Promise<string> {
  const bytes = new TextEncoder().encode(segmentsHashCanonical(segs));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether an `ocr*` track has been manually modified since it was generated. */
export async function isOcrTrackEdited(track: Track): Promise<boolean> {
  const originalHash = track.source?.hash;
  if (!originalHash) return false;
  return (await segmentsHash(track.segs)) !== originalHash;
}

/** Whether any `ocr*` track in the document has been manually modified since generation. */
export async function hasEditedOcrTracks(tracks: readonly Track[]): Promise<boolean> {
  for (const track of tracks) {
    if (isOcrTrack(track) && await isOcrTrackEdited(track)) return true;
  }
  return false;
}
