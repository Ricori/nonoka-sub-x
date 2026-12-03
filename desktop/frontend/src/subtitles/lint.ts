// Checks over a document: things that will not come out the way they look in the editor, or
// that the editor keeps without understanding. Only lines that are drawn (lanes not hidden,
// with text) are checked. Fonts are checked by the caller (it needs the system's font list).

import { kFromOps } from './ass/karaokeTags.ts';
import type { InlineOp } from './ass/eventText.ts';
import type { TagToken } from './ass/tags.ts';
import { generatorOf, hasDrawingOf, outputLinesOf } from './build.ts';
import { karaokeMatches } from './karaoke.ts';
import type { StyleSheet } from './styles.ts';
import type { Lang, LaneAss, SubtitleSegment, SubtitleSource } from './types.ts';

export type LintKind =
  | "time"        // ends before it starts
  | "k-text"      // K axis written for other words
  | "k-long"      // \k syllables run past the end of the line
  | "style"       // bound to (or \r to) a style the sheet does not have
  | "off-canvas"  // \pos / \move outside the canvas
  | "raw-tag"     // tags kept as written, not understood
  | "no-fx";      // under a per-glyph effect but does not take it

export interface LintIssue {
  kind: LintKind;
  /** warn: shows wrong; info: worth knowing */
  level: "warn" | "info";
  trackId: string;
  lang: Lang;
  seg: SubtitleSegment;
  message: string;
}

const tokensOf = (ops: readonly InlineOp[] | undefined): TagToken[] =>
  (ops ?? []).flatMap(op => op.tags);

function rawTagsOf(lane: LaneAss): string[] {
  const raw = tokensOf(lane.inline).filter(token => token.k === "raw").map(token => token.raw);
  return [...new Set(raw)];
}

function pointsOf(lane: LaneAss): [number, number][] {
  const position = lane.line?.position;
  if (!position || !Array.isArray(position.v)) return [];
  const v = position.v as number[];
  return position.n === "move" ? [[v[0], v[1]], [v[2], v[3]]] : [[v[0], v[1]]];
}

const seconds = (s: number) => `${Math.round(s * 100) / 100} 秒`;

function noFxReason(lane: LaneAss | undefined): string | null {
  if (!lane || lane.noFx) return null;     // not taking it was asked for
  if (lane.inline?.some(op => op.draw !== undefined)) return "带绘图";
  if (lane.effect) return `写了 Effect「${lane.effect}」`;
  return null;
}

export function lintDocument(source: SubtitleSource, sheet: StyleSheet): LintIssue[] {
  const issues: LintIssue[] = [];
  const { x: X, y: Y } = sheet.playRes;
  for (const line of outputLinesOf(source, sheet)) {
    const generator = generatorOf(line);
    for (const seg of line.arr) {
      const text = seg[line.lang] || "";
      const lane = seg.ass?.[line.lang];
      if (!text.trim() && !hasDrawingOf(lane)) continue;
      if (lane?.comment) continue;     // a note is not drawn
      const add = (kind: LintKind, level: LintIssue["level"], message: string) =>
        issues.push({ kind, level, trackId: line.trackId, lang: line.lang, seg, message });

      if (!(seg.t1 > seg.t0)) add("time", "warn", "结束时间不晚于开始，不会显示");

      const tagged = kFromOps(text, lane?.inline, seg.t0);
      if (tagged) {
        const end = tagged.reduce((max, u) => Math.max(max, u.t1), seg.t0);
        if (end > seg.t1 + 0.01) add("k-long", "warn", `K 标签加起来比这句长 ${seconds(end - seg.t1)}，最后几个字唱不到`);
      } else if (line.lang === "ja" && seg.k?.length && !karaokeMatches(seg.k, text)) {
        add("k-text", "warn", "K 轴和文字对不上（字改过），逐字特效不用它");
      }

      const own = seg.style?.[line.lang];
      if (own && !sheet.styleMap[own]) add("style", "warn", `绑的样式「${own}」样式表里没有，按轨道样式显示`);
      for (const token of tokensOf(lane?.inline)) {
        const name = token.k === "tag" && token.n === "r" ? String(token.v ?? "").trim() : "";
        if (name && !sheet.styleMap[name]) add("style", "warn", `\\r${name}：样式表里没有这个样式，按这句的样式显示`);
      }

      if (lane) {
        if (pointsOf(lane).some(([x, y]) => x < 0 || y < 0 || x > X || y > Y)) {
          add("off-canvas", "info", `定位点在画布（${X}×${Y}）外面`);
        }
        const raw = rawTagsOf(lane);
        if (raw.length) {
          const shown = raw.slice(0, 3).join(" ") + (raw.length > 3 ? " …" : "");
          add("raw-tag", "info", `认不出的标签 ${shown}：原样写回，不能在这里改`);
        }
      }

      if (generator) {
        const reason = noFxReason(lane);
        if (reason) add("no-fx", "info", `${reason}，不套逐字特效`);
      }
    }
  }
  return issues;
}
