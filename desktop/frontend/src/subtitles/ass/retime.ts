// Times written inside tags (`\t`, `\move`, `\fad`, `\fade`, `\k`...) count from the start of
// their event. When the video is cut, the event's start and end move through a time map, and
// those inner times have to move with it: a tag at 2 s into an event whose first second was
// cut now fires at 1 s. Without this, animations and karaoke drift after every cut.

import { serializePieces, tokenizeEventText, type BlockItem } from "./tokenize.ts";
import { formatToken, tokenOf, type Transform } from "./tags.ts";

/** Source time → output time, in seconds; monotonic (see pieces.ts srcToOut) */
export type TimeMap = (t: number) => number;

const TIMED = new Set(["t", "move", "fad", "fade", "k", "K", "kf", "ko", "kt"]);

/**
 * Rewrites the timed tags of one event's text for `map`. `t0`/`t1` are the event's source
 * times. Tags whose times do not change keep their exact spelling; text without timed tags
 * comes back as the same string.
 */
export function retimeEventText(raw: string, t0: number, t1: number, map: TimeMap): string {
  if (!raw.includes("{")) return raw;
  const start = map(t0);
  const end = map(t1);
  /** ms after the event start → ms after the mapped start */
  const fromStart = (ms: number) => Math.round((map(t0 + ms / 1000) - start) * 1000);
  /** ms before the event end → ms before the mapped end */
  const beforeEnd = (ms: number) => Math.max(0, Math.round((end - map(t1 - ms / 1000)) * 1000));
  const centis = (cs: number) => Math.round((map(t0 + cs / 100) - start) * 100);

  let karaoke = 0;
  let changed = false;
  const retime = (item: BlockItem): BlockItem => {
    if (item.kind !== "tag" || !TIMED.has(item.name)) return item;
    const token = tokenOf(item);
    if (token.k !== "tag") return item;
    let next: unknown = token.v;
    switch (token.n) {
      case "t": {
        const v = token.v as Transform;
        if (v.t1 !== undefined && v.t2 !== undefined) {
          let a = fromStart(v.t1), b = fromStart(v.t2);
          // In libass, \t(0,0,...) means "over the whole event". If an explicit non-zero interval
          // was cut past its end so both times collapse to 0, use (-1,0) so it evaluates as done at t=0.
          if ((v.t1 !== 0 || v.t2 !== 0) && a === 0 && b === 0) { a = -1; b = 0; }
          next = { ...v, t1: a, t2: b };
        }
        break;
      }
      case "move": {
        const v = token.v as number[];
        if (v.length === 6) {
          let a = fromStart(v[4]), b = fromStart(v[5]);
          if ((v[4] !== 0 || v[5] !== 0) && a === 0 && b === 0) { a = -1; b = 0; }
          next = [...v.slice(0, 4), a, b];
        }
        break;
      }
      case "fad": {
        const [fadeIn, fadeOut] = token.v as number[];
        next = [fromStart(fadeIn), beforeEnd(fadeOut)];
        break;
      }
      case "fade": {
        const v = token.v as number[];
        next = [...v.slice(0, 3), ...v.slice(3).map(fromStart)];
        break;
      }
      case "kt": {
        const v = token.v as number;
        karaoke = v;
        next = centis(v);
        break;
      }
      default: {
        // \k \K \kf \ko: a duration; map both ends of the syllable so rounding never accumulates
        const from = karaoke;
        karaoke += token.v as number;
        next = centis(karaoke) - centis(from);
      }
    }
    if (JSON.stringify(next) === JSON.stringify(token.v)) return item;
    changed = true;
    const written = formatToken({ k: "tag", n: token.n, v: next });
    return { kind: "tag", name: token.n, args: written.slice(1 + token.n.length), raw: written };
  };

  const pieces = tokenizeEventText(raw).map(piece =>
    piece.kind === "block" ? { kind: "block" as const, items: piece.items.map(retime) } : piece);
  return changed ? serializePieces(pieces) : raw;
}
