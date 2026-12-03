import type { InlineOp } from '../../../subtitles/ass/eventText';
import {
  deletePoint, drawScale, formatDrawing, insertPoint, movePoint, nearestOnPath, parseDrawing, pointAt,
  svgPathOf, toggleCurve, type Path, type PointRef, type Pt,
} from '../../../subtitles/ass/drawing';
import { alignOf, positionAt } from '../../../subtitles/ass/layoutRich';
import { withLineTag } from '../../../subtitles/ass/lineEdit';
import { resolveRuns, runAt } from '../../../subtitles/ass/resolve';
import { tag, type Clip } from '../../../subtitles/ass/tags';
import { getStyleSheet } from '../../ass';
import { pushHistory } from '../../lib/history';
import { laneAssOf, refreshLines, writeLaneAss } from '../../lib/lineEdit';
import { beginPointDrag } from '../../lib/stageDrag';
import type { SubtitleBox } from '../../lib/stageHit';
import type { LaneAss } from '../../../subtitles/types';

/**
 * Points and Bézier handles of the selected line's vector clip and drawings, on the stage.
 * Drag a point to move it (an anchor takes its handles along), double-click an edge to add a
 * point there, Alt+click a point to remove it, Ctrl+double-click an edge to make it a curve
 * or a straight line. Each change is one undo step.
 *
 * A drawing is edited where libass draws it: placed by `\an7` and `\pos` (or a `\move`'s
 * start), at the head of the line, scaled by its `\fscx` `\fscy`. A drawing placed otherwise,
 * or turned or sheared, is shown but not edited.
 */

interface Editable {
  key: string;
  kind: "clip" | "draw";
  path: Path;
  /** Path coordinates → PlayRes */
  map(p: Pt): Pt;
  unmap(p: Pt): Pt;
  /** Writes the path back into the lane as it was when the edit began */
  write(lane: LaneAss | undefined, path: Path): LaneAss;
  /** Why it is only shown, when it is */
  readOnly?: string;
}

const pct = (value: number, of: number) => `${(value / of) * 100}%`;

function editablesOf(box: SubtitleBox, lane: LaneAss | undefined): Editable[] {
  const out: Editable[] = [];
  const clip = lane?.line?.clip;
  if (clip && !("rect" in (clip.v as Clip))) {
    const v = clip.v as { scale?: number; path: string };
    const path = parseDrawing(v.path);
    const k = drawScale(v.scale);
    if (path) out.push({
      key: "clip", kind: "clip", path,
      map: p => ({ x: p.x / k, y: p.y / k }),
      unmap: p => ({ x: p.x * k, y: p.y * k }),
      write: (lane0, next) => withLineTag(lane0, "clip", tag(clip.n, { ...v, path: formatDrawing(next) })),
    });
  }

  if (box.seg?.pos) return out;
  const sheet = getStyleSheet();
  const style = sheet.styleMap[box.styleName];
  const ops = lane?.inline ?? [];
  const plain = box.seg?.[box.lang] ?? "";
  ops.forEach((op, index) => {
    if (op.draw === undefined || !style) return;
    const path = parseDrawing(op.draw);
    if (!path) return;
    const pTag = [...op.tags].reverse().find(t => t.k === "tag" && t.n === "p");
    const k = drawScale(pTag && pTag.k === "tag" ? Number(pTag.v) : 1);
    const runs = resolveRuns(plain, ops, style, sheet, {}).runs;
    const st = runAt(runs, op.at).style;
    const where = positionAt(lane?.line, { atMs: 0 });
    const sx = st.scx / 100 / k, sy = st.scy / 100 / k;
    const reason = !where || alignOf(lane?.line, style) !== 7 ? "只有用 \\an7 加 \\pos 定位的绘图能在画面上改"
      : op.at !== 0 || index !== ops.findIndex(o => o.draw !== undefined) ? "只有句首的绘图能在画面上改"
        : st.frz || st.frx || st.fry || st.fax || st.fay ? "转过或斜切过的绘图只能看"
          : op.tags.some(t => t.k === "tag" && t.n === "pbo") ? "带 \\pbo 的绘图只能看"
            : !(sx && sy) ? "缩放为 0 的绘图只能看" : undefined;
    const origin = where ?? { x: 0, y: 0 };
    out.push({
      key: "draw" + index, kind: "draw", path,
      map: p => ({ x: origin.x + p.x * sx, y: origin.y + p.y * sy }),
      unmap: p => ({ x: sx ? (p.x - origin.x) / sx : 0, y: sy ? (p.y - origin.y) / sy : 0 }),
      write: (lane0, next) => ({
        ...lane0,
        inline: (lane0?.inline ?? []).map((o: InlineOp, i) => (i === index ? { ...o, draw: formatDrawing(next) } : o)),
      }),
      readOnly: reason,
    });
  });
  return out;
}

/** Every point of a path, with the anchor a handle belongs to */
function pointsOf(path: Path): { ref: PointRef; anchor?: Pt }[] {
  const out: { ref: PointRef; anchor?: Pt }[] = [];
  path.forEach((contour, c) => {
    out.push({ ref: { c, at: "start" } });
    contour.segs.forEach((seg, s) => {
      if (seg.k === "b") {
        out.push({ ref: { c, s, at: "c1" }, anchor: s === 0 ? contour.start : contour.segs[s - 1].to });
        out.push({ ref: { c, s, at: "c2" }, anchor: seg.to });
      }
      out.push({ ref: { c, s, at: "to" } });
    });
  });
  return out;
}

export function PathEditor({ box, stage, X, Y }: {
  box: SubtitleBox; stage: HTMLElement | null; X: number; Y: number;
}) {
  const seg = box.seg;
  if (!seg || !stage) return null;
  const lang = box.lang;
  const lane = laneAssOf(seg, lang);
  const items = editablesOf(box, lane);
  if (!items.length) return null;

  const commit = (item: Editable, next: Path | null) => {
    if (!next) return;
    writeLaneAss(seg, lang, item.write(laneAssOf(seg, lang), next));
    refreshLines();
  };
  const toPlayRes = (event: { clientX: number; clientY: number }): Pt => {
    const rect = stage.getBoundingClientRect();
    return { x: ((event.clientX - rect.left) / rect.width) * X, y: ((event.clientY - rect.top) / rect.height) * Y };
  };

  return <>
    <svg className="path-lines" viewBox={`0 0 ${X} ${Y}`} preserveAspectRatio="none">
      {items.map(item => {
        const d = svgPathOf(item.path, item.map);
        return <g key={item.key} className={item.kind + (item.readOnly ? " ro" : "")}>
          <path className="path-shape" d={d} />
          {!item.readOnly && <path className="path-hit" d={d}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => event.stopPropagation()}
            onDoubleClick={event => {
              event.stopPropagation();
              event.preventDefault();
              const hit = nearestOnPath(item.path, item.unmap(toPlayRes(event)));
              if (!hit) return;
              pushHistory();
              commit(item, event.ctrlKey || event.metaKey
                ? toggleCurve(item.path, hit.c, hit.s)
                : insertPoint(item.path, hit.c, hit.s, hit.t));
            }}>
            <title>双击加点；Ctrl+双击切换直线/曲线</title>
          </path>}
          {!item.readOnly && pointsOf(item.path).filter(p => p.anchor).map(({ ref, anchor }) => {
            const a = item.map(anchor!), h = item.map(pointAt(item.path, ref));
            return <line key={JSON.stringify(ref)} className="path-arm" x1={a.x} y1={a.y} x2={h.x} y2={h.y} />;
          })}
        </g>;
      })}
    </svg>
    {items.filter(item => !item.readOnly).flatMap(item => pointsOf(item.path).map(({ ref, anchor }) => {
      const at = item.map(pointAt(item.path, ref));
      const handle = !!anchor;
      return <span key={item.key + JSON.stringify(ref)}
        className={"path-pt " + item.kind + (handle ? " handle" : "")}
        title={handle ? "曲线的控制点，拖动改弯曲" : "拖动改形状；Alt+点删掉这个点"}
        style={{ left: pct(at.x, X), top: pct(at.y, Y) }}
        onClick={event => event.stopPropagation()}
        onDoubleClick={event => event.stopPropagation()}
        onPointerDown={event => {
          if (event.altKey && !handle) {
            event.stopPropagation();
            event.preventDefault();
            const next = deletePoint(item.path, ref);
            if (!next) return;
            pushHistory();
            commit(item, next);
            return;
          }
          const lane0 = laneAssOf(seg, lang);
          const path0 = item.path;
          beginPointDrag(event, stage, point => {
            writeLaneAss(seg, lang, item.write(lane0, movePoint(path0, ref, item.unmap(point))));
            refreshLines();
          });
        }} />;
    }))}
    {items.filter(item => item.readOnly).slice(0, 1).map(item => (
      <div key="ro" className="stage-note path-note">{item.readOnly}</div>
    ))}
  </>;
}
