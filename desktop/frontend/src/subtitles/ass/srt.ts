// A line's text for SRT: the bold, italic and underline its tags give become <b>, <i>, <u>;
// everything else SRT cannot say is dropped. Only what the line itself says counts: a bold
// style is not written out (SRT has no styles), and a bare `\b` or a `\r` goes back to plain.

import { HARD_SPACE, SOFT_BREAK, type InlineOp } from './eventText.ts';
import { normalizeOps } from './inlineEdit.ts';

const FLAGS = ["b", "i", "u"] as const;
type Flag = typeof FLAGS[number];

/** `\b` takes 0/1 or a weight (700 is bold); `\i` and `\u` take 0/1 */
function isOn(name: Flag, value: unknown): boolean {
  if (typeof value !== "number") return false;
  return name === "b" ? value === 1 || value >= 600 : value !== 0;
}

/** SRT text for `plain` with `inline` ops on it */
export function srtText(plain: string, inline: readonly InlineOp[] | undefined): string {
  const text = (from: number, to: number) =>
    plain.slice(from, to).replaceAll(SOFT_BREAK, " ").replaceAll(HARD_SPACE, " ");
  if (!inline?.length) return text(0, plain.length);

  const state: Record<Flag, boolean> = { b: false, i: false, u: false };
  let open: Flag[] = [];
  let out = "";
  let cursor = 0;
  const sync = () => {
    const want = FLAGS.filter(f => state[f]);
    if (want.length === open.length && want.every((f, i) => f === open[i])) return;
    // Keep the longest run of tags still wanted at the bottom of the stack open
    let keep = 0;
    while (keep < open.length && state[open[keep]] && want.includes(open[keep])) keep++;
    for (let i = open.length - 1; i >= keep; i--) out += `</${open[i]}>`;
    open = open.slice(0, keep);
    for (const f of want) if (!open.includes(f)) { out += `<${f}>`; open.push(f); }
  };

  for (const op of normalizeOps(inline)) {
    const at = Math.min(Math.max(op.at, cursor), plain.length);
    if (at > cursor) {
      sync();
      out += text(cursor, at);
      cursor = at;
    }
    for (const token of op.tags) {
      if (token.k !== "tag") continue;
      if (token.n === "r") for (const f of FLAGS) state[f] = false;
      else if ((FLAGS as readonly string[]).includes(token.n)) state[token.n as Flag] = isOn(token.n as Flag, token.v);
    }
  }
  if (cursor < plain.length) {
    sync();
    out += text(cursor, plain.length);
  }
  for (let i = open.length - 1; i >= 0; i--) out += `</${open[i]}>`;
  return out;
}
