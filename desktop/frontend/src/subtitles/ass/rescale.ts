// Resampling a script to another PlayRes (Aegisub's "Resample resolution", stretch mode).
//
// Everything written in PlayRes pixels is scaled: positions, clips and margins by their own
// axis; font sizes, borders, shadows and blur by the height (libass scales them with PlayResY);
// spacing by the width. When the aspect ratio changes, `\fscx` (and the style's ScaleX) take
// the difference, so text stretches with the canvas the way its positions do. Drawings are
// scaled like text: by the height, the aspect change coming through `\fscx`.
//
// Raw tags (ones we keep verbatim) cannot be read, so they are left as they are.

import type { LaneAss } from "../types.ts";
import type { InlineOp, LineTags } from "./eventText.ts";
import { formatNum, tag, type Clip, type FontSize, type KnownTag, type TagToken, type Transform } from "./tags.ts";

export interface Resample {
  /** new PlayResX / old */
  x: number;
  /** new PlayResY / old */
  y: number;
}

export const resampleOf = (from: { x: number; y: number }, to: { x: number; y: number }): Resample =>
  ({ x: to.x / from.x, y: to.y / from.y });

/** The horizontal stretch an aspect change adds to `\fscx` / ScaleX (1 when the shape is kept) */
export const aspectOf = (s: Resample): number => (Math.abs(s.x / s.y - 1) < 1e-6 ? 1 : s.x / s.y);

const round = (value: number) => Number(formatNum(value));

/** Every number in drawing commands, scaled in (x, y) pairs; the spelling otherwise kept */
export function rescalePath(path: string, sx: number, sy: number): string {
  let i = 0;
  return path.replace(/[+-]?(?:\d+\.?\d*|\.\d+)/g, n => formatNum(Number(n) * (i++ % 2 === 0 ? sx : sy)));
}

const byX = new Set(["fsp", "xbord", "xshad"]);
const byY = new Set(["bord", "ybord", "shad", "yshad", "blur", "pbo"]);

/** One tag at the new resolution; the same token when nothing in it changes */
export function rescaleToken(token: TagToken, s: Resample): TagToken {
  if (token.k !== "tag" || token.v === null || token.v === undefined) return token;
  const v = token.v;
  let next: unknown = v;
  if (byX.has(token.n)) next = round((v as number) * s.x);
  else if (byY.has(token.n)) next = round((v as number) * s.y);
  else switch (token.n) {
    case "fs": {
      const size = v as FontSize;
      next = typeof size === "number" ? round(size * s.y)
        : size && typeof size === "object" ? { rel: round(size.rel * s.y) } : size;
      break;
    }
    case "fscx":
      next = round((v as number) * aspectOf(s));
      break;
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
