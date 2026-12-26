import type { WordTiming } from "../subtitles/karaoke.ts";
import type { SharedAssEvent, SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import { applyAegEventTextEdit } from "./aegEventFields.ts";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type AegKaraokeTagType = "\\k" | "\\kf" | "\\ko";

export interface AegKaraokeSyllable {
  text: string;
  /** Raw ASS content owned by this syllable, retained when K tags are rewritten. */
  rawText: string;
  startTime: number;
  endTime: number;
  tagType: AegKaraokeTagType;
}

export interface AegKaraokeDraft {
  sourceText: string;
  startTime: number;
  endTime: number;
  hasExplicitK: boolean;
  syllables: AegKaraokeSyllable[];
}

/** Commit a proposal only to the active writable Event, recording one undo point first. */
export function commitAegKaraokeText(
  document: SharedSubtitleDocument,
  targetEventID: string | null,
  activeEventID: string | null,
  editable: boolean,
  text: string,
  onBeforeCommit: () => void,
): { ok: boolean; changes: SharedAssEvent[] } {
  if (!editable || !targetEventID || targetEventID !== activeEventID) return { ok: false, changes: [] };
  const matches = document.events.filter(event => event.id === targetEventID);
  if (matches.length !== 1) return { ok: false, changes: [] };
  const target = matches[0];
  if (target.text === text) return { ok: true, changes: [] };
  onBeforeCommit();
  return { ok: true, changes: applyAegEventTextEdit(document, [targetEventID], text) };
}

interface RawGlyph { text: string; rawText: string }
type AssTextToken = { kind: "plain"; raw: string } | { kind: "override"; raw: string; body: string };

function isEscapedBrace(text: string, position: number): boolean {
  let slashes = 0;
  for (let index = position - 1; index >= 0 && text[index] === "\\"; index--) slashes++;
  return slashes % 2 === 1;
}

function tokenizeAssText(text: string): AssTextToken[] {
  const tokens: AssTextToken[] = [];
  let plainStart = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== "{" || isEscapedBrace(text, index)) continue;
    let close = index + 1;
    while (close < text.length && (text[close] !== "}" || isEscapedBrace(text, close))) close++;
    if (close === text.length) continue;
    if (index > plainStart) tokens.push({ kind: "plain", raw: text.slice(plainStart, index) });
    tokens.push({ kind: "override", raw: text.slice(index, close + 1), body: text.slice(index + 1, close) });
    index = close;
    plainStart = close + 1;
  }
  if (plainStart < text.length) tokens.push({ kind: "plain", raw: text.slice(plainStart) });
  return tokens;
}

/** Keep ASS text escapes atomic and use the same grapheme boundaries as Aeg's ICU BreakIterator. */
function unicodeAtoms(text: string): string[] {
  const atoms: string[] = [];
  let chunkStart = 0;
  for (let index = 0; index < text.length;) {
    if (text[index] !== "\\" || !/[Nnh{}\\]/.test(text[index + 1] ?? "")) {
      index++;
      continue;
    }
    if (index > chunkStart) {
      atoms.push(...Array.from(graphemeSegmenter.segment(text.slice(chunkStart, index)), part => part.segment));
    }
    atoms.push(text.slice(index, index + 2));
    index += 2;
    chunkStart = index;
  }
  if (chunkStart < text.length) {
    atoms.push(...Array.from(graphemeSegmenter.segment(text.slice(chunkStart)), part => part.segment));
  }
  return atoms;
}

/** Visible lyric units: Unicode graphemes, with spaces attached to the preceding unit. */
export function aegKaraokeGlyphs(text: string): string[] {
  const glyphs: string[] = [];
  for (const atom of unicodeAtoms(text.replace(/\r/g, "").replace(/\n/g, " "))) {
    if (/^\s+$/u.test(atom)) {
      if (glyphs.length) glyphs[glyphs.length - 1] += atom;
    } else {
      glyphs.push(atom);
    }
  }
  return glyphs;
}

/** Display and split offsets retain each visible whitespace grapheme as part of the lyric line. */
export function aegKaraokeStripGlyphs(text: string): string[] {
  return unicodeAtoms(text.replace(/\r/g, "").replace(/\n/g, " "));
}

/** Split top-level override tags while keeping slashes inside transform arguments intact. */
function overrideItems(body: string): string[] {
  const items: string[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    const start = cursor;
    if (body[cursor] !== "\\") {
      while (cursor < body.length && body[cursor] !== "\\") cursor++;
    } else {
      cursor++;
      let parentheses = 0;
      while (cursor < body.length) {
        const character = body[cursor];
        if (character === "(") parentheses++;
        else if (character === ")") parentheses = Math.max(0, parentheses - 1);
        else if (character === "\\" && parentheses === 0) break;
        cursor++;
      }
    }
    items.push(body.slice(start, cursor));
  }
  return items;
}

function karaokeTag(item: string): { tagType: AegKaraokeTagType; durationMs: number } | null {
  const match = /^\\(kf|ko|k|K)\s*(?:\(\s*(\+?\d+)\s*\)|(\+?\d+))\s*$/.exec(item);
  if (!match) return null;
  const tagType: AegKaraokeTagType = match[1] === "K" ? "\\kf" : `\\${match[1]}` as AegKaraokeTagType;
  return { tagType, durationMs: Number(match[2] ?? match[3]) * 10 };
}

function parseExplicitK(text: string, startTime: number): AegKaraokeSyllable[] | null {
  let current: AegKaraokeSyllable = {
    text: "", rawText: "", startTime, endTime: startTime, tagType: "\\k",
  };
  const syllables: AegKaraokeSyllable[] = [];
  let foundKaraokeTag = false;

  for (const token of tokenizeAssText(text)) {
    if (token.kind === "plain") {
      current.rawText += token.raw;
      continue;
    }

    let nonKaraokeTags: string[] = [];
    const appendNonKaraokeTags = () => {
      if (nonKaraokeTags.length) current.rawText += `{${nonKaraokeTags.join("")}}`;
      nonKaraokeTags = [];
    };
    for (const item of overrideItems(token.body)) {
      const karaoke = karaokeTag(item);
      if (!karaoke) {
        nonKaraokeTags.push(item);
        continue;
      }

      appendNonKaraokeTags();
      foundKaraokeTag = true;
      current.text = visibleText(current.rawText);
      if (current.endTime > current.startTime || current.text.length > 0) {
        syllables.push(current);
        current = {
          text: "", rawText: "", startTime: current.endTime, endTime: current.endTime, tagType: "\\k",
        };
      }
      current.tagType = karaoke.tagType;
      current.endTime = Number((current.startTime + karaoke.durationMs / 1000).toFixed(3));
    }
    appendNonKaraokeTags();
  }

  if (!foundKaraokeTag) return null;
  current.text = visibleText(current.rawText);
  syllables.push(current);
  return syllables;
}

export function hasExplicitAegKaraokeTags(text: string): boolean {
  return parseExplicitK(text, 0) !== null;
}

function readAssGlyphs(rawText: string, preserveWhitespace = false): { glyphs: RawGlyph[]; trailingRaw: string } {
  const glyphs: RawGlyph[] = [];
  let pending = "";
  let drawingLevel = 0;
  for (const token of tokenizeAssText(rawText)) {
    if (token.kind === "override") {
      pending += token.raw;
      for (const item of overrideItems(token.body)) {
        const drawing = /^\\p([+-]?\d+)$/.exec(item);
        if (drawing) drawingLevel = Math.max(0, Number(drawing[1]));
      }
      continue;
    }
    for (const character of unicodeAtoms(token.raw)) {
      if (drawingLevel > 0) {
        pending += character;
      } else if (/^\s$/u.test(character)) {
        if (preserveWhitespace) {
          glyphs.push({ text: character, rawText: pending + character });
          pending = "";
        } else if (glyphs.length) {
          glyphs[glyphs.length - 1].text += character;
          glyphs[glyphs.length - 1].rawText += pending + character;
          pending = "";
        } else {
          pending += character;
        }
      } else {
        glyphs.push({ text: character, rawText: pending + character });
        pending = "";
      }
    }
  }
  return { glyphs, trailingRaw: pending };
}

function assGlyphs(rawText: string, preserveWhitespace = false): RawGlyph[] {
  const { glyphs, trailingRaw } = readAssGlyphs(rawText, preserveWhitespace);
  if (trailingRaw) {
    if (glyphs.length) glyphs[glyphs.length - 1].rawText += trailingRaw;
    else glyphs.push({ text: "", rawText: trailingRaw });
  }
  return glyphs;
}

function suggestionTextUnits(rawText: string): RawGlyph[] {
  const { glyphs, trailingRaw } = readAssGlyphs(rawText, true);
  if (trailingRaw) {
    if (glyphs.length) glyphs[glyphs.length - 1].rawText += trailingRaw;
    else glyphs.push({ text: "", rawText: trailingRaw });
  }

  type Unit = RawGlyph & { kind: "space" | "cjk" | "word" | "punctuation" | "other" };
  const grouped: Unit[] = [];
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
  const word = /^[\p{L}\p{M}\p{N}\u200c\u200d]+$/u;
  const punctuation = /^\p{P}+$/u;
  const wordJoiner = /^['’\-]$/u;
  for (let index = 0; index < glyphs.length; index++) {
    const glyph = glyphs[index];
    if (/^\s+$/u.test(glyph.text)) {
      const previous = grouped.at(-1);
      if (previous?.kind === "space") {
        previous.text += glyph.text;
        previous.rawText += glyph.rawText;
      } else grouped.push({ ...glyph, kind: "space" });
      continue;
    }
    const isCjk = cjk.test(glyph.text);
    if (!isCjk && word.test(glyph.text)) {
      const previous = grouped.at(-1);
      if (previous?.kind === "word") {
        previous.text += glyph.text;
        previous.rawText += glyph.rawText;
      } else grouped.push({ ...glyph, kind: "word" });
      continue;
    }
    if (!isCjk && wordJoiner.test(glyph.text)) {
      const previous = grouped.at(-1);
      const next = glyphs[index + 1];
      if (previous?.kind === "word" && next && !cjk.test(next.text) && word.test(next.text)) {
        previous.text += glyph.text;
        previous.rawText += glyph.rawText;
        continue;
      }
    }
    if (punctuation.test(glyph.text)) {
      const previous = grouped.at(-1);
      if (previous?.kind === "punctuation") {
        previous.text += glyph.text;
        previous.rawText += glyph.rawText;
      } else grouped.push({ ...glyph, kind: "punctuation" });
      continue;
    }
    grouped.push({ ...glyph, kind: isCjk ? "cjk" : "other" });
  }

  const units: RawGlyph[] = [];
  for (let index = 0; index < grouped.length; index++) {
    const current = grouped[index];
    if (current.kind !== "punctuation") {
      units.push({ text: current.text, rawText: current.rawText });
      continue;
    }
    const previous = units.at(-1);
    const next = grouped[index + 1];
    if (previous && !/^\s+$/u.test(previous.text)) {
      previous.text += current.text;
      previous.rawText += current.rawText;
    } else if (next && next.kind !== "space" && next.kind !== "punctuation") {
      next.text = current.text + next.text;
      next.rawText = current.rawText + next.rawText;
    } else {
      units.push({ text: current.text, rawText: current.rawText });
    }
  }
  return units;
}

function visibleText(rawText: string): string {
  return assGlyphs(rawText, true).map(glyph => glyph.text).join("");
}

function reliableWordTimings(value: unknown[] | undefined, text: string): WordTiming[] | null {
  if (!value?.length) return null;
  const words: WordTiming[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const raw = item as Record<string, unknown>;
    const word = String(raw.word ?? raw.text ?? "");
    const t0 = Number(raw.start ?? raw.t0);
    const t1 = Number(raw.end ?? raw.t1);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return null;
    if (aegKaraokeGlyphs(word).length) words.push({ text: word, t0, t1 });
  }
  words.sort((left, right) => left.t0 - right.t0);
  for (let index = 1; index < words.length; index++) {
    if (words[index].t0 < words[index - 1].t1) return null;
  }
  const coveredGlyphs = words.reduce((count, word) => count + aegKaraokeGlyphs(word.text).length, 0);
  if (!words.length || coveredGlyphs !== aegKaraokeGlyphs(text).length) return null;
  return words;
}

function distributeGlyphTimes(fragments: RawGlyph[], startTime: number, endTime: number): AegKaraokeSyllable[] {
  const span = endTime - startTime;
  return fragments.map((fragment, index) => ({
    ...fragment,
    startTime: startTime + span * index / Math.max(1, fragments.length),
    endTime: startTime + span * (index + 1) / Math.max(1, fragments.length),
    tagType: "\\k",
  }));
}

function suggestionSyllables(
  text: string,
  fragments: RawGlyph[],
  startTime: number,
  endTime: number,
  wordTimings?: unknown[],
): AegKaraokeSyllable[] {
  const visibleText = fragments.map(fragment => fragment.text).join("");
  const words = reliableWordTimings(wordTimings, visibleText);
  if (!words) return distributeGlyphTimes(suggestionTextUnits(text), startTime, endTime);

  const firstTime = words[0].t0;
  const lastTime = words[words.length - 1].t1;
  const outside = firstTime < startTime - .05 || lastTime > endTime + .05;
  const scale = outside && lastTime > firstTime ? (endTime - startTime) / (lastTime - firstTime) : 1;
  const fit = (time: number) => outside
    ? startTime + (time - firstTime) * scale
    : Math.min(endTime, Math.max(startTime, time));
  const syllables: AegKaraokeSyllable[] = [];
  let cursor = startTime;
  let glyphIndex = 0;
  for (const word of words) {
    const wordStart = Math.max(cursor, Math.min(endTime, fit(word.t0)));
    const wordEnd = Math.max(wordStart, Math.min(endTime, fit(word.t1)));
    if (wordStart > cursor) syllables.push({
      text: "", rawText: "", startTime: cursor, endTime: wordStart, tagType: "\\k",
    });

    const wordGlyphs = aegKaraokeGlyphs(word.text);
    for (let index = 0; index < wordGlyphs.length; index++) {
      const fragment = fragments[glyphIndex++];
      if (!fragment) return distributeGlyphTimes(fragments, startTime, endTime);
      syllables.push({
        ...fragment,
        startTime: wordStart + (wordEnd - wordStart) * index / wordGlyphs.length,
        endTime: wordStart + (wordEnd - wordStart) * (index + 1) / wordGlyphs.length,
        tagType: "\\k",
      });
    }
    cursor = wordEnd;
  }
  if (glyphIndex !== fragments.length) return distributeGlyphTimes(fragments, startTime, endTime);
  if (cursor < endTime) syllables.push({
    text: "", rawText: "", startTime: cursor, endTime, tagType: "\\k",
  });
  return syllables;
}

/** Build an isolated editing proposal; callers write it to ASS only after explicit acceptance. */
export function createAegKaraokeDraft(text: string, startTime: number, endTime: number, wordTimings?: unknown[]): AegKaraokeDraft {
  const start = Number.isFinite(startTime) ? startTime : 0;
  const end = Number.isFinite(endTime) ? Math.max(start, endTime) : start;
  const existing = parseExplicitK(text, start);
  if (existing) return { sourceText: text, startTime: start, endTime: end, hasExplicitK: true, syllables: existing };
  const fragments = assGlyphs(text);
  return {
    sourceText: text,
    startTime: start,
    endTime: end,
    hasExplicitK: false,
    syllables: suggestionSyllables(text, fragments, start, end, wordTimings),
  };
}

/** Match native Karaoke::SetLineTimes while preserving interior syllable boundaries. */
export function setAegKaraokeLineTimes(draft: AegKaraokeDraft, startTime: number, endTime: number): AegKaraokeDraft {
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return draft;
  const start = Math.max(0, startTime);
  const end = Math.max(start, endTime);
  const syllables = draft.syllables.map(syllable => ({ ...syllable }));

  let index = 0;
  while (index < syllables.length) {
    const syllable = syllables[index];
    const previousStart = syllable.startTime;
    if (index > 0 && previousStart >= start) break;
    const duration = syllable.endTime - previousStart;
    const delta = start - previousStart;
    syllable.startTime = start;
    syllable.endTime = start + Math.max(0, duration - delta);
    index++;
  }

  if (syllables.length) {
    index = syllables.length - 1;
    while (index > 0 && syllables[index].startTime > end) {
      syllables[index].startTime = end;
      syllables[index].endTime = end;
      index--;
    }
    syllables[index].endTime = end;
  }

  return { ...draft, startTime: start, endTime: end, syllables };
}

function karaokeBoundaryCentiseconds(time: number): number {
  return Math.floor(Math.max(0, time) * 100 + 0.5);
}

/** Serialize an explicit proposal using Aegisub's centisecond rounding. */
export function serializeAegKaraokeDraft(draft: AegKaraokeDraft): string {
  if (!draft.syllables.length && !draft.hasExplicitK) return draft.sourceText;
  return draft.syllables.map(syllable => {
    const start = karaokeBoundaryCentiseconds(syllable.startTime);
    const end = karaokeBoundaryCentiseconds(syllable.endTime);
    return `{${syllable.tagType}${Math.max(0, end - start)}}${syllable.rawText}`;
  }).join("");
}

/** Split before a Unicode character; the new syllable starts at the old syllable's end. */
export function splitAegKaraokeSyllable(
  draft: AegKaraokeDraft,
  syllableIndex: number,
  characterIndex: number,
): AegKaraokeDraft {
  const syllable = draft.syllables[syllableIndex];
  if (!syllable) return draft;
  const { glyphs, trailingRaw } = readAssGlyphs(syllable.rawText, true);
  const offset = Math.max(0, Math.min(glyphs.length, Math.trunc(characterIndex)));
  const leftGlyphs = glyphs.slice(0, offset);
  const rightGlyphs = glyphs.slice(offset);
  const oldDurationMs = Math.max(0, (syllable.endTime - syllable.startTime) * 1000);
  const leftWeight = leftGlyphs.reduce((sum, glyph) => sum + utf8Length(glyph.text), 0);
  const rightWeight = rightGlyphs.reduce((sum, glyph) => sum + utf8Length(glyph.text), 0);
  const newDuration = leftWeight + rightWeight > 0
    ? Math.floor((oldDurationMs * rightWeight / (leftWeight + rightWeight) + 5) / 10) / 100
    : 0;
  const splitTime = syllable.endTime - Math.min(syllable.endTime - syllable.startTime, newDuration);
  const left = { ...syllable, text: leftGlyphs.map(glyph => glyph.text).join(""), rawText: leftGlyphs.map(glyph => glyph.rawText).join("") };
  const right: AegKaraokeSyllable = {
    ...syllable,
    text: rightGlyphs.map(glyph => glyph.text).join(""),
    rawText: rightGlyphs.map(glyph => glyph.rawText).join("") + trailingRaw,
    startTime: splitTime,
    endTime: syllable.endTime,
  };
  left.endTime = splitTime;
  return {
    ...draft,
    syllables: [...draft.syllables.slice(0, syllableIndex), left, right, ...draft.syllables.slice(syllableIndex + 1)],
  };
}

/** Insert a zero-duration empty syllable next to an existing text boundary. */
export function insertAegKaraokeEmptySyllable(draft: AegKaraokeDraft, rightSyllableIndex: number): AegKaraokeDraft {
  if (rightSyllableIndex <= 0 || rightSyllableIndex >= draft.syllables.length) return draft;
  const left = draft.syllables[rightSyllableIndex - 1];
  const right = draft.syllables[rightSyllableIndex];
  const time = right.startTime;
  const empty: AegKaraokeSyllable = {
    text: "", rawText: "", startTime: time, endTime: time, tagType: left.tagType,
  };
  return {
    ...draft,
    syllables: [...draft.syllables.slice(0, rightSyllableIndex), empty, ...draft.syllables.slice(rightSyllableIndex)],
  };
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (const character of Array.from(text)) {
    const code = character.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/** Remove the boundary before a syllable, adding its duration and ASS text to its predecessor. */
export function mergeAegKaraokeSyllable(draft: AegKaraokeDraft, syllableIndex: number): AegKaraokeDraft {
  if (syllableIndex <= 0 || syllableIndex >= draft.syllables.length) return draft;
  const previous = draft.syllables[syllableIndex - 1];
  const current = draft.syllables[syllableIndex];
  const merged: AegKaraokeSyllable = {
    ...previous,
    text: previous.text + current.text,
    rawText: previous.rawText + current.rawText,
    endTime: current.endTime,
  };
  return {
    ...draft,
    syllables: [...draft.syllables.slice(0, syllableIndex - 1), merged, ...draft.syllables.slice(syllableIndex + 1)],
  };
}

/** Move the boundary between two syllables without allowing their order to cross. */
export function moveAegKaraokeBoundary(
  draft: AegKaraokeDraft,
  leftSyllableIndex: number,
  requestedTime: number,
  shiftFollowing = false,
): AegKaraokeDraft {
  const left = draft.syllables[leftSyllableIndex];
  const right = draft.syllables[leftSyllableIndex + 1];
  if (!left || !right || !Number.isFinite(requestedTime)) return draft;
  const snappedTime = Math.round(requestedTime * 100) / 100;
  const time = Math.max(left.startTime, Math.min(right.endTime, snappedTime));
  const syllables = draft.syllables.slice();
  syllables[leftSyllableIndex] = { ...left, endTime: time };
  syllables[leftSyllableIndex + 1] = { ...right, startTime: time };
  if (shiftFollowing) {
    const delta = time - left.endTime;
    for (let index = leftSyllableIndex + 1; index < syllables.length - 1; index++) {
      const current = syllables[index];
      const next = syllables[index + 1];
      const shifted = Math.max(current.startTime, Math.min(next.endTime, current.endTime + delta));
      syllables[index] = { ...current, endTime: shifted };
      syllables[index + 1] = { ...next, startTime: shifted };
    }
  }
  return { ...draft, syllables };
}

/** Change the tag on every syllable, matching the native Karaoke tag-type menu. */
export function setAegKaraokeTagType(draft: AegKaraokeDraft, tagType: AegKaraokeTagType): AegKaraokeDraft {
  return { ...draft, syllables: draft.syllables.map(syllable => ({ ...syllable, tagType })) };
}
