// ASS drawing commands (`\p` drawings and vector `\clip`): parse, write back, edit.
//
// What the path editor understands is `m` / `n` (start a contour), `l` (lines) and `b` (cubic
// Béziers). Splines (`s`, `p`, `c`) are not: such a path parses to null and is shown, not
// edited. libass closes every contour, so a contour is a closed shape whatever is written.
// Coordinates are as written; `\p2`, `\clip(2, ...)` etc. divide them by 2^(scale-1), which
// the caller applies (`drawScale`).

import { formatNum } from './tags.ts';

export interface Pt { x: number; y: number }

export type PathSeg = { k: "l"; to: Pt } | { k: "b"; c1: Pt; c2: Pt; to: Pt };

export interface Contour {
  /** `m` closes the contour before it; `n` does not (libass closes it anyway) */
  move: "m" | "n";
  start: Pt;
  segs: PathSeg[];
}

export type Path = Contour[];

/** The factor coordinates are divided by at a drawing/clip scale (`\p2` → 2) */
export const drawScale = (scale: number | undefined): number => 2 ** Math.max(0, (scale ?? 1) - 1);

/** The path a drawing string describes, or null when it uses commands the editor cannot edit */
export function parseDrawing(text: string): Path | null {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const path: Path = [];
  let cmd = "";
  let i = 0;
  const num = (): number | null => {
    if (i >= tokens.length) return null;
    const v = Number(tokens[i]);
    if (!Number.isFinite(v)) return null;
    i++;
    return v;
  };
  const pt = (): Pt | null => {
    const x = num();
    if (x === null) return null;
    const y = num();
    return y === null ? null : { x, y };
  };
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[a-z]$/i.test(t)) {
      cmd = t.toLowerCase();
      i++;
      if (!"mnlb".includes(cmd)) return null;
      if (cmd === "m" || cmd === "n") {
        const p = pt();
        if (!p) return null;
        path.push({ move: cmd as "m" | "n", start: p, segs: [] });
      }
      continue;
    }
    const contour = path[path.length - 1];
    if (!contour) return null;
    if (cmd === "l") {
      const p = pt();
      if (!p) return null;
      contour.segs.push({ k: "l", to: p });
    } else if (cmd === "b") {
      const c1 = pt(), c2 = pt(), to = pt();
      if (!c1 || !c2 || !to) return null;
      contour.segs.push({ k: "b", c1, c2, to });
    } else if (cmd === "m" || cmd === "n") {
      // More points after `m x y` are lines in practice (VSFilter reads them so)
      const p = pt();
      if (!p) return null;
      contour.segs.push({ k: "l", to: p });
    } else return null;
  }
  return path.length ? path : null;
}

const n2 = (v: number) => formatNum(Math.round(v * 100) / 100);
const fp = (p: Pt) => `${n2(p.x)} ${n2(p.y)}`;

/** Drawing commands for a path: consecutive segments of one kind share their command letter */
export function formatDrawing(path: Path): string {
  const out: string[] = [];
  for (const contour of path) {
    out.push(`${contour.move} ${fp(contour.start)}`);
    let last = "";
    for (const seg of contour.segs) {
      const body = seg.k === "l" ? fp(seg.to) : `${fp(seg.c1)} ${fp(seg.c2)} ${fp(seg.to)}`;
      out.push(seg.k === last ? body : `${seg.k} ${body}`);
      last = seg.k;
    }
  }
  return out.join(" ");
}

/** Where a point of the path is: a contour's start, a segment's end or one of its handles */
export type PointRef =
  | { c: number; at: "start" }
  | { c: number; s: number; at: "to" | "c1" | "c2" };

export function pointAt(path: Path, ref: PointRef): Pt {
  const contour = path[ref.c];
  if (ref.at === "start") return contour.start;
  const seg = contour.segs[ref.s];
  return seg.k === "b" ? seg[ref.at] : seg.to;
}

const clone = (path: Path): Path => path.map(c => ({
  ...c, start: { ...c.start },
  segs: c.segs.map(s => (s.k === "l" ? { k: "l", to: { ...s.to } } : { k: "b", c1: { ...s.c1 }, c2: { ...s.c2 }, to: { ...s.to } })),
}));

const add = (p: Pt, dx: number, dy: number): Pt => ({ x: p.x + dx, y: p.y + dy });

/**
 * The path with one point moved to `to`. An anchor (a start or a segment end) takes the
 * handles that touch it along, so the curves around it keep their shape.
 */
export function movePoint(path: Path, ref: PointRef, to: Pt): Path {
  const out = clone(path);
  const contour = out[ref.c];
  const from = pointAt(out, ref);
  const dx = to.x - from.x, dy = to.y - from.y;
  if (ref.at === "c1" || ref.at === "c2") {
    const seg = contour.segs[ref.s];
    if (seg.k === "b") seg[ref.at] = { ...to };
    return out;
  }
  // The anchor, the handle before it (c2 of its segment) and the one after (c1 of the next)
  const before = ref.at === "start" ? contour.segs[contour.segs.length - 1] : contour.segs[ref.s];
  const afterIndex = ref.at === "start" ? 0 : ref.s + 1;
  const after = contour.segs[afterIndex];
  if (ref.at === "start") {
    contour.start = { ...to };
  } else {
    contour.segs[ref.s].to = { ...to };
  }
  if (before?.k === "b" && ref.at !== "start") before.c2 = add(before.c2, dx, dy);
  if (after?.k === "b") after.c1 = add(after.c1, dx, dy);
  return out;
}

/** Point on a segment at t (0..1), starting from `from` */
function segPoint(from: Pt, seg: PathSeg, t: number): Pt {
  if (seg.k === "l") return { x: from.x + (seg.to.x - from.x) * t, y: from.y + (seg.to.y - from.y) * t };
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return {
    x: a * from.x + b * seg.c1.x + c * seg.c2.x + d * seg.to.x,
    y: a * from.y + b * seg.c1.y + c * seg.c2.y + d * seg.to.y,
  };
}

const lerp = (a: Pt, b: Pt, t: number): Pt => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Where a segment starts */
const fromOf = (contour: Contour, s: number): Pt => (s === 0 ? contour.start : contour.segs[s - 1].to);

/**
 * The nearest point of the path to `p`: which segment, and where along it (t). The closing
 * edge (last point back to the start) is not a segment and is not offered.
 */
export function nearestOnPath(path: Path, p: Pt): { c: number; s: number; t: number; d: number } | null {
  let best: { c: number; s: number; t: number; d: number } | null = null;
  path.forEach((contour, c) => contour.segs.forEach((seg, s) => {
    const from = fromOf(contour, s);
    for (let i = 0; i <= 40; i++) {
      const t = i / 40;
      const q = segPoint(from, seg, t);
      const d = Math.hypot(q.x - p.x, q.y - p.y);
      if (!best || d < best.d) best = { c, s, t, d };
    }
  }));
  return best;
}

/** A new anchor on segment `s` of contour `c` at t; a Bézier is split so the curve keeps its shape */
export function insertPoint(path: Path, c: number, s: number, t: number): Path {
  const out = clone(path);
  const contour = out[c];
  const seg = contour.segs[s];
  const from = fromOf(contour, s);
  if (seg.k === "l") {
    contour.segs.splice(s, 0, { k: "l", to: segPoint(from, seg, t) });
    return out;
  }
  // de Casteljau
  const p01 = lerp(from, seg.c1, t), p12 = lerp(seg.c1, seg.c2, t), p23 = lerp(seg.c2, seg.to, t);
  const p012 = lerp(p01, p12, t), p123 = lerp(p12, p23, t);
  const mid = lerp(p012, p123, t);
  contour.segs.splice(s, 1,
    { k: "b", c1: p01, c2: p012, to: mid },
    { k: "b", c1: p123, c2: p23, to: { ...seg.to } });
  return out;
}

/**
 * The path without an anchor. A contour left with fewer than three points goes; the last
 * contour is kept (an empty path is not a drawing), so null when nothing would be left.
 */
export function deletePoint(path: Path, ref: PointRef): Path | null {
  if (ref.at === "c1" || ref.at === "c2") return path;
  const out = clone(path);
  const contour = out[ref.c];
  if (ref.at === "start") {
    const first = contour.segs.shift();
    if (first) contour.start = { ...first.to };
  } else contour.segs.splice(ref.s, 1);
  if (contour.segs.length < 2) out.splice(ref.c, 1);
  return out.length ? out : null;
}

/** A Bézier made a straight line, or a line made a Bézier (handles at its thirds) */
export function toggleCurve(path: Path, c: number, s: number): Path {
  const out = clone(path);
  const contour = out[c];
  const seg = contour.segs[s];
  const from = fromOf(contour, s);
  contour.segs[s] = seg.k === "b"
    ? { k: "l", to: seg.to }
    : { k: "b", c1: lerp(from, seg.to, 1 / 3), c2: lerp(from, seg.to, 2 / 3), to: seg.to };
  return out;
}

/** SVG path data for a path, coordinates mapped by `map` */
export function svgPathOf(path: Path, map: (p: Pt) => Pt): string {
  const f = (p: Pt) => { const q = map(p); return `${q.x} ${q.y}`; };
  return path.map(contour => `M ${f(contour.start)} ` + contour.segs.map(seg =>
    seg.k === "l" ? `L ${f(seg.to)}` : `C ${f(seg.c1)} ${f(seg.c2)} ${f(seg.to)}`).join(" ") + " Z").join(" ");
}

/** A rectangle as a drawing (for turning a rectangular clip into a path) */
export const rectPath = (l: number, t: number, r: number, b: number): Path => [{
  move: "m", start: { x: l, y: t },
  segs: [{ k: "l", to: { x: r, y: t } }, { k: "l", to: { x: r, y: b } }, { k: "l", to: { x: l, y: b } }],
}];
