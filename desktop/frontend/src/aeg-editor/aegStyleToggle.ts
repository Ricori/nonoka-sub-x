import { assEffectText, updateAssEvent, type SharedAssEvent, type SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";

export type AegStyleTag = "b" | "i" | "u" | "s";
export type AegFontTag = "fn" | "fs" | "b" | "i" | "u";
export interface AegTextSelection { start: number; end: number }

export interface AssBlock { start: number; end: number; override: boolean }

function scanBlocks(text: string, isOverride: (body: string) => boolean): AssBlock[] {
  const blocks: AssBlock[] = [];
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    const close = text.indexOf("}", start + 1);
    if (close < 0) break;
    blocks.push({ start, end: close + 1, override: isOverride(text.slice(start + 1, close)) });
    start = close;
  }
  return blocks;
}

// Keep the existing font helper's block classification unchanged; ticket 26
// uses Aeg's broader ASS classification for the B/I/U/S toggle path.
export function blocksIn(text: string): AssBlock[] {
  return scanBlocks(text, body => body.startsWith("\\"));
}

// Preserve the shared font helper's raw-position mapping behavior.
function styleBlocksIn(text: string): AssBlock[] {
  return scanBlocks(text, body => body.length === 0 || body.includes("\\"));
}

function trimAssOverrideParameter(value: string): string {
  return value.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, "");
}

/** f437ba4 tokenize(): split parameters on top-level commas and trim each value. */
function tokenizeAssOverrideParameters(text: string): string[] {
  if (!text.length) return [];
  if (text[0] !== "(") return [trimAssOverrideParameter(text)];

  const parameters: string[] = [];
  let index = 0;
  let depth = 1;
  while (index < text.length && depth > 0) {
    const start = ++index;
    while (index < text.length && depth > 0) {
      const char = text[index];
      if (char === "," && depth === 1) break;
      if (char === "(") depth++;
      else if (char === ")" && --depth === 0) break;
      index++;
    }
    parameters.push(trimAssOverrideParameter(text.slice(start, index)));
  }
  if (index + 1 < text.length) parameters.push(text.slice(index + 1));
  return parameters;
}

const notOptional = 0xff;
const optional2 = 0x02;
const optional3And4 = 0x0c;
const optional2And4 = 0x0a;

interface AssOverrideTagPrototype { name: string; parameterFlags: readonly number[] }
interface ParsedAssOverrideTag {
  name: string;
  parameterFlags: readonly number[];
  parameters: (string | undefined)[];
}

const requiredParameters = (count: number) => Array.from({ length: count }, () => notOptional);

/** Mirror load_protos() order, parameter arity, and optional flags in f437ba4 ass_override.cpp. */
const assOverrideTagPrototypes: readonly AssOverrideTagPrototype[] = [
  { name: "\\alpha", parameterFlags: requiredParameters(1) },
  { name: "\\bord", parameterFlags: requiredParameters(1) },
  { name: "\\xbord", parameterFlags: requiredParameters(1) },
  { name: "\\ybord", parameterFlags: requiredParameters(1) },
  { name: "\\shad", parameterFlags: requiredParameters(1) },
  { name: "\\xshad", parameterFlags: requiredParameters(1) },
  { name: "\\yshad", parameterFlags: requiredParameters(1) },
  { name: "\\fade", parameterFlags: requiredParameters(7) },
  { name: "\\move", parameterFlags: requiredParameters(6) },
  { name: "\\clip", parameterFlags: requiredParameters(4) },
  { name: "\\clip", parameterFlags: [optional2, notOptional] },
  { name: "\\iclip", parameterFlags: requiredParameters(4) },
  { name: "\\iclip", parameterFlags: [optional2, notOptional] },
  { name: "\\fscx", parameterFlags: requiredParameters(1) },
  { name: "\\fscy", parameterFlags: requiredParameters(1) },
  { name: "\\pos", parameterFlags: requiredParameters(2) },
  { name: "\\org", parameterFlags: requiredParameters(2) },
  { name: "\\pbo", parameterFlags: requiredParameters(1) },
  { name: "\\fad", parameterFlags: requiredParameters(2) },
  { name: "\\fsp", parameterFlags: requiredParameters(1) },
  { name: "\\frx", parameterFlags: requiredParameters(1) },
  { name: "\\fry", parameterFlags: requiredParameters(1) },
  { name: "\\frz", parameterFlags: requiredParameters(1) },
  { name: "\\fr", parameterFlags: requiredParameters(1) },
  { name: "\\fax", parameterFlags: requiredParameters(1) },
  { name: "\\fay", parameterFlags: requiredParameters(1) },
  { name: "\\1c", parameterFlags: requiredParameters(1) },
  { name: "\\2c", parameterFlags: requiredParameters(1) },
  { name: "\\3c", parameterFlags: requiredParameters(1) },
  { name: "\\4c", parameterFlags: requiredParameters(1) },
  { name: "\\1a", parameterFlags: requiredParameters(1) },
  { name: "\\2a", parameterFlags: requiredParameters(1) },
  { name: "\\3a", parameterFlags: requiredParameters(1) },
  { name: "\\4a", parameterFlags: requiredParameters(1) },
  { name: "\\fe", parameterFlags: requiredParameters(1) },
  { name: "\\ko", parameterFlags: requiredParameters(1) },
  { name: "\\kf", parameterFlags: requiredParameters(1) },
  { name: "\\be", parameterFlags: requiredParameters(1) },
  { name: "\\blur", parameterFlags: requiredParameters(1) },
  { name: "\\fn", parameterFlags: requiredParameters(1) },
  { name: "\\fs+", parameterFlags: requiredParameters(1) },
  { name: "\\fs-", parameterFlags: requiredParameters(1) },
  { name: "\\fs", parameterFlags: requiredParameters(1) },
  { name: "\\an", parameterFlags: requiredParameters(1) },
  { name: "\\c", parameterFlags: requiredParameters(1) },
  { name: "\\b", parameterFlags: requiredParameters(1) },
  { name: "\\i", parameterFlags: requiredParameters(1) },
  { name: "\\u", parameterFlags: requiredParameters(1) },
  { name: "\\s", parameterFlags: requiredParameters(1) },
  { name: "\\a", parameterFlags: requiredParameters(1) },
  { name: "\\k", parameterFlags: requiredParameters(1) },
  { name: "\\K", parameterFlags: requiredParameters(1) },
  { name: "\\q", parameterFlags: requiredParameters(1) },
  { name: "\\p", parameterFlags: requiredParameters(1) },
  { name: "\\r", parameterFlags: requiredParameters(1) },
  { name: "\\t", parameterFlags: [optional3And4, optional3And4, optional2And4, notOptional] },
];

/** Mirror AssOverrideTag::SetText/parse_parameters; unknown names keep their whole original segment. */
function parseAssOverrideTag(segment: string): ParsedAssOverrideTag {
  let prototypeIndex = assOverrideTagPrototypes.findIndex(prototype => segment.startsWith(prototype.name));
  if (prototypeIndex < 0) return { name: segment, parameterFlags: [], parameters: [] };

  const name = assOverrideTagPrototypes[prototypeIndex].name;
  const parsedParameters = tokenizeAssOverrideParameters(segment.slice(name.length));
  if ((name === "\\clip" || name === "\\iclip") && parsedParameters.length !== 4) prototypeIndex++;
  const parameterFlags = assOverrideTagPrototypes[prototypeIndex].parameterFlags;
  const parameterFlag = parsedParameters.length ? 1 << (parsedParameters.length - 1) : 0;
  const parameters: (string | undefined)[] = [];
  let sourceIndex = 0;
  for (const optional of parameterFlags) {
    if (!(optional & parameterFlag) || sourceIndex >= parsedParameters.length) {
      parameters.push(undefined);
      continue;
    }
    parameters.push(parsedParameters[sourceIndex++]);
  }
  return { name, parameterFlags, parameters };
}

/** Mirror AssOverrideTag::operator std::string(): raw values survive; only omitted fields are skipped. */
function serializeAssOverrideTag(tag: ParsedAssOverrideTag): string {
  const parameters = tag.parameters.filter((value): value is string => value !== undefined).join(",");
  return tag.parameterFlags.length > 1 ? `${tag.name}(${parameters})` : `${tag.name}${parameters}`;
}

interface ParsedStyleBlock extends AssBlock {
  kind: "plain" | "override" | "comment" | "drawing";
  rawText: string;
  tags?: ParsedAssOverrideTag[];
}

function assIntegerParameter(value: string | undefined, fallback = 0): number {
  if (value === undefined) return fallback;
  const integerPrefix = /^[+-]?\d+/.exec(value);
  return integerPrefix ? Number.parseInt(integerPrefix[0], 10) : 0;
}

/** Build the same parsed block and tag objects as AssDialogue::ParseTags. */
function parsedStyleBlocks(text: string): ParsedStyleBlock[] {
  if (!text.length) return [{ start: 0, end: 0, override: false, kind: "plain", rawText: "" }];
  const blocks: ParsedStyleBlock[] = [];
  let drawingLevel = 0;
  let cursor = 0;
  while (cursor < text.length) {
    if (text[cursor] === "{") {
      const close = text.indexOf("}", cursor);
      if (close < 0) {
        const nextOpen = text.indexOf("{", cursor + 1);
        const end = nextOpen < 0 ? text.length : nextOpen;
        blocks.push({ start: cursor, end, override: false, kind: drawingLevel ? "drawing" : "plain",
          rawText: text.slice(cursor, end) });
        cursor = end;
        continue;
      }
      const body = text.slice(cursor + 1, close);
      const override = body.length === 0 || body.includes("\\");
      const kind = override ? "override" : "comment";
      const tags = override ? topLevelOverrideTags(body).map(parseAssOverrideTag) : undefined;
      blocks.push({ start: cursor, end: close + 1, override, kind,
        rawText: text.slice(cursor, close + 1), tags });
      if (override) {
        for (const tag of tags ?? [])
          if (tag.name === "\\p") drawingLevel = assIntegerParameter(tag.parameters[0]);
      }
      cursor = close + 1;
      continue;
    }
    const nextOpen = text.indexOf("{", cursor + 1);
    const end = nextOpen < 0 ? text.length : nextOpen;
    blocks.push({ start: cursor, end, override: false, kind: drawingLevel ? "drawing" : "plain",
      rawText: text.slice(cursor, end) });
    cursor = end;
  }
  return blocks;
}

/** AssDialogue::UpdateText serializes the existing parsed block and tag objects. */
function serializeParsedOverrideBlocks(blocks: readonly ParsedStyleBlock[]): string {
  return blocks.map(block => block.kind === "override"
    ? `{${(block.tags ?? []).map(serializeAssOverrideTag).join("")}}`
    : block.rawText).join("");
}

/** DOM offsets inside a supplementary code point's surrogate pair advance to its end. */
function domPositionAtOrAfterCodePoint(text: string, position: number): number {
  if (position <= 0 || position >= text.length) return position;
  const previous = text.charCodeAt(position - 1);
  const next = text.charCodeAt(position);
  return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
    ? position + 1
    : position;
}

/** f437ba4 parsed_line::block_at_pos, including its negative result for an unmatched opening brace. */
function parsedBlockAtPosition(text: string, visiblePosition: number): number {
  let position = visiblePosition;
  let block = 0;
  let inOverride = false;
  const max = text.length - 1;
  for (let index = 0; index <= max; index++) {
    if (text[index] === "{") {
      if (!inOverride && index > 0 && position >= 0) block++;
      inOverride = true;
    } else if (text[index] === "}" && inOverride) {
      inOverride = false;
      if (position > 0 && (index + 1 === max || text[index + 1] !== "{")) block++;
    } else if (!inOverride && --position === 0) {
      return block + (index < max && text[index + 1] === "{" ? 1 : 0);
    }
  }
  return block - Number(inOverride);
}

function rewriteParsedStyleTags(tags: ParsedAssOverrideTag[], tag: AegStyleTag, value: string): number {
  const insert = `\\${tag}${value}`;
  let found = false;
  let shift = insert.length;
  for (let index = 0; index < tags.length; index++) {
    const parsed = tags[index];
    if (parsed.name !== `\\${tag}`) continue;

    shift -= serializeAssOverrideTag(parsed).length;
    if (found) {
      tags.splice(index, 1);
      index--;
    } else {
      if (parsed.parameters.length === 0) parsed.parameters.push(value);
      else parsed.parameters[0] = value;
      found = true;
    }
  }
  if (!found) tags.push(parseAssOverrideTag(insert));
  return shift;
}

/** parsed_line keeps its parsed blocks and tags across both set_tag endpoints. */
class ParsedStyleLine {
  text: string;
  blocks: ParsedStyleBlock[];

  constructor(text: string) {
    this.text = text;
    this.blocks = parsedStyleBlocks(text);
  }

  getValue(blockIndex: number, fallback: boolean, tag: AegStyleTag): boolean {
    for (let index = Math.min(blockIndex, this.blocks.length - 1); index >= 0; index--) {
      const block = this.blocks[index];
      if (block.kind !== "override") continue;
      const tags = block.tags ?? [];
      for (let tagIndex = tags.length - 1; tagIndex >= 0; tagIndex--) {
        const parsed = tags[tagIndex];
        if (parsed.name === `\\${tag}`)
          return assIntegerParameter(parsed.parameters[0], fallback ? 1 : 0) !== 0;
      }
    }
    return fallback;
  }

  private locateTagTarget(visiblePosition: number, rawPosition: number) {
    let blockIndex = parsedBlockAtPosition(this.text, visiblePosition);
    let insertionPosition = rawPosition;
    let target: ParsedStyleBlock | undefined;
    while (blockIndex >= 0 && !target) {
      const block = this.blocks[blockIndex];
      if (!block) {
        blockIndex--;
      } else if (block.kind === "plain" || block.kind === "override") {
        target = block;
      } else if (block.kind === "comment") {
        blockIndex--;
        let brace = Math.min(insertionPosition, this.text.length - 1);
        while (brace >= 0 && this.text[brace] !== "{") brace--;
        insertionPosition = brace;
      } else {
        blockIndex--;
      }
    }

    if (blockIndex < 0) {
      insertionPosition = 0;
    }
    return { blockIndex, insertionPosition, target };
  }

  setTag(visiblePosition: number, rawPosition: number, tag: AegStyleTag, value: string): number {
    const location = this.locateTagTarget(visiblePosition, rawPosition);
    const { blockIndex, target } = location;
    const insertionPosition = blockIndex < 0 ? 0 : location.insertionPosition;
    if (!target || target.kind === "plain") {
      // Only an actual plain insertion beyond this row's DOM text length rejects the batch.
      if (insertionPosition > this.text.length)
        throw new Error("所选字幕行长度不同，无法在相同位置应用格式，请分别操作");
      const insert = `{\\${tag}${value}}`;
      const insertionIndex = domPositionAtOrAfterCodePoint(this.text, insertionPosition);
      this.text = this.text.slice(0, insertionIndex) + insert + this.text.slice(insertionIndex);
      // parsed_line::set_tag reparses only after inserting into plain text.
      this.blocks = parsedStyleBlocks(this.text);
      // Target-row boundary normalization does not move the active row's second endpoint.
      return insert.length;
    }

    const shift = rewriteParsedStyleTags(target.tags ?? (target.tags = []), tag, value);
    // UpdateText serializes the existing parsed object graph without parsing it again.
    this.text = serializeParsedOverrideBlocks(this.blocks);
    return shift;
  }
}

function tagTarget(text: string, rawPosition: number, blocks = blocksIn(text)) {
  let position = Math.min(Math.max(0, rawPosition), text.length);
  // edit.cpp::set_tag backs an insertion out of a comment to its opening brace.
  const comment = blocks.find(candidate => !candidate.override
    && candidate.start <= position && position < candidate.end);
  if (comment) position = comment.start;

  let block = blocks.find(candidate => candidate.override
    && candidate.start <= position && position <= candidate.end);
  if (!block) {
    let drawing = false;
    let previousOverride: AssBlock | undefined;
    for (const candidate of blocks) {
      if (candidate.end > position) break;
      if (!candidate.override) continue;
      previousOverride = candidate;
      const body = text.slice(candidate.start + 1, candidate.end - 1);
      for (const match of body.matchAll(/\\p(-?\d+)(?=\\|$)/g))
        drawing = Number(match[1]) > 0;
    }
    if (drawing) block = previousOverride;
  }
  return { position, block };
}

function hasTemplateExpression(event: SharedAssEvent): boolean {
  const effect = assEffectText(event.fields.effect).toLowerCase();
  return event.kind === "Comment" && effect.startsWith("template") && /!([^!]*)!/.test(event.text);
}

/** Aeg edit.cpp::normalize_pos counts DOM UTF-16 units outside override blocks. */
export function visibleOffset(text: string, rawPosition: number): number {
  let plainLength = 0;
  let inBlock = false;
  for (let index = 0; index < rawPosition; index++) {
    if (text[index] === "{") inBlock = true;
    if (!inBlock) plainLength++;
    if (text[index] === "}" && inBlock) inBlock = false;
  }
  return plainLength;
}

export function rawOffset(text: string, visiblePosition: number): number {
  if (visiblePosition <= 0) return 0;
  const blocks = styleBlocksIn(text);
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    if (blocks.some(block => index >= block.start && index < block.end)) continue;
    if (++count === visiblePosition) return index + 1;
  }
  return text.length;
}

/** f437ba4 AssDialogueBlockOverride::ParseTags splits only at top-level backslashes. */
function topLevelOverrideTags(body: string): string[] {
  const tags: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 1; index < body.length; index++) {
    const char = body[index];
    if (depth > 0) {
      if (char === ")") depth--;
    } else if (char === "(") {
      depth++;
    } else if (char === "\\") {
      if (index > start) tags.push(body.slice(start, index));
      start = index;
    }
  }
  if (body.length) tags.push(body.slice(start));
  return tags;
}

function defaultState(document: SharedSubtitleDocument, event: SharedAssEvent, tag: AegStyleTag): boolean {
  const field = ({ b: "bold", i: "italic", u: "underline", s: "strikeout" } as const)[tag];
  const style = document.styles.find(candidate => candidate.fields.name === event.fields.style);
  return Number(style?.fields[field] ?? 0) !== 0;
}

const tagPattern = (tag: AegStyleTag | AegFontTag) => new RegExp(
  `\\\\${tag}${tag === "fn" ? "[^\\\\]*" : tag === "fs" ? "-?\\d+(?:\\.\\d+)?" : "-?\\d*"}(?=\\\\|$)`, "g");

/** 保留原有字体/字号 helper 行为；其入口属于延期的 E09。 */
export function setTag(text: string, rawPosition: number, tag: AegFontTag, value: string) {
  const blocks = blocksIn(text);
  const { position, block } = tagTarget(text, rawPosition, blocks);
  if (!block) {
    const insert = `{\\${tag}${value}}`;
    return { text: text.slice(0, position) + insert + text.slice(position), shift: insert.length };
  }
  const before = text.slice(block.start + 1, block.end - 1);
  const pattern = tagPattern(tag);
  let replaced = false;
  const changed = before.replace(pattern, () => {
    if (replaced) return "";
    replaced = true;
    return `\\${tag}${value}`;
  });
  const updated = replaced ? changed : before + `\\${tag}${value}`;
  const next = text.slice(0, block.start + 1) + updated + text.slice(block.end - 1);
  return { text: next, shift: next.length - text.length };
}

/** 对所选 ASS Events 各自取样式及覆写状态，一次计算后写回；调用方建立一份撤销快照。 */
export function toggleAegStyleTag(document: SharedSubtitleDocument, eventIDs: readonly string[],
  activeEventID: string, selection: AegTextSelection, tag: AegStyleTag): { activeSelection: AegTextSelection } {
  const byID = new Map(document.events.map(event => [event.id, event]));
  const active = byID.get(activeEventID);
  if (!active || !Number.isInteger(selection.start) || !Number.isInteger(selection.end)
    || selection.start < 0 || selection.end < selection.start || selection.end > active.text.length)
    throw new Error("无效的 Aeg 文本选区");
  const events = [...new Set(eventIDs)].map(id => {
    const event = byID.get(id);
    if (!event) throw new Error(`未知的 ASS 事件 ${id}`);
    return event;
  });
  if (!events.includes(active)) throw new Error("活动行必须属于所选 ASS Events");
  if (events.some(hasTemplateExpression))
    throw new Error("含模板表达式的行暂不支持格式按钮，请直接编辑 ASS 文本");

  const domStart = domPositionAtOrAfterCodePoint(active.text, selection.start);
  const domEnd = domPositionAtOrAfterCodePoint(active.text, selection.end);
  const visibleStart = visibleOffset(active.text, domStart);
  const visibleEnd = visibleOffset(active.text, domEnd);
  let activeSelection = selection;
  const patches = events.map(event => {
    const parsed = new ParsedStyleLine(event.text);
    const startBlock = parsedBlockAtPosition(parsed.text, visibleStart);
    const state = parsed.getValue(startBlock, defaultState(document, event, tag), tag);
    const shift = parsed.setTag(visibleStart, domStart, tag, state ? "0" : "1");
    if (domStart !== domEnd) {
      const secondPosition = domEnd + shift;
      parsed.setTag(visibleEnd, secondPosition, tag, state ? "1" : "0");
    }
    if (event === active) {
      activeSelection = {
        start: domPositionAtOrAfterCodePoint(parsed.text, domStart + shift),
        end: domPositionAtOrAfterCodePoint(parsed.text, domEnd + shift),
      };
    }
    return { event, text: parsed.text };
  });
  for (const patch of patches) updateAssEvent(document, patch.event.id, { text: patch.text });
  return { activeSelection };
}
