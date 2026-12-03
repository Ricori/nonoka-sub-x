// The `\t` keyframes of a line, as the animation panel shows them: one row per animated tag.
//
// Only the `\t` at the head of the line (the block before the first word) are rows: they
// animate the whole line. A `\t` further in animates the words after it and is left to source
// mode. A `\t` that animates several tags shows one row per tag; changing one row's timing
// gives that tag a `\t` of its own, so the others keep theirs.

import type { InlineOp } from './eventText.ts';
import { normalizeOps } from './inlineEdit.ts';
import { TAGS, tag, type KnownTag, type TagToken, type Transform } from './tags.ts';

export interface TRow {
  /** Index of the `\t` among the head block's tags */
  tIndex: number;
  /** Index of the animated tag inside that `\t` */
  tagIndex: number;
  target: KnownTag;
  /** ms from the line's start; a `\t` without times runs over the whole line */
  t1: number;
  t2: number;
  accel: number;
  /** How many tags this `\t` animates */
  shared: number;
}

/** Tags a `\t` can animate that the panel offers (vector clips are left to source mode) */
export const ANIMATABLE: readonly string[] = [...TAGS.values()]
  .filter(def => def.animatable && def.name !== "clip" && def.name !== "iclip" && def.name !== "c")
  .map(def => def.name);

const headOf = (ops: readonly InlineOp[]): InlineOp | undefined => {
  const first = normalizeOps(ops)[0];
  return first && first.at === 0 && first.draw === undefined ? first : undefined;
};

/** The head block's `\t` rows, and how many `\t` sit further in */
export function headTransforms(ops: readonly InlineOp[] | undefined, durMs: number): { rows: TRow[]; elsewhere: number } {
  const all = normalizeOps(ops ?? []);
  const head = headOf(all);
  const rows: TRow[] = [];
  head?.tags.forEach((token, tIndex) => {
    if (token.k !== "tag" || token.n !== "t") return;
    const t = token.v as Transform;
    const targets = t.tags.filter((x): x is KnownTag => x.k === "tag");
    t.tags.forEach((target, tagIndex) => {
      if (target.k !== "tag") return;
      rows.push({
        tIndex, tagIndex, target,
        t1: t.t1 ?? 0, t2: t.t2 ?? durMs, accel: t.accel ?? 1, shared: targets.length,
      });
    });
  });
  const elsewhere = all.filter(op => op !== head)
    .reduce((n, op) => n + op.tags.filter(x => x.k === "tag" && x.n === "t").length, 0);
  return { rows, elsewhere };
}

/** The ops with the head block's tags replaced (a head block is made when there is none) */
function withHead(ops: readonly InlineOp[] | undefined, edit: (tags: TagToken[]) => TagToken[]): InlineOp[] {
  const all = normalizeOps(ops ?? []);
  const head = headOf(all);
  const tags = edit(head ? [...head.tags] : []);
  const rest = head ? all.filter(op => op !== head) : all;
  return normalizeOps(tags.length ? [{ at: 0, tags }, ...rest] : rest);
}

/** A `\t` written fresh; times are always written so the row reads back the same */
const transformTag = (t1: number, t2: number, accel: number, targets: TagToken[]): KnownTag =>
  tag("t", { t1: Math.round(t1), t2: Math.round(t2), ...(accel !== 1 ? { accel } : {}), tags: targets });

/** A row's timing changed: in place when the `\t` animates only it, else in a `\t` of its own */
export function setRowTiming(ops: readonly InlineOp[] | undefined, row: TRow, t1: number, t2: number,
  accel: number): InlineOp[] {
  return withHead(ops, tags => {
    const t = tags[row.tIndex] as KnownTag;
    const v = t.v as Transform;
    if (v.tags.length === 1) {
      tags[row.tIndex] = transformTag(t1, t2, accel, v.tags);
      return tags;
    }
    const rest = v.tags.filter((_, i) => i !== row.tagIndex);
    tags.splice(row.tIndex, 1,
      tag("t", { ...v, tags: rest }),
      transformTag(t1, t2, accel, [row.target]));
    return tags;
  });
}

/** A row's end value changed */
export function setRowValue(ops: readonly InlineOp[] | undefined, row: TRow, value: unknown): InlineOp[] {
  return withHead(ops, tags => {
    const v = (tags[row.tIndex] as KnownTag).v as Transform;
    const targets = v.tags.map((x, i) => (i === row.tagIndex ? tag(row.target.n, value) : x));
    tags[row.tIndex] = tag("t", { ...v, tags: targets });
    return tags;
  });
}

/** A row taken out; its `\t` goes when nothing is left in it */
export function removeRow(ops: readonly InlineOp[] | undefined, row: TRow): InlineOp[] {
  return withHead(ops, tags => {
    const v = (tags[row.tIndex] as KnownTag).v as Transform;
    const targets = v.tags.filter((_, i) => i !== row.tagIndex);
    if (targets.some(x => x.k === "tag")) tags[row.tIndex] = tag("t", { ...v, tags: targets });
    else tags.splice(row.tIndex, 1);
    return tags;
  });
}

/** A new row: `name` goes to `value` over the whole line */
export function addRow(ops: readonly InlineOp[] | undefined, name: string, value: unknown, durMs: number): InlineOp[] {
  return withHead(ops, tags => [...tags, transformTag(0, durMs, 1, [tag(name, value)])]);
}
