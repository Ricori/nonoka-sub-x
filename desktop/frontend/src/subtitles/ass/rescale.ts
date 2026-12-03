// Resampling a script to another PlayRes so that it looks the same in libass (our preview and
// the ffmpeg burn-in), which draws glyphs with square pixels whatever the PlayRes aspect.
//
// Positions, clips and side margins are scaled by their own axis. Everything sized like text
// (font sizes, spacing, borders, shadows, blur, drawings) is scaled by the height, the way
// libass scales it with PlayResY; `\fscx` and ScaleX stay. This differs from Aegisub's stretch
// mode, which assumes VSFilter's stretching of glyphs when the aspect ratio changes.
//
// Raw tags (ones we keep verbatim) cannot be read, so they are left as they are.

import type { LaneAss } from "../types.ts";
import type { InlineOp, LineTags } from "./eventText.ts";
import { serializePieces, tokenizeEventText, type BlockItem } from "./tokenize.ts";
import {
  formatNum, formatToken, tag, tokenOf, type Clip, type FontSize, type KnownTag, type TagToken, type Transform,
} from "./tags.ts";

export interface Resample {
  /** new PlayResX / old */
  x: number;
  /** new PlayResY / old */
  y: number;
  /** Whether borders/shadows/blur scale with PlayResY (ScaledBorderAndShadow !== "no") */
  scaledBorders?: boolean;
}

export const resampleOf = (from: { x: number; y: number }, to: { x: number; y: number },
  scaledBorders = true): Resample => ({ x: to.x / from.x, y: to.y / from.y, scaledBorders });

const round = (value: number) => Number(formatNum(value));

/** Every number in drawing commands, scaled in (x, y) pairs; the spelling otherwise kept */
export function rescalePath(path: string, sx: number, sy: number): string {
  let i = 0;
  return path.replace(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g,
    n => formatNum(Number(n) * (i++ % 2 === 0 ? sx : sy)));
}

const byYText = new Set(["fsp", "pbo"]);
const byYBorder = new Set(["bord", "xbord", "ybord", "shad", "xshad", "yshad", "blur"]);

/** One tag at the new resolution; the same token when nothing in it changes */
export function rescaleToken(token: TagToken, s: Resample): TagToken {
  if (token.k !== "tag" || token.v === null || token.v === undefined) return token;
  const v = token.v;
  let next: unknown = v;
  if (byYText.has(token.n) || (s.scaledBorders !== false && byYBorder.has(token.n))) next = round((v as number) * s.y);
  else switch (token.n) {
    case "fs": {
      const size = v as FontSize;
      next = typeof size === "number" ? round(size * s.y)
        : size && typeof size === "object" ? { rel: round(size.rel * s.y) } : size;
      break;
    }
    case "pos":
    case "org":
    case "move": {
      const list = v as number[];
      next = list.map((n, i) => (i >= 4 ? n : round(n * (i % 2 === 0 ? s.x : s.y))));
      break;
    }
    case "clip":
    case "iclip": {
      const clip = v as Clip;
      next = "rect" in clip
        ? { rect: clip.rect.map((n, i) => round(n * (i % 2 === 0 ? s.x : s.y))) }
        : { ...clip, path: rescalePath(clip.path, s.x, s.y) };
      break;
    }
    case "t": {
      const t = v as Transform;
      const tags = t.tags.map(inner => rescaleToken(inner, s));
      if (tags.some((inner, i) => inner !== t.tags[i])) next = { ...t, tags };
      break;
    }
  }
  return JSON.stringify(next) === JSON.stringify(v) ? token : tag(token.n, next);
}

function rescaleLine(line: LineTags, s: Resample): LineTags {
  const out: LineTags = { ...line };
  for (const slot of ["position", "origin", "clip"] as const) {
    const token = line[slot];
    if (token) out[slot] = rescaleToken(token, s) as KnownTag;
  }
  return out;
}

const rescaleOp = (op: InlineOp, s: Resample): InlineOp => ({
  ...op,
  tags: op.tags.map(token => rescaleToken(token, s)),
  ...(op.draw !== undefined ? { draw: rescalePath(op.draw, s.y, s.y) } : {}),
});

/** A lane's tags and margins at the new resolution (a new object, as lanes always are) */
export function rescaleLane(lane: LaneAss, s: Resample): LaneAss {
  const out: LaneAss = { ...lane };
  if (lane.line) out.line = rescaleLine(lane.line, s);
  if (lane.inline) out.inline = lane.inline.map(op => rescaleOp(op, s));
  if (lane.margin) {
    const [l, r, v] = lane.margin;
    out.margin = [Math.round(l * s.x), Math.round(r * s.x), Math.round(v * s.y)];
  }
  return out;
}

/**
 * Rescales raw ASS event text in place (for passthrough Dialogue lines when PlayRes changes).
 * Unchanged tags keep their exact spelling; drawing commands inside `\p1..` scale by height.
 */
export function rescaleEventText(raw: string, s: Resample): string {
  if (!raw.includes("{")) return raw;
  let changed = false;
  let drawing = false;
  const pieces = tokenizeEventText(raw).map(piece => {
    if (piece.kind === "text") {
      if (!drawing) return piece;
      const next = rescalePath(piece.raw, s.y, s.y);
      if (next !== piece.raw) changed = true;
      return next === piece.raw ? piece : { ...piece, raw: next };
    }
    const items: BlockItem[] = piece.items.map(item => {
      if (item.kind !== "tag") return item;
      const token = tokenOf(item);
      if (token.k === "tag" && token.n === "p") drawing = Number(token.v) > 0;
      const next = rescaleToken(token, s);
      if (next === token) return item;
      changed = true;
      const written = formatToken(next);
      return { kind: "tag", name: item.name, args: written.slice(1 + item.name.length), raw: written };
    });
    return { kind: "block" as const, items };
  });
  return changed ? serializePieces(pieces) : raw;
}
