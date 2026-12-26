import {
  updateAssEvent,
  type SharedAssEvent,
  type SharedSubtitleDocument,
} from "../subtitles/sharedDocument.ts";
import { visibleAegGridRows, type AegGridState } from "./aegGrid.ts";
import type { AegCommandHandlerRegistration, AegCommandID } from "./aegCommands.ts";

export type AegFindReplaceField = "text" | "style" | "actor" | "effect";
export type AegFindReplaceScope = "all" | "selected";
export type AegFindReplaceAction = "find-next" | "replace-next" | "replace-all";

export class AegFindReplacePatternError extends Error {
  constructor() {
    super("Invalid regular expression for Aeg Find/Replace.");
    this.name = "AegFindReplacePatternError";
  }
}

export function getAegFindReplaceErrorFeedback(error: unknown): { message: string; sticky: boolean } {
  if (error instanceof AegFindReplacePatternError) {
    return { message: "正则表达式无效，请检查括号、转义符等写法。", sticky: false };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return { message: `查找替换失败：${detail}`, sticky: true };
}

export interface AegFindReplaceOptions {
  find: string;
  replace: string;
  field: AegFindReplaceField;
  limitTo: AegFindReplaceScope;
  matchCase: boolean;
  useRegex: boolean;
  ignoreComments: boolean;
  skipTags: boolean;
}

export type AegFindReplacePreferences = Omit<AegFindReplaceOptions, "find" | "replace">;

export interface AegFindReplaceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface AegFindReplaceContext {
  document: SharedSubtitleDocument;
  grid: AegGridState;
  textSelection?: { start: number; end: number };
  beforeEdit?: (changes: readonly AegFindReplaceChangedEvent[]) => void;
}

export interface AegFindReplaceTextSelection {
  eventID: string;
  start: number;
  end: number;
}

export interface AegFindReplaceChangedEvent {
  eventID: string;
  field: AegFindReplaceField;
  oldValue: string;
  newValue: string;
}

export interface AegFindReplaceResult {
  changed: boolean;
  count: number;
  activeEventID: string | null;
  selectedEventIDs: Set<string>;
  selectionAnchorEventID: string | null;
  textSelection?: AegFindReplaceTextSelection;
  changedEvents: AegFindReplaceChangedEvent[];
  message: string;
}

const STORAGE_KEY = "nonoka.aeg.find-replace.v1";
const HISTORY_LIMIT = 16;
const DEFAULT_PREFERENCES: AegFindReplacePreferences = {
  field: "text", limitTo: "all", matchCase: false, useRegex: false,
  ignoreComments: false, skipTags: false,
};

interface PersistedFindReplaceState {
  version: 1;
  preferences: AegFindReplacePreferences;
  findHistory: string[];
  replaceHistory: string[];
}

const validField = (value: unknown): value is AegFindReplaceField =>
  value === "text" || value === "style" || value === "actor" || value === "effect";
const validScope = (value: unknown): value is AegFindReplaceScope => value === "all" || value === "selected";

function normalizePreferences(value: unknown): AegFindReplacePreferences {
  if (!value || typeof value !== "object") return { ...DEFAULT_PREFERENCES };
  const candidate = value as Partial<AegFindReplacePreferences>;
  return {
    field: validField(candidate.field) ? candidate.field : DEFAULT_PREFERENCES.field,
    limitTo: validScope(candidate.limitTo) ? candidate.limitTo : DEFAULT_PREFERENCES.limitTo,
    matchCase: candidate.matchCase === true,
    useRegex: candidate.useRegex === true,
    ignoreComments: candidate.ignoreComments === true,
    skipTags: candidate.skipTags === true,
  };
}

function cleanHistory(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").slice(0, HISTORY_LIMIT);
}

function readState(storage?: AegFindReplaceStorage): PersistedFindReplaceState {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (raw) {
      const value = JSON.parse(raw) as Partial<PersistedFindReplaceState>;
      return {
        version: 1,
        preferences: normalizePreferences(value.preferences),
        findHistory: cleanHistory(value.findHistory),
        replaceHistory: cleanHistory(value.replaceHistory),
      };
    }
  } catch { /* A session still works if browser storage is unavailable or corrupt. */ }
  return { version: 1, preferences: { ...DEFAULT_PREFERENCES }, findHistory: [], replaceHistory: [] };
}

function saveState(storage: AegFindReplaceStorage | undefined, state: PersistedFindReplaceState) {
  try { storage?.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* Keep the in-memory history for this session. */ }
}

function remember(history: string[], value: string): string[] {
  if (!value) return history;
  return [value, ...history.filter(item => item !== value)].slice(0, HISTORY_LIMIT);
}

interface IndexedText {
  text: string;
  starts: number[];
  ends: number[];
}

function foldCase(value: string): string {
  // Upper-then-lower supplies Unicode expansions (for example, ß → ss) and
  // canonical sigma folding. Dotless i is the notable default-fold exception.
  return Array.from(value, character => character === "\u0131"
    ? character : character.toUpperCase().toLowerCase()).join("");
}

function indexedField(value: string, skipTags: boolean, insensitive: boolean): IndexedText {
  let text = "";
  const starts: number[] = [];
  const ends: number[] = [];
  for (let index = 0; index < value.length;) {
    if (skipTags && value[index] === "{") {
      const close = value.indexOf("}", index + 1);
      if (close >= 0) { index = close + 1; continue; }
    }
    const codePoint = value.codePointAt(index)!;
    const rawCharacter = String.fromCodePoint(codePoint);
    const end = index + rawCharacter.length;
    const mapped = insensitive ? foldCase(rawCharacter) : rawCharacter;
    text += mapped;
    for (let offset = 0; offset < mapped.length; offset++) {
      starts.push(index);
      ends.push(end);
    }
    index = end;
  }
  return { text, starts, ends };
}

interface MatchRange { start: number; end: number; matchedText?: string; }

function indexedStartAt(indexed: IndexedText, rawStart: number): number {
  if (rawStart <= 0) return 0;
  const index = indexed.starts.findIndex(start => start >= rawStart);
  return index < 0 ? indexed.text.length : index;
}

function withoutBeginningOfLineAnchors(source: string): string {
  let result = "";
  let escaped = false;
  let inCharacterClass = false;
  for (const character of source) {
    if (escaped) {
      result += character;
      escaped = false;
    } else if (character === "\\") {
      result += character;
      escaped = true;
    } else if (character === "[") {
      result += character;
      inCharacterClass = true;
    } else if (character === "]" && inCharacterClass) {
      result += character;
      inCharacterClass = false;
    } else if (character === "^" && !inCharacterClass) {
      // Aeg passes match_not_bol for a suffix that starts after offset zero.
      result += "(?!)";
    } else {
      result += character;
    }
  }
  return result;
}

function findMatches(value: string, options: AegFindReplaceOptions, rawStart = 0): MatchRange[] {
  if (!options.find) return [];
  const indexed = indexedField(value, options.field === "text" && options.skipTags, !options.matchCase && !options.useRegex);
  if (!indexed.text && !options.useRegex) return [];
  const searchStart = indexedStartAt(indexed, rawStart);
  const searchText = indexed.text.slice(searchStart);
  if (options.useRegex) {
    const flags = `${options.matchCase ? "u" : "iu"}g`;
    const source = rawStart > 0 ? withoutBeginningOfLineAnchors(options.find) : options.find;
    const expression = new RegExp(source, flags);
    const matches: MatchRange[] = [];
    for (const match of searchText.matchAll(expression)) {
      const startAt = searchStart + (match.index ?? 0);
      const endAt = startAt + match[0].length;
      if (endAt === startAt) {
        const boundary = indexed.starts[startAt] ?? value.length;
        matches.push({ start: boundary, end: boundary, matchedText: match[0] });
      } else if (indexed.starts[startAt] !== undefined && indexed.ends[endAt - 1] !== undefined) {
        matches.push({ start: indexed.starts[startAt], end: indexed.ends[endAt - 1], matchedText: match[0] });
      }
    }
    return matches;
  }

  const needle = options.matchCase ? options.find : foldCase(options.find);
  if (!needle) return [];
  const matches: MatchRange[] = [];
  let cursor = 0;
  while (cursor <= searchText.length - needle.length) {
    const found = searchText.indexOf(needle, cursor);
    if (found < 0) break;
    const startAt = searchStart + found;
    const last = startAt + needle.length - 1;
    if (indexed.starts[startAt] !== undefined && indexed.ends[last] !== undefined) {
      const start = indexed.starts[startAt];
      const end = indexed.ends[last];
      const previous = matches.at(-1);
      if (!previous || start >= previous.end) matches.push({ start, end });
    }
    cursor = found + Math.max(1, needle.length);
  }
  return matches;
}

function fieldKey(field: AegFindReplaceField): string {
  return field === "actor" ? "name" : field;
}

function valueFor(event: SharedAssEvent, field: AegFindReplaceField): string {
  return field === "text" ? event.text : event.fields[fieldKey(field)] ?? "";
}

function resultFromGrid(context: AegFindReplaceContext, values: Partial<AegFindReplaceResult> = {}): AegFindReplaceResult {
  return {
    changed: false, count: 0,
    activeEventID: context.grid.activeEventID,
    selectedEventIDs: new Set(context.grid.selectedEventIDs),
    selectionAnchorEventID: context.grid.selectionAnchorEventID,
    changedEvents: [], message: "",
    ...values,
  };
}

function scopedRows(context: AegFindReplaceContext, options: AegFindReplaceOptions, action: AegFindReplaceAction) {
  const rows = visibleAegGridRows(context.document, context.grid);
  const selectedOnly = options.limitTo === "selected" && action === "replace-all";
  return selectedOnly ? rows.filter(event => context.grid.selectedEventIDs.has(event.id)) : rows;
}

function orderedFromActive<T extends { id: string }>(items: T[], activeID: string | null, startAfter: boolean): T[] {
  if (!items.length) return [];
  const index = items.findIndex(item => item.id === activeID);
  const first = index < 0 ? 0 : (index + (startAfter ? 1 : 0)) % items.length;
  return [...items.slice(first), ...items.slice(0, first)];
}

function nextMatch(
  rows: SharedAssEvent[],
  context: AegFindReplaceContext,
  options: AegFindReplaceOptions,
  mode: "find-next" | "replace-next",
): { event: SharedAssEvent; range: MatchRange } | null {
  const selectedOnly = options.limitTo === "selected" && context.grid.selectedEventIDs.size > 1;
  const eligible = rows.filter(event =>
    (!selectedOnly || context.grid.selectedEventIDs.has(event.id))
    && (!options.ignoreComments || event.kind !== "Comment"));
  const eligibleIDs = new Set(eligible.map(event => event.id));
  const textSearch = options.field === "text";
  const activeLineSearch = textSearch || mode === "replace-next";
  const ordered = orderedFromActive(rows, context.grid.activeEventID, !activeLineSearch)
    .filter(event => eligibleIDs.has(event.id));
  for (const event of ordered) {
    const activeTextSearch = activeLineSearch && textSearch && event.id === context.grid.activeEventID;
    const cursor = activeTextSearch
      ? Math.max(0, mode === "replace-next"
        ? context.textSelection?.start ?? 0 : context.textSelection?.end ?? 0)
      : 0;
    const match = findMatches(valueFor(event, options.field), options, cursor)[0];
    if (match) return { event, range: match };
  }
  return null;
}

function replaceRange(value: string, range: MatchRange, replacement: string, options: AegFindReplaceOptions): string {
  if (options.useRegex) {
    const expression = new RegExp(options.find, options.matchCase ? "u" : "iu");
    const matchText = value.slice(range.start, range.end);
    const match = expression.exec(matchText);
    const expanded = match ? matchText.replace(expression, replacement) : matchText;
    return value.slice(0, range.start) + expanded + value.slice(range.end);
  }
  return value.slice(0, range.start) + replacement + value.slice(range.end);
}

function makeResult(
  context: AegFindReplaceContext,
  event: SharedAssEvent,
  range: MatchRange,
  options: AegFindReplaceOptions,
  selectedMulti: boolean,
): AegFindReplaceResult {
  const result = resultFromGrid(context, {
    activeEventID: event.id,
    textSelection: options.field === "text" ? { eventID: event.id, start: range.start, end: range.end } : undefined,
    message: "已找到匹配项。",
  });
  if (!selectedMulti) result.selectedEventIDs = new Set([event.id]);
  if (!selectedMulti) result.selectionAnchorEventID = event.id;
  return result;
}

function applyChanges(
  context: AegFindReplaceContext,
  options: AegFindReplaceOptions,
  proposed: Map<string, string>,
): AegFindReplaceChangedEvent[] {
  const changedEvents: AegFindReplaceChangedEvent[] = [];
  const byID = new Map(context.document.events.map(event => [event.id, event]));
  for (const [eventID, newValue] of proposed) {
    const event = byID.get(eventID);
    if (!event) continue;
    const oldValue = valueFor(event, options.field);
    if (oldValue === newValue) continue;
    changedEvents.push({ eventID, field: options.field, oldValue, newValue });
  }
  if (!changedEvents.length) return changedEvents;
  context.beforeEdit?.(changedEvents);
  for (const change of changedEvents) {
    if (change.field === "text") updateAssEvent(context.document, change.eventID, { text: change.newValue });
    else updateAssEvent(context.document, change.eventID, { fields: { [fieldKey(change.field)]: change.newValue } });
  }
  return changedEvents;
}

function nextFieldMatchAfterReplacement(
  rows: SharedAssEvent[],
  context: AegFindReplaceContext,
  options: AegFindReplaceOptions,
  eventID: string,
  startAt: number,
): { event: SharedAssEvent; range: MatchRange } | null {
  const selectedOnly = options.limitTo === "selected" && context.grid.selectedEventIDs.size > 1;
  const eligible = rows.filter(event =>
    (!selectedOnly || context.grid.selectedEventIDs.has(event.id))
    && (!options.ignoreComments || event.kind !== "Comment"));
  const eligibleIDs = new Set(eligible.map(event => event.id));
  const active = eligible.find(event => event.id === eventID);
  if (active) {
    const nextInField = findMatches(valueFor(active, options.field), options, startAt)[0];
    if (nextInField) return { event: active, range: nextInField };
  }

  for (const event of orderedFromActive(rows, eventID, true)) {
    if (event.id === eventID) break;
    if (!eligibleIDs.has(event.id)) continue;
    const next = findMatches(valueFor(event, options.field), options)[0];
    if (next) return { event, range: next };
  }
  return null;
}

function replaceAllField(value: string, options: AegFindReplaceOptions): { value: string; count: number } {
  if (options.useRegex) {
    // Aeg uses the configured matcher as an eligibility gate, then applies the
    // regex replacement to the raw field. This lets a qualifying Text Event
    // also replace matching override-tag content.
    if (!findMatches(value, options).length) return { value, count: 0 };
    const expression = new RegExp(options.find, `${options.matchCase ? "u" : "iu"}g`);
    const count = [...value.matchAll(expression)].length;
    return { value: value.replace(expression, options.replace), count };
  }
  const matches = findMatches(value, options);
  if (!matches.length) return { value, count: 0 };
  let result = value;
  for (const match of [...matches].reverse()) {
    let replacement = options.replace;
    if (options.useRegex) {
      const rawMatch = value.slice(match.start, match.end);
      const expression = new RegExp(options.find, options.matchCase ? "u" : "iu");
      const actual = (match.matchedText ?? rawMatch).match(expression);
      if (actual) replacement = actual[0].replace(expression, options.replace);
    }
    result = result.slice(0, match.start) + replacement + result.slice(match.end);
  }
  return { value: result, count: matches.length };
}

function runAction(
  action: AegFindReplaceAction,
  options: AegFindReplaceOptions,
  context: AegFindReplaceContext,
): AegFindReplaceResult {
  const rows = scopedRows(context, options, action);
  const selectedMulti = options.limitTo === "selected" && context.grid.selectedEventIDs.size > 1
    && action !== "replace-all";

  if (action === "find-next") {
    const match = nextMatch(rows, context, options, "find-next");
    if (!match) return resultFromGrid(context, { message: options.find ? "未找到匹配项。" : "请输入查找内容。" });
    return makeResult(context, match.event, match.range, options, selectedMulti);
  }

  if (action === "replace-all") {
    const proposed = new Map<string, string>();
    let count = 0;
    for (const event of rows) {
      if (options.ignoreComments && event.kind === "Comment") continue;
      const oldValue = valueFor(event, options.field);
      const next = replaceAllField(oldValue, options);
      if (next.count > 0) count += next.count;
      if (next.value !== oldValue) proposed.set(event.id, next.value);
    }
    const changedEvents = applyChanges(context, options, proposed);
    return resultFromGrid(context, {
      changed: changedEvents.length > 0, count,
      changedEvents,
      message: count ? `已替换 ${count} 处。` : "没有可替换的匹配项。",
    });
  }

  // Text Replace Next first replaces only an exact current selection. Otherwise
  // it selects the next match, matching Aeg's two-step Replace Next behavior.
  if (options.field === "text" && context.grid.activeEventID) {
    const active = rows.find(event => event.id === context.grid.activeEventID);
    if (active) {
      const selection = context.textSelection ?? { start: 0, end: 0 };
      const selectedMatch = findMatches(valueFor(active, options.field), options, selection.start)
        .find(match => match.start === selection.start && match.end === selection.end);
      if (selectedMatch) {
        const oldValue = valueFor(active, options.field);
        const newValue = replaceRange(oldValue, selectedMatch, options.replace, options);
        const insertedLength = newValue.length - (oldValue.length - (selectedMatch.end - selectedMatch.start));
        const changedEvents = applyChanges(context, options, new Map([[active.id, newValue]]));
        const nextContext = { ...context, textSelection: { start: selectedMatch.start + insertedLength, end: selectedMatch.start + insertedLength } };
        const next = nextMatch(rows, nextContext, options, "find-next");
        const result = next
          ? makeResult(context, next.event, next.range, options, selectedMulti)
          : resultFromGrid(context, {
            activeEventID: active.id,
            textSelection: { eventID: active.id, start: selectedMatch.start, end: selectedMatch.start + insertedLength },
            message: "已替换当前匹配项。",
          });
        result.changed = changedEvents.length > 0;
        result.count = changedEvents.length ? 1 : 0;
        result.changedEvents = changedEvents;
        result.message = changedEvents.length
          ? (next ? "已替换当前项，已选中下一处。" : "已替换当前匹配项。")
          : "替换内容与当前文本相同。";
        return result;
      }
    }
  }

  const match = nextMatch(rows, context, options, "replace-next");
  if (!match) return resultFromGrid(context, { message: options.find ? "未找到匹配项。" : "请输入查找内容。" });
  if (options.field === "text") return makeResult(context, match.event, match.range, options, selectedMulti);
  if (match.event.id !== context.grid.activeEventID) {
    return makeResult(context, match.event, match.range, options, selectedMulti);
  }

  const oldValue = valueFor(match.event, options.field);
  const newValue = replaceRange(oldValue, match.range, options.replace, options);
  const changedEvents = applyChanges(context, options, new Map([[match.event.id, newValue]]));
  const insertedLength = newValue.length - (oldValue.length - (match.range.end - match.range.start));
  const next = nextFieldMatchAfterReplacement(rows, context, options, match.event.id,
    match.range.start + insertedLength);
  const result = next
    ? makeResult(context, next.event, next.range, options, selectedMulti)
    : resultFromGrid(context, { activeEventID: match.event.id });
  result.changed = changedEvents.length > 0;
  result.count = changedEvents.length ? 1 : 0;
  result.changedEvents = changedEvents;
  result.message = changedEvents.length
    ? (next ? "已替换当前项，已选中下一处。" : "已替换当前匹配项。")
    : "替换内容与当前值相同。";
  if (!selectedMulti && !next) {
    result.selectedEventIDs = new Set([match.event.id]);
    result.selectionAnchorEventID = match.event.id;
  }
  return result;
}

export function createAegFindReplaceWorkflow(storage?: AegFindReplaceStorage) {
  const state = readState(storage);
  let activeOptions: AegFindReplaceOptions | null = null;

  const persist = () => saveState(storage, state);
  const rememberOptions = (dialog: "find" | "replace", options: AegFindReplaceOptions) => {
    state.preferences = normalizePreferences(options);
    state.findHistory = remember(state.findHistory, options.find);
    if (dialog === "replace") state.replaceHistory = remember(state.replaceHistory, options.replace);
    persist();
  };

  return {
    getPreferences: () => ({ ...state.preferences }),
    getHistory: (kind: "find" | "replace") => [...(kind === "find" ? state.findHistory : state.replaceHistory)],
    getActiveOptions: () => activeOptions ? { ...activeOptions } : null,
    execute(dialog: "find" | "replace", options: AegFindReplaceOptions, context: AegFindReplaceContext,
      action: AegFindReplaceAction): AegFindReplaceResult {
      if (!options.find) return resultFromGrid(context, { message: "请输入查找内容。" });
      // Compile before remembering so invalid regular expressions never enter MRU.
      if (options.useRegex) {
        try {
          new RegExp(options.find, `${options.matchCase ? "u" : "iu"}g`);
        } catch (error) {
          if (error instanceof SyntaxError) throw new AegFindReplacePatternError();
          throw error;
        }
      }
      const result = runAction(action, options, context);
      rememberOptions(dialog, options);
      activeOptions = { ...options };
      return result;
    },
    findNext(context: AegFindReplaceContext): AegFindReplaceResult | null {
      if (!activeOptions?.find) return null;
      return runAction("find-next", activeOptions, context);
    },
    selectResult(context: AegFindReplaceContext, result: AegFindReplaceResult) {
      const visibleIDs = new Set(visibleAegGridRows(context.document, context.grid).map(event => event.id));
      if (!result.activeEventID || !visibleIDs.has(result.activeEventID)) return false;
      context.grid.activeEventID = result.activeEventID;
      context.grid.selectedEventIDs = new Set([...result.selectedEventIDs].filter(id => visibleIDs.has(id)));
      context.grid.selectionAnchorEventID = result.selectionAnchorEventID && visibleIDs.has(result.selectionAnchorEventID)
        ? result.selectionAnchorEventID : result.activeEventID;
      return true;
    },
  };
}

export function findReplaceStyleChangedEventIDs(result: Pick<AegFindReplaceResult, "changedEvents">): Set<string> {
  return new Set(result.changedEvents
    .filter(change => change.field === "style" && change.oldValue !== change.newValue)
    .map(change => change.eventID));
}

export interface AegFindReplaceCommandHost {
  register(id: AegCommandID, handler: AegCommandHandlerRegistration): () => void;
  open(dialog: "find" | "replace"): void;
  getContext(): AegFindReplaceContext;
  afterAction(result: AegFindReplaceResult): void;
  stopVideo(): void;
}

/** Register the three real Aeg command entry points against the editor-owned document. */
export function registerAegFindReplaceCommands(workflow: ReturnType<typeof createAegFindReplaceWorkflow>, host: AegFindReplaceCommandHost) {
  const openFind = () => { host.stopVideo(); host.open("find"); };
  const openReplace = () => { host.stopVideo(); host.open("replace"); };
  const findNext = () => {
    host.stopVideo();
    const result = workflow.findNext(host.getContext());
    if (!result) { host.open("find"); return; }
    host.afterAction(result);
  };
  return [
    host.register("subtitle/find", { execute: openFind }),
    host.register("edit/find_replace", { execute: openReplace }),
    host.register("subtitle/find/next", { execute: findNext }),
  ];
}
