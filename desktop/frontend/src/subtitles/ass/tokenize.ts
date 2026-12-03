// Syntax-only tokenizer for ASS event text: plain text pieces and `{...}` override blocks.
//
// It knows tag *names* (to split `\fscx120` from `\fs`) but nothing about what a tag means;
// that lives in tags.ts. Every character of the input lands in exactly one item's `raw`, so
// serializePieces(tokenizeEventText(s)) === s for any s — the lossless round trip rests on it.

export interface TagItem {
  kind: "tag";
  /** Matched tag name ("" when no known name matches) */
  name: string;
  /** Everything after the name up to the next top-level `\` or the end of the block */
  args: string;
  /** The tag as written, starting with `\` */
  raw: string;
}

/** Text inside a block that is not a tag (Aegisub writes notes this way) */
export interface CommentItem {
  kind: "comment";
  raw: string;
}

export type BlockItem = TagItem | CommentItem;

export interface TextPiece {
  kind: "text";
  /** As written: `\N` `\n` `\h` are still escapes here */
  raw: string;
}

export interface BlockPiece {
  kind: "block";
  items: BlockItem[];
}

export type Piece = TextPiece | BlockPiece;

/**
 * Every tag name libass understands. Matching takes the longest name that prefixes the
 * text after `\`, which reproduces libass's ordering (`fscx` before `fsc` before `fs`,
 * `blur`/`bord`/`be` before `b`, `iclip` before `i`, `fade` before `fad`, ...).
 */
export const TAG_NAMES: readonly string[] = [
  "xbord", "ybord", "xshad", "yshad", "fax", "fay", "iclip", "blur", "fscx", "fscy", "fsc",
  "fsp", "fs", "bord", "move", "frx", "fry", "frz", "fr", "fn", "alpha", "an", "a", "pos",
  "fade", "fad", "org", "t", "clip", "c", "1c", "2c", "3c", "4c", "1a", "2a", "3a", "4a",
  "r", "be", "b", "i", "kf", "ko", "kt", "k", "K", "shad", "s", "u", "pbo", "p", "q", "fe",
];

const BY_LENGTH = [...TAG_NAMES].sort((a, b) => b.length - a.length);

function matchName(text: string, at: number): string {
  for (const name of BY_LENGTH) {
    if (text.startsWith(name, at)) return name;
  }
  return "";
}

const PAREN_TAGS = new Set(["t", "pos", "move", "org", "fad", "fade", "clip", "iclip"]);

/** Splits the inside of one `{...}` block (braces excluded) into tags and comments */
export function tokenizeBlock(inner: string): BlockItem[] {
  const items: BlockItem[] = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] !== "\\") {
      const next = inner.indexOf("\\", i);
      const end = next < 0 ? inner.length : next;
      items.push({ kind: "comment", raw: inner.slice(i, end) });
      i = end;
      continue;
    }
    const start = i;
    const name = matchName(inner, i + 1);
    i += 1 + name.length;
    // Arguments run to the next backslash outside parentheses: `\t(...\fs20...)` and
    // `\clip(m 0 0 l ...)` keep their insides. For paren-taking tags, stop once the
    // outer `)` closes so trailing parenthesized notes are not swallowed.
    const stopsAtClose = PAREN_TAGS.has(name);
    let depth = 0;
    while (i < inner.length) {
      const c = inner[i];
      if (c === "(") depth++;
      else if (c === ")") {
        if (depth > 0) {
          depth--;
          if (depth === 0 && stopsAtClose) { i++; break; }
        }
      } else if (c === "\\" && depth === 0) break;
      i++;
    }
    const raw = inner.slice(start, i);
    items.push({ kind: "tag", name, args: raw.slice(1 + name.length), raw });
  }
  return items;
}

/**
 * Splits event text into text and override blocks. A block runs from `{` to the first `}`
 * (libass does the same, so a stray `{` inside a block is part of it); a `{` with no `}`
 * after it is ordinary text.
 */
export function tokenizeEventText(raw: string): Piece[] {
  const pieces: Piece[] = [];
  let textStart = 0;
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== "{") { i++; continue; }
    const close = raw.indexOf("}", i + 1);
    if (close < 0) break;
    if (i > textStart) pieces.push({ kind: "text", raw: raw.slice(textStart, i) });
    pieces.push({ kind: "block", items: tokenizeBlock(raw.slice(i + 1, close)) });
    i = close + 1;
    textStart = i;
  }
  if (textStart < raw.length) pieces.push({ kind: "text", raw: raw.slice(textStart) });
  return pieces;
}

export const serializeBlock = (items: readonly BlockItem[]): string =>
  "{" + items.map(item => item.raw).join("") + "}";

export function serializePieces(pieces: readonly Piece[]): string {
  return pieces.map(piece => piece.kind === "text" ? piece.raw : serializeBlock(piece.items)).join("");
}
