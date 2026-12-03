// A whole ASS file, held so it can be written back byte for byte.
//
// Every line keeps its own text and line ending, sections keep their order, and nothing is
// normalized: [Fonts], [Graphics], [Aegisub Project Garbage] and sections we have never heard
// of come back exactly as they were. Events are additionally split into fields (by the
// file's own Format line) so the editor can bind to them; their id is their position among
// the events, which stays the same every time the same bytes are parsed.

export type AssEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gbk";

export interface DecodedText {
  text: string;
  encoding: AssEncoding;
  bom: boolean;
}

/**
 * Subtitle files come in many encodings: honour a BOM, then try strict UTF-8, and only when
 * that fails fall back to GBK — old .ass files are usually GBK, and silently decoding them as
 * mojibake is harder to notice than an error.
 */
export function decodeSubtitleBytes(bytes: Uint8Array): DecodedText {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(bytes.subarray(2)), encoding: "utf-16le", bom: true };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder("utf-16be").decode(bytes.subarray(2)), encoding: "utf-16be", bom: true };
  }
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const body = bom ? bytes.subarray(3) : bytes;
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(body), encoding: "utf-8", bom };
  } catch {
    return { text: new TextDecoder("gbk").decode(body), encoding: "gbk", bom: false };
  }
}

export async function readSubtitleFile(file: Blob): Promise<DecodedText> {
  return decodeSubtitleBytes(new Uint8Array(await file.arrayBuffer()));
}

export interface AssLine {
  text: string;
  /** "\r\n", "\n", "\r", or "" for a last line without one */
  eol: string;
}

export interface AssSection {
  /** Header as written, e.g. "[V4+ Styles]"; "" for lines before the first header */
  header: string;
  /** Lowercased name without brackets, e.g. "v4+ styles" */
  name: string;
  /** Line range [start, end) in AssFile.lines, header line included */
  start: number;
  end: number;
}

export interface AssEvent {
  /** Stable id: "e" + position among the events of the file */
  id: string;
  /** Index in AssFile.lines */
  line: number;
  /** "Dialogue", "Comment", or whatever else the line starts with */
  type: string;
  /** Field values as written (untrimmed), keyed by lowercased Format name */
  fields: Record<string, string>;
}

export interface AssFile {
  lines: AssLine[];
  sections: AssSection[];
  /** [Script Info] keys (lowercased) → values, first occurrence wins */
  info: Map<string, string>;
  /** Lowercased field names of the [Events] Format line */
  eventFormat: string[];
  events: AssEvent[];
}

/** Field order when the [Events] section has no Format line */
export const DEFAULT_EVENT_FORMAT = ["layer", "start", "end", "style", "name",
  "marginl", "marginr", "marginv", "effect", "text"];

function splitLines(text: string): AssLine[] {
  const lines: AssLine[] = [];
  const re = /\r\n|\n|\r/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    lines.push({ text: text.slice(last, m.index), eol: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) lines.push({ text: text.slice(last), eol: "" });
  return lines;
}

/** Splits "Dialogue: 0,0:00:01.00,..." into fields; the last field takes the remaining commas */
export function splitEventFields(body: string, format: readonly string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  let rest = body;
  format.forEach((name, index) => {
    if (index === format.length - 1) { fields[name] = rest; return; }
    const comma = rest.indexOf(",");
    if (comma < 0) { fields[name] = rest; rest = ""; return; }
    fields[name] = rest.slice(0, comma);
    rest = rest.slice(comma + 1);
  });
  return fields;
}

export function parseAssFile(text: string): AssFile {
  const lines = splitLines(text);
  const sections: AssSection[] = [];
  const info = new Map<string, string>();
  const events: AssEvent[] = [];
  let eventFormat: string[] = [];
  let current: AssSection = { header: "", name: "", start: 0, end: 0 };
  lines.forEach((line, index) => {
    const trimmed = line.text.trim();
    if (/^\[.*\]$/.test(trimmed)) {
      current.end = index;
      if (current.header || current.end > current.start) sections.push(current);
      current = { header: trimmed, name: trimmed.slice(1, -1).trim().toLowerCase(), start: index, end: index };
      return;
    }
    const colon = trimmed.indexOf(":");
    if (colon < 0 || trimmed.startsWith(";")) return;
    const key = trimmed.slice(0, colon).trim();
    const body = line.text.slice(line.text.indexOf(":") + 1);
    if (current.name === "script info") {
      const lower = key.toLowerCase();
      if (!info.has(lower)) info.set(lower, body.trim());
    } else if (current.name === "events") {
      if (key.toLowerCase() === "format") {
        eventFormat = body.split(",").map(s => s.trim().toLowerCase());
        return;
      }
      const format = eventFormat.length ? eventFormat : DEFAULT_EVENT_FORMAT;
      // One space after the colon is part of the syntax, not of the first field
      const fieldsText = body.startsWith(" ") ? body.slice(1) : body;
      events.push({ id: "e" + events.length, line: index, type: key, fields: splitEventFields(fieldsText, format) });
    }
  });
  current.end = lines.length;
  if (current.header || current.end > current.start) sections.push(current);
  return { lines, sections, info, eventFormat, events };
}

/** An event line in the given Format: `Dialogue: a,b,...` */
export const eventLine = (type: string, format: readonly string[], fields: Record<string, string>) =>
  `${type}: ${format.map(key => fields[key] ?? "").join(",")}`;

export function serializeAssFile(file: AssFile): string {
  return file.lines.map(line => line.text + line.eol).join("");
}

/** The line ending most lines of the file use (for lines the editor adds) */
export function dominantEol(file: AssFile): string {
  const counts = new Map<string, number>();
  for (const line of file.lines) if (line.eol) counts.set(line.eol, (counts.get(line.eol) ?? 0) + 1);
  let best = "\r\n";
  let most = 0;
  for (const [eol, count] of counts) if (count > most) { best = eol; most = count; }
  return best;
}

/**
 * The canvas libass actually uses. Missing values are filled the way libass does it, so a
 * file without PlayRes renders at 384×288 rather than the 1920×1080 NNK writes for its own.
 */
export function playResOf(file: AssFile): { x: number; y: number } {
  const read = (key: string) => {
    const v = Number(file.info.get(key));
    return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  };
  let x = read("playresx");
  let y = read("playresy");
  if (!x && !y) { x = 384; y = 288; }
  else if (!y && x === 1280) y = 1024;
  else if (!y) y = Math.round(x * 3 / 4);
  else if (!x && y === 1024) x = 1280;
  else if (!x) x = Math.round(y * 4 / 3);
  return { x, y };
}
