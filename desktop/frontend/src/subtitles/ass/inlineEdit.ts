// Formatting a stretch of a line's words: what the rich text box's toolbar does.
//
// Inline tags hold from where they are written to the end of the line (or the next tag that
// sets the same thing). So formatting [start, end) writes the new tags at `start`, takes
// tags of the same kind out of the stretch (they would cut it short), and at `end` writes
// back whatever was in force there before, so the words after it look as they did.
// Ops are immutable; every function returns new ones.

import type { InlineOp } from './eventText.ts';
import { TAGS, tag, type KnownTag, type TagToken } from './tags.ts';

/** Tags that are not a look (timing, animation, drawing): formatting leaves them alone */
const NOT_LOOK = new Set(["k", "K", "kf", "ko", "kt", "t", "p", "pbo"]);

/** What a tag sets: aliases share it (`c` and `1c`, `fr` and `frz`) */
const propOf = (name: string): string => TAGS.get(name)?.prop ?? name;

const isLook = (token: TagToken): token is KnownTag =>
  token.k === "tag" && !NOT_LOOK.has(token.n) && token.n !== "r";

/** Ops sorted by offset, empty ones dropped, ops at one offset merged in order */
export function normalizeOps(ops: readonly InlineOp[]): InlineOp[] {
  const out: InlineOp[] = [];
  for (const op of [...ops].sort((a, b) => a.at - b.at)) {
    if (!op.tags.length && op.draw === undefined) continue;
    const last = out[out.length - 1];
    if (last && last.at === op.at && last.draw === undefined) {
      out[out.length - 1] = { ...op, tags: [...last.tags, ...op.tags] };
    } else out.push(op);
  }
  return out;
}

/**
 * The tag in force for each prop just before `offset` (ops at `offset` not counted):
 * a `\r` drops everything before it. Bare tags (`\b`) count: they say "the style's".
 */
function inForce(ops: readonly InlineOp[], offset: number): Map<string, KnownTag> {
  const out = new Map<string, KnownTag>();
  for (const op of ops) {
    if (op.at >= offset) break;
    for (const token of op.tags) {
      if (token.k !== "tag") continue;
      if (token.n === "r") out.clear();
      else if (isLook(token)) out.set(propOf(token.n), token);
    }
  }
  return out;
}

/** Props an op at `offset` sets itself */
function setAt(ops: readonly InlineOp[], offset: number): Set<string> {
  const out = new Set<string>();
  for (const op of ops) {
    if (op.at !== offset) continue;
    for (const token of op.tags) if (isLook(token)) out.add(propOf(token.n));
  }
  return out;
}

/**
 * Gives [start, end) of `plain` these tags. Without a selection the caller passes the whole
 * line. Returns the new ops.
 */
export function applyRange(plain: string, ops: readonly InlineOp[], start: number, end: number,
  tokens: readonly KnownTag[]): InlineOp[] {
  const sorted = normalizeOps(ops);
  const props = new Set(tokens.map(t => propOf(t.n)));
  // What the words after the stretch had, before this change
  const before = inForce(sorted, end);
  const already = setAt(sorted, end);
  const restore: KnownTag[] = [];
  if (end < plain.length) {
    for (const t of tokens) {
      const prop = propOf(t.n);
      if (already.has(prop) || restore.some(r => propOf(r.n) === prop)) continue;
      restore.push(before.get(prop) ?? tag(t.n, null));
    }
  }
  // Tags of the same kind inside the stretch would cut it short
  const kept = sorted.map(op => (op.at >= start && op.at < end
    ? { ...op, tags: op.tags.filter(t => !(isLook(t) && props.has(propOf(t.n)))) }
    : op));
  return normalizeOps([
    ...kept.filter(op => op.at < start || (op.at === start && op.draw === undefined)),
    { at: start, tags: [...tokens] },
    ...(restore.length ? [{ at: end, tags: restore }] : []),
    ...kept.filter(op => op.at > start || (op.at === start && op.draw !== undefined)),
  ]);
}

/**
 * Takes [start, end) back to the style's look: its formatting tags go, a `\r` starts it
 * (unless nothing is in force there), and the words after it keep their look.
 */
export function clearRange(plain: string, ops: readonly InlineOp[], start: number, end: number): InlineOp[] {
  const sorted = normalizeOps(ops);
  const after = end < plain.length ? [...inForce(sorted, end).values()] : [];
  const kept = sorted.map(op => (op.at >= start && op.at < end
    ? { ...op, tags: op.tags.filter(t => !(t.k === "tag" && (t.n === "r" || isLook(t)))) }
    : op));
  const head = start > 0 && inForce(kept, start).size > 0 ? [{ at: start, tags: [tag("r", "")] }] : [];
  const restore = after.filter(t => !setAt(sorted, end).has(propOf(t.n)));
  return normalizeOps([
    ...kept.filter(op => op.at < start),
    ...head,
    ...kept.filter(op => op.at >= start && op.at < end),
    ...(restore.length ? [{ at: end, tags: restore }] : []),
    ...kept.filter(op => op.at >= end),
  ]);
}

/**
 * The look at `offset` (the tags written up to and at it), as tag name → value, with
 * aliases folded (`c` is `1c`, `fr` is `frz`). Only what the line says: the style is the rest.
 */
export function lookAt(ops: readonly InlineOp[], offset: number): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [prop, token] of inForce(normalizeOps(ops), offset + 1)) {
    if (token.v !== null) out.set(prop, token.v);
  }
  return out;
}
