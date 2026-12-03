// Event text ⇄ { plain text, line tags, inline tag ops }.
//
// The editor keeps a line's words as plain text (search, LLM, SRT and the K axis all read
// it unchanged) and its tags beside it: tags that act on the whole event in `line`, every
// other `{...}` block as an op pinned to a character offset in the plain text.
//
// Plain text maps the three escapes to characters: `\N` → "\n", `\n` → U+2028,
// `\h` → U+00A0. Drawing commands (text after `\p1`) are not words and ride on their op.

import { tokenizeEventText } from "./tokenize.ts";
import { formatToken, TAGS, tokenOf, type KnownTag, type TagToken } from "./tags.ts";

/** One tag per slot; which of several written tags lands here follows libass (TagDef.wins) */
export interface LineTags {
  /** `\an` or `\a` */
  align?: KnownTag;
  /** `\pos` or `\move` */
  position?: KnownTag;
  /** `\org` */
  origin?: KnownTag;
  /** `\fad` or `\fade` */
  fade?: KnownTag;
  /** `\clip` or `\iclip` */
  clip?: KnownTag;
  /** `\q` */
  wrap?: KnownTag;
}

export type LineSlot = keyof LineTags;

/** Order the line tags are written in, at the head of the first block */
export const LINE_SLOTS: readonly LineSlot[] = ["align", "position", "origin", "fade", "clip", "wrap"];

export interface InlineOp {
  /** UTF-16 offset in the plain text the block sits before */
  at: number;
  tags: TagToken[];
  /** Drawing commands written right after this block while `\p` is on */
  draw?: string;
}

export interface EventText {
  plain: string;
  line: LineTags;
  inline: InlineOp[];
}

export const SOFT_BREAK = " ";
export const HARD_SPACE = " ";
/** Written after a typed backslash so `\` + `N` in the words does not become a line break */
const WORD_JOINER = "⁠";

export function unescapeText(raw: string): string {
  return raw.replace(/\\([Nnh])/g, (_, c: string) => (c === "N" ? "\n" : c === "n" ? SOFT_BREAK : HARD_SPACE));
}

export function escapeText(plain: string): string {
  let out = "";
  for (let i = 0; i < plain.length; i++) {
    const c = plain[i];
    if (c === "\n") out += "\\N";
    else if (c === SOFT_BREAK) out += "\\n";
    else if (c === HARD_SPACE) out += "\\h";
    else if (c === "\r") continue;
    // A `{` in the words would open a block; libass has no escape for it
    else if (c === "{") out += "(";
    else if (c === "\\" && /[Nnh]/.test(plain[i + 1] ?? "")) out += "\\" + WORD_JOINER;
    else out += c;
  }
  return out;
}

export function parseEventText(raw: string): EventText {
  const line: LineTags = {};
  const ops: InlineOp[] = [];
  let plain = "";
  let drawing = false;
  let last: InlineOp | null = null;
  for (const piece of tokenizeEventText(raw)) {
    if (piece.kind === "text") {
      // `\p` only changes inside a block, so drawing text always follows the block that started it
      if (drawing && last) last.draw = (last.draw ?? "") + piece.raw;
      else plain += unescapeText(piece.raw);
      continue;
    }
    const op: InlineOp = { at: plain.length, tags: [] };
    for (const item of piece.items) {
      const token = tokenOf(item);
      if (token.k === "tag") {
        const definition = TAGS.get(token.n);
        if (definition?.scope === "line") {
          const slot = definition.prop as LineSlot;
          if (definition.wins === "last" || !line[slot]) line[slot] = token;
          continue;
        }
        if (token.n === "p") drawing = (token.v as number) > 0;
      }
      op.tags.push(token);
    }
    ops.push(op);
    last = op;
  }
  return { plain, line, inline: ops.filter(op => op.tags.length > 0 || op.draw !== undefined) };
}

/**
 * Writes the event text back. Line tags open the first block; ops sharing an offset share a
 * block. The result renders like the text it was parsed from; it is the same text only
 * when that text already had this layout (untouched events are written from their raw line).
 */
export function serializeEventText(event: EventText): string {
  const { plain } = event;
  const ops = [...event.inline].sort((a, b) => a.at - b.at);
  let out = "";
  let cursor = 0;
  let pending = LINE_SLOTS.map(slot => event.line[slot]).filter(t => t !== undefined).map(formatToken).join("");
  let open = pending !== "";
  const flush = () => {
    if (open) out += "{" + pending + "}";
    pending = "";
    open = false;
  };
  for (const op of ops) {
    const at = Math.min(Math.max(op.at, cursor), plain.length);
    if (at > cursor) {
      flush();
      out += escapeText(plain.slice(cursor, at));
      cursor = at;
    }
    pending += op.tags.map(formatToken).join("");
    open = true;
    if (op.draw !== undefined) {
      flush();
      out += op.draw;
    }
  }
  flush();
  return out + escapeText(plain.slice(cursor));
}

/** The words of an event, tags and drawings dropped */
export const plainOf = (raw: string): string => parseEventText(raw).plain;
