// Fonts a line asks for by itself, beyond its style's: `\fn` names and the fonts of the styles
// `\rName` switches to. The renderer has to have them loaded, and metrics have to measure them.

import type { AssStyle } from '../types.ts';
import type { InlineOp } from './eventText.ts';

type StyleMap = Readonly<Record<string, AssStyle>>;

const BLOCK = /\{([^}]*)\}/g;
const FN = /\\fn([^\\}]*)/g;
const RESET = /\\r([^\\})]*)/g;

function add(out: Set<string>, name: string | undefined) {
  const font = name?.trim();
  if (font) out.add(font);
}

/** From raw event text (lines kept only in the file are never parsed) */
export function fontsInEventText(raw: string, styles: StyleMap, out = new Set<string>()): Set<string> {
  if (!raw.includes("\\")) return out;
  for (const block of raw.matchAll(BLOCK)) {
    const body = block[1];
    for (const m of body.matchAll(FN)) add(out, m[1]);
    for (const m of body.matchAll(RESET)) add(out, styles[m[1].trim()]?.font);
  }
  return out;
}

/** From a lane's parsed inline tags */
export function fontsInOps(ops: readonly InlineOp[] | undefined, styles: StyleMap,
  out = new Set<string>()): Set<string> {
  for (const op of ops ?? []) {
    for (const token of op.tags) {
      if (token.k !== "tag") continue;
      if (token.n === "fn" && token.v) add(out, String(token.v));
      else if (token.n === "r" && token.v) add(out, styles[String(token.v).trim()]?.font);
    }
  }
  return out;
}
