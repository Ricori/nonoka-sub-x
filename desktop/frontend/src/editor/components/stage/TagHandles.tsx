import { withLineTag } from '../../../subtitles/ass/lineEdit';
import { tag, type Clip } from '../../../subtitles/ass/tags';
import { laneAssOf, refreshLines, writeLaneAss } from '../../lib/lineEdit';
import { beginPointDrag } from '../../lib/stageDrag';
import type { SubtitleBox } from '../../lib/stageHit';
import type { LineSlot } from '../../../subtitles/ass/eventText';

/**
 * Handles for the line tags of the selected line, on the stage: the two ends of a `\move`,
 * the `\org` cross and the four edges of a rectangular `\clip`. Each drag is one undo step.
 */

const pct = (value: number, of: number) => `${(value / of) * 100}%`;
const round = (value: number) => Math.round(value);

export function TagHandles({ box, stage, X, Y }: {
  box: SubtitleBox; stage: HTMLElement | null; X: number; Y: number;
}) {
  const seg = box.seg;
  if (!seg || !stage) return null;
  const lang = box.lang;
  const line = laneAssOf(seg, lang)?.line;
  if (!line) return null;

  /** Drag that rewrites one line tag from the lane as it was when the drag began */
  const drag = (slot: LineSlot, next: (point: { x: number; y: number }) => ReturnType<typeof tag>) =>
    (event: React.PointerEvent) => {
      const lane0 = laneAssOf(seg, lang);
      beginPointDrag(event, stage, point => {
        writeLaneAss(seg, lang, withLineTag(lane0, slot, next(point)));
        refreshLines();
      });
    };

  // Positioned cues (`seg.pos`) have no \move or \org of their own, only \clip
  const move = !seg.pos && line.position?.n === "move" ? line.position.v as number[] : null;
  const org = !seg.pos ? line.origin?.v as number[] | undefined : undefined;
  const clip = line.clip;
  const rect = clip && "rect" in (clip.v as Clip) ? (clip.v as { rect: number[] }).rect : null;

  return <>
    {(move || rect) && <svg className="tag-lines" viewBox={`0 0 ${X} ${Y}`} preserveAspectRatio="none">
      {move && <line x1={move[0]} y1={move[1]} x2={move[2]} y2={move[3]} />}
      {rect && <rect x={Math.min(rect[0], rect[2])} y={Math.min(rect[1], rect[3])}
        width={Math.abs(rect[2] - rect[0])} height={Math.abs(rect[3] - rect[1])} />}
    </svg>}

    {move && [0, 1].map(end => (
      <span key={end} className={"tag-dot" + (end ? " end" : "")}
        title={end ? "移动的终点，拖动改位置" : "移动的起点，拖动改位置"}
        style={{ left: pct(move[end * 2], X), top: pct(move[end * 2 + 1], Y) }}
        onPointerDown={drag("position", point => {
          const v = [...move];
          v[end * 2] = round(point.x);
          v[end * 2 + 1] = round(point.y);
          return tag("move", v);
        })} />
    ))}

    {org && <span className="tag-org" title="旋转中心，拖动改位置"
      style={{ left: pct(org[0], X), top: pct(org[1], Y) }}
      onPointerDown={drag("origin", point => tag("org", [round(point.x), round(point.y)]))} />}

    {rect && clip && ([
      ["l", 0], ["t", 1], ["r", 2], ["b", 3],
    ] as const).map(([side, index]) => {
      const vertical = side === "l" || side === "r";
      const x = vertical ? rect[index] : (rect[0] + rect[2]) / 2;
      const y = vertical ? (rect[1] + rect[3]) / 2 : rect[index];
      return <span key={side} className={"tag-edge " + (vertical ? "v" : "h")}
        title="拖动改遮罩的边"
        style={{ left: pct(x, X), top: pct(y, Y) }}
        onPointerDown={drag("clip", point => {
          const next = [...rect] as [number, number, number, number];
          const val = round(vertical ? point.x : point.y);
          // Prevent inverted rectangles (x1 > x2 or y1 > y2), which libass treats as empty
          if (index === 0) next[0] = Math.min(val, next[2]);
          else if (index === 2) next[2] = Math.max(val, next[0]);
          else if (index === 1) next[1] = Math.min(val, next[3]);
          else next[3] = Math.max(val, next[1]);
          return tag(clip.n, { rect: next });
        })} />;
    })}
  </>;
}
