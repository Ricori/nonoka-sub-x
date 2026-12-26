import { appendAssEventCopies, setAssEventKind, updateAssEvent, type SharedAssEvent, type SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import { formatAegAssTime } from "./aegWorkspace.ts";
import { aegBilingualSegmentsByEvent } from "./aegSourceReference.ts";
import type { Seg } from "./types.ts";

export type AegEventField = "style" | "name" | "effect" | "layer" | "marginl" | "marginr" | "marginv" | "start" | "end" | "duration" | "comment";

/** AssFile::GetStyle resolves names without case sensitivity; return its first match for the control. */
export function findAegDefinedStyleName(styleNames: readonly string[], requested: string): string | undefined {
  const key = requested.toLowerCase();
  return styleNames.find(name => name.toLowerCase() === key);
}

function orderedAegEvents(document: SharedSubtitleDocument): SharedAssEvent[] {
  const ordered = new Set(document.eventOrder);
  const byID = new Map(document.events.map(event => [event.id, event]));
  return [
    ...document.eventOrder.flatMap(id => {
      const event = byID.get(id);
      return event ? [event] : [];
    }),
    ...document.events.filter(event => !ordered.has(event.id)),
  ];
}

/** 活动 Event 在选区中时提交完整选区；否则仅提交活动行，顺序沿用 ASS 全局行序。 */
export function aegEventFieldTargets(
  document: SharedSubtitleDocument,
  activeEventID: string,
  selectedEventIDs: ReadonlySet<string>,
): string[] {
  const targets = selectedEventIDs.has(activeEventID) ? selectedEventIDs : new Set([activeEventID]);
  return orderedAegEvents(document).filter(event => targets.has(event.id)).map(event => event.id);
}

/** Include the uniquely and explicitly paired Event in a time-field edit. */
export function aegEventTimeFieldTargets(
  document: SharedSubtitleDocument,
  segments: readonly Seg[],
  eventIDs: readonly string[],
): string[] {
  const targets = new Set(eventIDs);
  const pairedSegments = aegBilingualSegmentsByEvent(segments, document);
  for (const id of eventIDs) {
    const segment = pairedSegments.get(id);
    if (!segment) continue;
    const bindings = segment.ass_event_ids;
    if (bindings?.ja) targets.add(bindings.ja);
    if (bindings?.zh) targets.add(bindings.zh);
  }

  return orderedAegEvents(document).filter(event => targets.has(event.id)).map(event => event.id);
}

/** Copy the edited full-line range across each selected unique bilingual pair. */
export function syncAegBilingualTimePairs(
  document: SharedSubtitleDocument,
  segments: readonly Seg[],
  selectedEventIDs: readonly string[],
  activeEventID: string,
  timeBaseline?: AegEventTimeBaseline,
): SharedAssEvent[] {
  const events = new Map(document.events.map(event => [event.id, event]));
  const pairedSegments = aegBilingualSegmentsByEvent(segments, document);
  const handledPairs = new Set<string>();
  const changed: SharedAssEvent[] = [];

  for (const selectedID of selectedEventIDs) {
    const segment = pairedSegments.get(selectedID);
    const originalID = segment?.ass_event_ids?.ja;
    const translationID = segment?.ass_event_ids?.zh;
    if (!originalID || !translationID) continue;
    const pairKey = [originalID, translationID].sort().join("\u0000");
    if (handledPairs.has(pairKey)) continue;
    handledPairs.add(pairKey);

    const sourceID = activeEventID === originalID || activeEventID === translationID
      ? activeEventID
      : selectedID;
    const source = sourceID ? events.get(sourceID) : undefined;
    const partnerID = sourceID === originalID ? translationID : originalID;
    const partner = events.get(partnerID);
    if (!source || !partner) continue;
    if (partner.fields.start !== source.fields.start || partner.fields.end !== source.fields.end) {
      partner.fields.start = source.fields.start;
      partner.fields.end = source.fields.end;
      changed.push(partner);
    }
    const sourceAnchors = timeBaseline?.get(sourceID);
    if (timeBaseline && sourceAnchors) {
      timeBaseline.set(originalID, { ...sourceAnchors });
      timeBaseline.set(translationID, { ...sourceAnchors });
    }
  }

  return changed;
}

/** f437ba4 SubsEditBox::PopulateList：整份文档的非空 Actor/Effect 值，去重后排序。 */
export function aegEventMetadataChoices(document: SharedSubtitleDocument, field: "name" | "effect"): string[] {
  return [...new Set(document.events.map(event => event.fields[field] ?? "").filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
}

/** agi::Time caps at ten hours minus 6 ms; the text field formats to centiseconds. */
const maxAegTimeCentiseconds = 3599999;

const timeValue = (value: string): number => {
  const match = /^(\d+):(\d{2}):(\d{2})\.(\d{1,2})$/.exec(value.trim());
  if (!match) throw new Error("时间格式应为 h:mm:ss.cs");
  const centiseconds = ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 100
    + Number(match[4].padEnd(2, "0"));
  if (!Number.isSafeInteger(centiseconds)) throw new Error("时间超出可用范围");
  return Math.min(maxAegTimeCentiseconds, centiseconds) / 100;
};

const formatTimeValue = (seconds: number): string =>
  formatAegAssTime(Math.min(maxAegTimeCentiseconds / 100, Math.max(0, seconds)));

/** PasteTime accepts only a complete value whose ASS formatting is already canonical. */
export function normalizeAegTimeValue(value: string): string | null {
  try { return formatTimeValue(timeValue(value)); }
  catch { return null; }
}

/** PasteTime accepts only a complete value which is already in ASS display format. */
export function aegTimePasteValue(value: string): string | null {
  return normalizeAegTimeValue(value) === value ? value : null;
}

/** Validate a complete ASS time before handing it to the shared time-edit submit path. */
export function applyAegTimePaste(
  pasted: string,
  submit: (value: string) => boolean,
  select: (value: string) => void,
  rejected?: () => void,
): boolean {
  const accepted = aegTimePasteValue(pasted);
  if (accepted === null) return false;
  if (!submit(accepted)) { rejected?.(); return false; }
  select(accepted);
  return true;
}

/** 固定版数值控件接受有效整数；Layer 越界拒绝，Margin 按 `MakeMarginCtrl` 的保护范围截断。 */
export function normalizeAegEventIntegerInput(field: AegEventField, value: string): string | null {
  if (field !== "layer" && !field.startsWith("margin")) return null;
  if (field.startsWith("margin") && value === "") return "0";
  if (!/^-?\d+$/.test(value.trim())) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return null;
  if (field === "layer") return number >= 0 && number <= 2147483647 ? String(number) : null;
  return String(Math.max(-9999, Math.min(99999, number)));
}

const numberValue = (value: string, field: AegEventField): string => {
  const normalized = normalizeAegEventIntegerInput(field, value);
  if (normalized === null) throw new Error(field === "layer" ? "层级应为 0–2147483647 范围内的整数" : "边距必须为整数");
  return normalized;
};

export interface AegEventTimeValues { start: string; end: string; }
export type AegEventTimeBaseline = Map<string, AegEventTimeValues>;
export type AegTimeField = "start" | "end" | "duration";

interface AegTimeEditSessionState {
  idsKey: string;
  selectionKey: string;
  activeEventID: string;
  baseline: AegEventTimeBaseline;
  observed: AegEventTimeBaseline;
  documentVersion: number;
  lastField: AegTimeField | null;
}

const aegTimeEditSessions = new WeakMap<SharedSubtitleDocument, AegTimeEditSessionState>();

/** 记录选择集的初始时间；TimeEdit 后续的 Start/End 提交沿用另一端的基准值。 */
export function createAegEventTimeBaseline(document: SharedSubtitleDocument, eventIDs: readonly string[]): AegEventTimeBaseline {
  const byID = new Map(document.events.map(event => [event.id, event]));
  const baseline = new Map<string, AegEventTimeValues>();
  for (const id of new Set(eventIDs)) {
    const event = byID.get(id);
    if (!event) throw new Error(`未知的 ASS 事件 ${id}`);
    baseline.set(id, { start: event.fields.start, end: event.fields.end });
  }
  return baseline;
}

function timeEventIDsKey(eventIDs: readonly string[]): string {
  return [...new Set(eventIDs)].sort().join("\u0000");
}

function sameTimeValues(left: AegEventTimeBaseline, right: AegEventTimeBaseline): boolean {
  return left.size === right.size && [...left].every(([id, value]) => {
    const other = right.get(id);
    return !!other && value.start === other.start && value.end === other.end;
  });
}

/** Prepare one CommitTimes call, preserving time anchors until a document commit resets them. */
export function prepareAegTimeEdit(
  document: SharedSubtitleDocument,
  eventIDs: readonly string[],
  activeEventID: string,
  field: AegTimeField,
  documentVersion: number,
  selectionEventIDs: readonly string[] = eventIDs,
): { baseline: AegEventTimeBaseline; recordHistory: boolean } {
  const idsKey = timeEventIDsKey(eventIDs);
  const selectionKey = timeEventIDsKey(selectionEventIDs);
  const observed = createAegEventTimeBaseline(document, eventIDs);
  let session = aegTimeEditSessions.get(document);
  if (!session) {
    session = {
      idsKey,
      selectionKey,
      activeEventID,
      baseline: createAegEventTimeBaseline(document, eventIDs),
      observed,
      documentVersion,
      lastField: null,
    };
    aegTimeEditSessions.set(document, session);
  } else if (session.documentVersion !== documentVersion
    || (session.idsKey === idsKey && !sameTimeValues(session.observed, observed))) {
    // A non-time document commit (including audio submission) clears both anchors and undo coalescing.
    session = { idsKey, selectionKey, activeEventID, baseline: observed, observed, documentVersion, lastField: null };
    aegTimeEditSessions.set(document, session);
  } else if (session.idsKey !== idsKey || session.selectionKey !== selectionKey || session.activeEventID !== activeEventID) {
    // Selection changes clear initial_times; active-line changes reset undo coalescing.
    session = {
      ...session,
      idsKey,
      selectionKey,
      activeEventID,
      ...(session.idsKey !== idsKey || session.selectionKey !== selectionKey
        ? { baseline: observed, observed, documentVersion } : {}),
      ...(session.activeEventID !== activeEventID ? { lastField: null } : {}),
    };
    aegTimeEditSessions.set(document, session);
  }
  return { baseline: session.baseline, recordHistory: session.lastField !== field };
}

/** Mirror selection lifecycle events which occur between two time-field commits. */
export function observeAegTimeSelection(
  document: SharedSubtitleDocument,
  eventIDs: readonly string[],
  activeEventID: string,
  documentVersion: number,
  timeEventIDs: readonly string[] = eventIDs,
): void {
  const session = aegTimeEditSessions.get(document);
  if (!session) return;
  if (session.documentVersion !== documentVersion) {
    aegTimeEditSessions.delete(document);
    return;
  }

  const idsKey = timeEventIDsKey(timeEventIDs);
  const selectionKey = timeEventIDsKey(eventIDs);
  const selectionChanged = session.selectionKey !== selectionKey;
  const targetsChanged = session.idsKey !== idsKey;
  const activeChanged = session.activeEventID !== activeEventID;
  if (!selectionChanged && !targetsChanged && !activeChanged) return;

  if (selectionChanged || targetsChanged) {
    const observed = createAegEventTimeBaseline(document, timeEventIDs);
    session.idsKey = idsKey;
    session.selectionKey = selectionKey;
    session.baseline = observed;
    session.observed = observed;
  }
  if (activeChanged) session.lastField = null;
  session.activeEventID = activeEventID;
}

/** Finish after the shared document and its version have advanced. */
export function completeAegTimeEdit(
  document: SharedSubtitleDocument,
  eventIDs: readonly string[],
  field: AegTimeField,
  documentVersion: number,
): void {
  const session = aegTimeEditSessions.get(document);
  if (!session || session.idsKey !== timeEventIDsKey(eventIDs)) throw new Error("Aeg 时间编辑会话已失效");
  session.observed = createAegEventTimeBaseline(document, eventIDs);
  session.documentVersion = documentVersion;
  session.lastField = field;
}

export function resetAegTimeEditSession(document: SharedSubtitleDocument): void {
  aegTimeEditSessions.delete(document);
}

/** 先验证整个多选集合，再一次写入；一个坏字段或失效行都不会造成半提交。 */
export function applyAegEventFieldEdit(
  document: SharedSubtitleDocument,
  eventIDs: readonly string[],
  field: AegEventField,
  value: string,
  timeBaseline?: AegEventTimeBaseline,
): SharedAssEvent[] {
  const byID = new Map(document.events.map(event => [event.id, event]));
  const events = [...new Set(eventIDs)].map(id => {
    const event = byID.get(id);
    if (!event) throw new Error(`未知的 ASS 事件 ${id}`);
    return event;
  });
  if (!events.length) return [];

  let normalized = value;
  if (field === "start" || field === "end" || field === "duration") normalized = formatTimeValue(timeValue(value));
  else if (field === "layer" || field.startsWith("margin")) normalized = numberValue(value, field);
  else if (field === "style") {
    if (!document.styles.some(style => style.fields.name === value)) throw new Error(`未知的 ASS 样式 ${value}`);
  } else if (field === "comment") {
    if (value !== "true" && value !== "false") throw new Error("注释值无效");
  } else if (/[\r\n,]/.test(value)) throw new Error("ASS 元数据不能包含逗号或换行");

  const patches: { event: SharedAssEvent; fields: Record<string, string> }[] = events.map(event => {
    if (field === "start" || field === "end" || field === "duration") {
      const original = timeBaseline?.get(event.id) ?? { start: event.fields.start, end: event.fields.end };
      const start = timeValue(original.start);
      const end = timeValue(original.end);
      const next = timeValue(normalized);
      const fields: Record<string, string> = {};
      if (field === "start") { fields.start = normalized; fields.end = formatAegAssTime(Math.max(next, end)); }
      else if (field === "end") { fields.start = formatAegAssTime(Math.min(next, start)); fields.end = normalized; }
      else fields.end = formatTimeValue(timeValue(event.fields.start) + next);
      return { event, fields };
    }
    return { event, fields: { [field]: normalized } };
  });

  for (const { event, fields } of patches) {
    if (field === "comment") setAssEventKind(document, event.id, value === "true" ? "Comment" : "Dialogue");
    else updateAssEvent(document, event.id, { fields });
    if (timeBaseline && (field === "start" || field === "end" || field === "duration")) {
      const current = timeBaseline.get(event.id) ?? { start: event.fields.start, end: event.fields.end };
      timeBaseline.set(event.id, {
        start: field === "start" ? normalized : current.start,
        end: field === "start" ? current.end : fields.end ?? current.end,
      });
    }
  }
  if (field !== "start" && field !== "end" && field !== "duration") resetAegTimeEditSession(document);
  return events;
}

export function aegEventDuration(event: SharedAssEvent): string {
  try { return formatAegAssTime(Math.max(0, timeValue(event.fields.end) - timeValue(event.fields.start))); }
  catch { return "0:00:00.00"; }
}

/** f437ba4 默认配置 Subtitle/Character Limit。 */
export const AEG_CHARACTER_LIMIT = 40;
export interface AegCharacterCountOptions {
  ignoreWhitespace: boolean;
  ignorePunctuation: boolean;
}
export const DEFAULT_AEG_CHARACTER_COUNT_OPTIONS: AegCharacterCountOptions = {
  ignoreWhitespace: true,
  ignorePunctuation: true,
};

const characterSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

const countCharactersInRange = (text: string, options: AegCharacterCountOptions): number => {
  const segments = characterSegmenter
    ? [...characterSegmenter.segment(text)].map(part => part.segment)
    : Array.from(text);
  let count = 0;
  let previous = "";
  for (const segment of segments) {
    const first = Array.from(segment)[0] ?? "";
    const previousCharacter = previous;
    previous = first;
    if ((options.ignoreWhitespace && /\p{Z}/u.test(first))
      || (options.ignorePunctuation && /\p{P}/u.test(first))) continue;

    // libaegisub::CharacterCount treats ASS \n, \N and \h as whitespace only
    // when Ignore Whitespace is enabled. If punctuation is counted, its slash
    // is undone here so the complete command contributes zero characters.
    if (options.ignoreWhitespace && previousCharacter === "\\" && /[nNh]/.test(first)) {
      if (!options.ignorePunctuation) count--;
      continue;
    }
    count++;
  }
  return count;
};

const graphemeCount = countCharactersInRange;

/** f437ba4 `CharacterCount(text, IGNORE_BLOCKS | options)` used by Grid CPS. */
export function aegAssCharacterCount(text: string, options: AegCharacterCountOptions = DEFAULT_AEG_CHARACTER_COUNT_OPTIONS): number {
  let remaining = text;
  let count = 0;
  while (remaining.length) {
    const open = remaining.indexOf("{");
    if (open < 0) break;
    const close = remaining.indexOf("}");
    if (close < 0) break;
    if (open > 0) count += countCharactersInRange(remaining.slice(0, open), options);
    remaining = remaining.slice(close + 1);
  }
  if (remaining.length) count += countCharactersInRange(remaining, options);
  return count;
}

/** f437ba4 MaxLineLength：最长行、忽略覆写块/绘图，空白/标点按选项计数。 */
export function aegEventCharacterCount(text: string, options: AegCharacterCountOptions = DEFAULT_AEG_CHARACTER_COUNT_OPTIONS): number {
  let longest = 0;
  let current = 0;
  let drawing = false;
  for (let position = 0; position < text.length;) {
    if (text[position] === "{") {
      const end = text.indexOf("}", position + 1);
      if (end >= 0) {
        const block = text.slice(position + 1, end);
        // MarkDrawings 只改变后续正文的类型，不把标签本身计入长度。
        for (const tag of block.matchAll(/\\p(?=[0-9-]|\\|$)([^\\]*)/g))
          drawing = /^[0-9]+$/.test(tag[1]) && /[1-9]/.test(tag[1]);
        position = end + 1;
        continue;
      }
    }
    if (text[position] === "\\" && /[Nnh]/.test(text[position + 1] ?? "")) {
      if (text[position + 1] === "h") {
        if (!options.ignoreWhitespace) current++;
      } else {
        longest = Math.max(longest, current);
        current = 0;
      }
      position += 2;
      continue;
    }
    let next = position + 1;
    while (next < text.length && text[next] !== "{" && !(text[next] === "\\" && /[Nnh]/.test(text[next + 1] ?? ""))) next++;
    if (!drawing) current += graphemeCount(text.slice(position, next), options);
    position = next;
  }
  return Math.max(longest, current);
}

/** 与 SubsEditBox::CommitText 相同，编辑框内容覆盖整个选择集，而非仅活动行。 */
export function applyAegEventTextEdit(document: SharedSubtitleDocument, eventIDs: readonly string[], text: string): SharedAssEvent[] {
  const byID = new Map(document.events.map(event => [event.id, event]));
  const events = [...new Set(eventIDs)].map(id => {
    const event = byID.get(id);
    if (!event) throw new Error(`未知的 ASS 事件 ${id}`);
    return event;
  });
  for (const event of events) updateAssEvent(document, event.id, { text });
  resetAegTimeEditSession(document);
  return events;
}

/** 对应 grid/line/next/create 在末行创建空白 Dialogue 的默认字段。 */
export function createAegNextEvent(document: SharedSubtitleDocument, after: SharedAssEvent, durationMs = 3000): SharedAssEvent {
  const start = timeValue(after.fields.end);
  const fields = {
    layer: "0", start: formatAegAssTime(start), end: formatAegAssTime(start + durationMs / 1000),
    style: after.fields.style ?? "Default", name: "", marginl: "0", marginr: "0", marginv: "0", effect: "",
  };
  const [event] = appendAssEventCopies(document, after.id, [{
    kind: "Dialogue", format: after.format, fields, text: "", prefix: "Dialogue: ", rawValues: [], ending: after.ending,
  }]);
  // appendAssEventCopies 使用目标行的 Prefix，当前行可能是 Comment。
  setAssEventKind(document, event.id, "Dialogue");
  return event;
}

export interface AegTimeOverwrite { value: string; caret: number; }
export type AegTimeInputKeyAction =
  | { type: "overwrite"; value: string; caret: number }
  | { type: "commit" }
  | { type: "copy" }
  | { type: "block" }
  | { type: "native" };

/** Keyboard policy for TimeEdit; browser input remains responsible for navigation and paste events. */
export function aegTimeInputKeyAction(
  value: string,
  caret: number,
  key: string,
  modifiers: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {},
): AegTimeInputKeyAction {
  if (modifiers.ctrlKey || modifiers.metaKey) {
    const shortcut = key.toLowerCase();
    if (shortcut === "c" || shortcut === "x") return { type: "copy" };
    return { type: "native" };
  }
  if (modifiers.altKey) return { type: "native" };
  if (key === "Enter") return { type: "commit" };
  const overwrite = aegTimeOverwrite(value, caret, key);
  if (overwrite) return { type: "overwrite", ...overwrite };
  return key.length === 1 ? { type: "block" } : { type: "native" };
}

/** SubsTextEditCtrl::Paste 将系统剪贴板中的每种换行统一成 ASS 硬换行。 */
export function normalizeAegTextPaste(value: string): string {
  return value.replace(/\r\n|\r|\n/g, "\\N");
}

/** 对照 TimeEdit::OnChar/OnKeyDown：固定位置覆盖数字，自动跨过分隔符。 */
export function aegTimeOverwrite(value: string, caret: number, key: string): AegTimeOverwrite | null {
  if (key === "Backspace") return { value, caret: Math.max(0, caret - 1) };
  if (key === "Delete") return { value, caret };
  if (!/^[0-9:;.,]$/.test(key)) return null;
  const position = ":.,".includes(value[caret] ?? "") ? caret + 1 : caret;
  if (position >= value.length) return { value, caret };
  if (":;.,".includes(key)) return { value, caret: position };
  const changed = value.slice(0, position) + key + value.slice(position + 1);
  const normalized = normalizeAegTimeValue(changed);
  return normalized === null ? null : { value: normalized, caret: position + 1 };
}
