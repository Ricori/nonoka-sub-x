import { updateAssEvent, type SharedAssEvent, type SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import { blocksIn, rawOffset, setTag, visibleOffset, type AegFontTag } from "./aegStyleToggle.ts";

export interface AegFontChoice {
  face: string;
  size: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
}

const validChoice = (choice: AegFontChoice): boolean => choice.face.trim().length > 0
  && !/[{}\\\r\n]/.test(choice.face) && Number.isInteger(choice.size) && choice.size >= 1 && choice.size <= 1000;

/** f437ba4 edit/font::font_for_line：Style 为基准，再读取光标之前最后一次相关覆写。 */
function fontForEvent(document: SharedSubtitleDocument, event: SharedAssEvent, rawPosition: number): AegFontChoice {
  const style = document.styles.find(candidate => candidate.fields.name === event.fields.style);
  const current: AegFontChoice = {
    face: style?.fields.fontname || "Arial",
    size: Number(style?.fields.fontsize) || 20,
    bold: Number(style?.fields.bold || 0) !== 0,
    italic: Number(style?.fields.italic || 0) !== 0,
    underline: Number(style?.fields.underline || 0) !== 0,
  };
  for (const block of blocksIn(event.text)) {
    if (!block.override || block.start > rawPosition) continue;
    const content = event.text.slice(block.start + 1, block.end - 1);
    for (const match of content.matchAll(/\\(fn|fs|b|i|u)([^\\]*)/g)) {
      const [, tag, value] = match;
      if (tag === "fn") { if (value) current.face = value; }
      else if (tag === "fs") { if (Number(value) > 0) current.size = Number(value); }
      else if (/^-?\d+$/.test(value)) {
        if (tag === "b") current.bold = Number(value) !== 0;
        if (tag === "i") current.italic = Number(value) !== 0;
        if (tag === "u") current.underline = Number(value) !== 0;
      }
    }
  }
  return current;
}

export function aegFontAt(document: SharedSubtitleDocument, eventID: string, rawPosition: number): AegFontChoice {
  const event = document.events.find(candidate => candidate.id === eventID);
  if (!event || !Number.isInteger(rawPosition) || rawPosition < 0 || rawPosition > event.text.length)
    throw new Error("无效的 Aeg 字体光标位置");
  return fontForEvent(document, event, rawPosition);
}

/** f437ba4 edit/font：只写入与每行当前位置有效值不同的标签，选区仅决定插入位置。 */
export function applyAegFontChange(document: SharedSubtitleDocument, eventIDs: readonly string[],
  activeEventID: string, rawPosition: number, choice: AegFontChoice): { changed: boolean; activeShift: number } {
  if (!validChoice(choice)) throw new Error("字体名称或字号无效");
  const byID = new Map(document.events.map(event => [event.id, event]));
  const active = byID.get(activeEventID);
  if (!active || !Number.isInteger(rawPosition) || rawPosition < 0 || rawPosition > active.text.length)
    throw new Error("无效的 Aeg 字体光标位置");
  const events = [...new Set(eventIDs)].map(id => {
    const event = byID.get(id);
    if (!event) throw new Error(`未知的 ASS 事件 ${id}`);
    return event;
  });
  if (!events.includes(active)) throw new Error("活动行必须属于所选 ASS Events");

  const visible = visibleOffset(active.text, rawPosition);
  let activeShift = 0;
  const patches = events.map(event => {
    const at = event === active ? rawPosition : rawOffset(event.text, visible);
    const initial = fontForEvent(document, event, at);
    const changes: Array<[AegFontTag, string]> = [];
    if (choice.face !== initial.face) changes.push(["fn", choice.face]);
    if (choice.size !== initial.size) changes.push(["fs", String(choice.size)]);
    if (choice.bold !== initial.bold) changes.push(["b", choice.bold ? "1" : "0"]);
    if (choice.italic !== initial.italic) changes.push(["i", choice.italic ? "1" : "0"]);
    if (choice.underline !== initial.underline) changes.push(["u", choice.underline ? "1" : "0"]);
    let text = event.text;
    let shift = 0;
    for (const [tag, value] of changes) {
      const edit = setTag(text, at + shift, tag, value);
      text = edit.text;
      shift += edit.shift;
    }
    if (event === active) activeShift = shift;
    return { event, text };
  });
  const changed = patches.some(patch => patch.text !== patch.event.text);
  for (const patch of patches) if (patch.text !== patch.event.text) updateAssEvent(document, patch.event.id, { text: patch.text });
  return { changed, activeShift };
}
