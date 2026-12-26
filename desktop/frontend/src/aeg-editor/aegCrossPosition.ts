import { updateAssEvent, type SharedAssEvent, type SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import { replaceAssTextPosition } from "../subtitles/assTextProjection.ts";
import type { AegPlayRes } from "./aegVideoLayout.ts";
import { aegFrameIndexAtTime } from "./aegVideoTransport.ts";

export interface AegCrossPositionOptions {
  playRes: AegPlayRes;
  displayWidth: number;
  beforeCommit?: () => void;
}

interface OverrideBlock {
  open: number;
  close: number;
  override: boolean;
}

interface OverrideTag {
  name: string;
  value: string;
  start: number;
  end: number;
  blockOpen: number;
}

interface Point { x: number; y: number; }
interface Move { start: Point; end: Point; startMs: number; endMs: number; }

const floatPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function overrideBlocks(text: string): OverrideBlock[] {
  const blocks: OverrideBlock[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("{", cursor);
    if (open < 0) break;
    const close = text.indexOf("}", open + 1);
    if (close < 0) break;
    const body = text.slice(open + 1, close);
    blocks.push({ open, close, override: body.length === 0 || body.includes("\\") });
    cursor = close + 1;
  }
  return blocks;
}

function topLevelTags(text: string, blocks = overrideBlocks(text)): OverrideTag[] {
  const tags: OverrideTag[] = [];
  for (const block of blocks) {
    if (!block.override) continue;
    const body = text.slice(block.open + 1, block.close);
    for (let start = 0; start < body.length;) {
      const slash = body.indexOf("\\", start);
      if (slash < 0) break;
      let depth = 0;
      let end = body.length;
      for (let index = slash + 1; index < body.length; index++) {
        if (body[index] === "(") depth++;
        else if (body[index] === ")" && depth > 0) depth--;
        else if (body[index] === "\\" && depth === 0) {
          end = index;
          break;
        }
      }
      const source = body.slice(slash, end);
      const name = /^\\(move|pos|org|an|a)(?=[\s(+.-\d]|$)/.exec(source)?.[1];
      if (name) {
        tags.push({
          name,
          value: source.slice(name.length + 1),
          start: block.open + 1 + slash,
          end: block.open + 1 + end,
          blockOpen: block.open,
        });
      }
      start = Math.max(end, slash + 1);
    }
  }
  return tags;
}

function parameterBlock(value: string): { values: string[]; suffix: string } | null {
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("(")) return null;
  let depth = 0;
  let close = -1;
  for (let index = 0; index < trimmed.length; index++) {
    if (trimmed[index] === "(") depth++;
    else if (trimmed[index] === ")" && --depth === 0) { close = index; break; }
  }
  if (close < 0) return null;
  return {
    values: trimmed.slice(1, close).split(",").map(parameter => parameter.trim()),
    suffix: trimmed.slice(close + 1),
  };
}

function parameters(value: string, requireExact = false): string[] | null {
  const parsed = parameterBlock(value);
  if (!parsed || (requireExact && parsed.suffix.trim() !== "")) return null;
  return parsed.values;
}

function numberValue(value: string | undefined): number | null {
  if (value === undefined || !floatPattern.test(value)) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function parsePoint(value: string): Point | null {
  const values = parameters(value);
  if (!values || values.length < 2) return null;
  const x = numberValue(values[0]);
  const y = numberValue(values[1]);
  return x === null || y === null ? null : { x: Math.fround(x), y: Math.fround(y) };
}

function integerParameter(value: string | undefined): number {
  if (value === undefined) return 0;
  const prefix = /^\s*[+-]?\d+/.exec(value);
  return prefix ? Number.parseInt(prefix[0], 10) : 0;
}

function parseMove(value: string): Move | null {
  const parsed = parameterBlock(value);
  if (!parsed || parsed.values.length < 4) return null;
  const values = [...parsed.values];
  if (parsed.suffix.trim()) values.push(parsed.suffix);
  const x1 = numberValue(values[0]);
  const y1 = numberValue(values[1]);
  const x2 = numberValue(values[2]);
  const y2 = numberValue(values[3]);
  if (x1 === null || y1 === null || x2 === null || y2 === null) return null;
  return {
    start: { x: Math.fround(x1), y: Math.fround(y1) },
    end: { x: Math.fround(x2), y: Math.fround(y2) },
    startMs: integerParameter(values[4]),
    endMs: integerParameter(values[5]),
  };
}

function firstTag(tags: readonly OverrideTag[], name: string): OverrideTag | undefined {
  return tags.find(tag => tag.name === name);
}

function ssaAlignment(value: number): number {
  return ({ 1: 1, 2: 2, 3: 3, 5: 7, 6: 8, 7: 9, 9: 4, 10: 5, 11: 6 } as Record<number, number>)[value] ?? 2;
}

function numberField(value: string | undefined, fallback = 0): number {
  return value === undefined ? fallback : integerParameter(value);
}

function styleForEvent(document: SharedSubtitleDocument, event: SharedAssEvent) {
  const styleName = event.fields.style;
  if (typeof styleName !== "string") return undefined;
  const normalizedName = styleName.toLowerCase();
  return document.styles.find(candidate => typeof candidate.fields.name === "string"
    && candidate.fields.name.toLowerCase() === normalizedName);
}

function styleIsSsa(document: SharedSubtitleDocument, styleID: string): boolean {
  const styleIndex = document.nodes.findIndex(node => node.kind === "style" && node.styleId === styleID);
  if (styleIndex >= 0) {
    for (let index = styleIndex - 1; index >= 0; index--) {
      const node = document.nodes[index];
      if (node.kind !== "raw") continue;
      const heading = /^\s*\[([^\]]+)\]\s*$/.exec(node.text)?.[1]?.trim().toLowerCase();
      if (heading === "v4 styles") return true;
      if (heading?.endsWith("styles")) return false;
    }
  }
  return document.sourceFormat === "ssa";
}

function defaultLinePosition(
  document: SharedSubtitleDocument,
  event: SharedAssEvent,
  tags: readonly OverrideTag[],
  playRes: AegPlayRes,
): Point {
  const style = styleForEvent(document, event);
  const styleAlignment = numberField(style?.fields.alignment, 2) || 2;
  let alignment = style && styleIsSsa(document, style.id) ? ssaAlignment(styleAlignment) : styleAlignment;
  const an = firstTag(tags, "an");
  const legacyA = firstTag(tags, "a");
  if (an) {
    const override = integerParameter(an.value);
    if (override >= 1 && override <= 9) alignment = override;
  } else if (legacyA) {
    alignment = ssaAlignment(integerParameter(legacyA.value));
  }

  const margin = (eventValue: string | undefined, styleValue: string | undefined) => {
    const value = numberField(eventValue);
    return value === 0 ? numberField(styleValue) : value;
  };
  const left = margin(event.fields.marginl, style?.fields.marginl);
  const right = margin(event.fields.marginr, style?.fields.marginr);
  const vertical = margin(event.fields.marginv, style?.fields.marginv);
  const horizontal = (alignment - 1) % 3;
  const verticalAlignment = Math.floor((alignment - 1) / 3);
  const x = horizontal === 0 ? left
    : horizontal === 1 ? Math.trunc((playRes.x + left - right) / 2)
      : playRes.x - right;
  const y = verticalAlignment === 0 ? playRes.y - vertical
    : verticalAlignment === 1 ? Math.trunc(playRes.y / 2)
      : vertical;
  return { x: Math.fround(x), y: Math.fround(y) };
}

function linePosition(
  document: SharedSubtitleDocument,
  event: SharedAssEvent,
  tags: readonly OverrideTag[],
  playRes: AegPlayRes,
): Point {
  const position = firstTag(tags, "pos");
  const explicitPosition = position && parsePoint(position.value);
  if (explicitPosition) return explicitPosition;
  const move = firstTag(tags, "move");
  const explicitMove = move && parseMove(move.value);
  if (explicitMove) return explicitMove.start;
  return defaultLinePosition(document, event, tags, playRes);
}

function coordinateText(value: number, displayWidth: number, playResWidth: number): string {
  const coordinate = Math.fround(value);
  if (!(displayWidth > playResWidth)) return String(Math.trunc(coordinate));
  return coordinate.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

export function aegCrossCoordinateText(point: Point, displayWidth: number, playResWidth: number): string {
  return coordinateText(point.x, displayWidth, playResWidth) + ","
    + coordinateText(point.y, displayWidth, playResWidth);
}

function pointText(point: Point, options: AegCrossPositionOptions): string {
  return "(" + aegCrossCoordinateText(point, options.displayWidth, options.playRes.x) + ")";
}

function serializedPoint(point: Point, options: AegCrossPositionOptions): Point {
  return {
    x: Number(coordinateText(point.x, options.displayWidth, options.playRes.x)),
    y: Number(coordinateText(point.y, options.displayWidth, options.playRes.x)),
  };
}

function add(left: number, right: number): number {
  return Math.fround(Math.fround(left) + Math.fround(right));
}

function subtract(left: number, right: number): number {
  return Math.fround(Math.fround(left) - Math.fround(right));
}

function setOverrideAtStart(text: string, name: "pos" | "move" | "org", value: string): string {
  const blocks = overrideBlocks(text);
  const first = blocks[0];
  const tags = topLevelTags(text, blocks);
  const removeNames = name === "pos" ? new Set(["pos", "move"])
    : name === "move" ? new Set(["move", "pos"]) : new Set([name]);
  if (!first || first.open !== 0 || !first.override)
    return "{\\" + name + value + "}" + text;

  let body = text.slice(first.open + 1, first.close);
  const removeRanges = tags.filter(tag => tag.blockOpen === first.open && removeNames.has(tag.name))
    .map(tag => ({ start: tag.start - first.open - 1, end: tag.end - first.open - 1 }))
    .sort((left, right) => right.start - left.start);
  for (const range of removeRanges) body = body.slice(0, range.start) + body.slice(range.end);
  body += "\\" + name + value;
  return text.slice(0, first.open + 1) + body + text.slice(first.close);
}

function movedPoint(point: Point, delta: Point): Point {
  return { x: add(point.x, delta.x), y: add(point.y, delta.y) };
}

function movedTextPosition(text: string, tags: readonly OverrideTag[], target: Point, delta: Point,
  options: AegCrossPositionOptions): string {
  const moveTag = firstTag(tags, "move");
  const move = moveTag && parseMove(moveTag.value);
  if (move) {
    const start = movedPoint(move.start, delta);
    const end = movedPoint(move.end, delta);
    const times = move.startMs > 0 || move.endMs > 0
      ? "," + move.startMs + "," + move.endMs : "";
    return setOverrideAtStart(text, "move",
      "(" + aegCrossCoordinateText(start, options.displayWidth, options.playRes.x) + ","
        + aegCrossCoordinateText(end, options.displayWidth, options.playRes.x) + times + ")");
  }

  const positions = tags.filter(tag => tag.name === "pos");
  const moves = tags.filter(tag => tag.name === "move");
  const uniqueBodyPosition = positions.length === 1 && moves.length === 0
    && positions[0].blockOpen > 0 && parsePoint(positions[0].value)
    && parameters(positions[0].value, true)?.length === 2;
  if (uniqueBodyPosition) {
    const tag = positions[0];
    const point = serializedPoint(target, options);
    const sharedReplacement = replaceAssTextPosition(text, point);
    if (sharedReplacement !== null) return sharedReplacement;
    const leadingSpace = /^\s*/.exec(tag.value)?.[0] ?? "";
    const trailingSpace = /\s*$/.exec(tag.value)?.[0] ?? "";
    const replacement = "\\pos" + leadingSpace + pointText(point, options) + trailingSpace;
    return text.slice(0, tag.start) + replacement + text.slice(tag.end);
  }

  return setOverrideAtStart(text, "pos", pointText(target, options));
}

export function setAegVideoPosition(
  document: SharedSubtitleDocument,
  eventID: string,
  target: Point,
  options: AegCrossPositionOptions,
): SharedAssEvent | null {
  if (!(options.playRes.x > 0) || !(options.playRes.y > 0)
    || !(options.displayWidth > 0) || !Number.isFinite(options.displayWidth)
    || !Number.isFinite(target.x) || !Number.isFinite(target.y)) return null;
  const events = document.events.filter(candidate => candidate.id === eventID);
  if (events.length !== 1) throw new Error("ASS Event 不存在或身份不唯一：" + eventID);
  const event = events[0];
  const blocks = overrideBlocks(event.text);
  const tags = topLevelTags(event.text, blocks);
  const anchor = linePosition(document, event, tags, options.playRes);
  const delta = { x: subtract(target.x, anchor.x), y: subtract(target.y, anchor.y) };
  let text = movedTextPosition(event.text, tags, target, delta, options);
  const tagsAfterPosition = topLevelTags(text);
  const originTag = firstTag(tagsAfterPosition, "org");
  const origin = originTag && parsePoint(originTag.value);
  if (origin)
    text = setOverrideAtStart(text, "org", pointText(movedPoint(origin, delta), options));
  if (text === event.text) return null;
  options.beforeCommit?.();
  return updateAssEvent(document, eventID, { text });
}

function visibilityBoundaryIndex(
  frameTimes: readonly number[],
  time: number,
  boundary: "start" | "end",
): number | null {
  if (!Number.isFinite(time)) return null;
  const timeMs = Math.floor(time * 1000 + 1e-7);
  if (timeMs <= 0) return boundary === "start" ? 0 : -1;
  const previous = aegFrameIndexAtTime(frameTimes, (timeMs - 1) / 1000);
  if (previous === null) return null;
  return boundary === "start" ? previous + 1 : previous;
}

/** Match VisualToolBase::IsDisplayed without clamping a line past media end onto the final frame. */
export function aegCrossEventVisibleAtFrame(
  frameTimes: readonly number[],
  start: number,
  end: number,
  displayedFrameTime: number | null,
): boolean {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start
    || displayedFrameTime === null || !Number.isFinite(displayedFrameTime)) return false;
  // getPresentedAegVideoFrameTime reports the frame's START boundary (the
  // midpoint between adjacent PTS values. Only the browser-presented boundary
  // is eligible; the playhead may already point at a frame not on screen yet.
  const current = visibilityBoundaryIndex(frameTimes, displayedFrameTime, "start");
  const first = visibilityBoundaryIndex(frameTimes, start, "start");
  const last = visibilityBoundaryIndex(frameTimes, end, "end");
  return current !== null && first !== null && last !== null && first <= current && current <= last;
}
