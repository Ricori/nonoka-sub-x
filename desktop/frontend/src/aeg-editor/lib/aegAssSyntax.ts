// Behavior ported from Aegisub 3.4.2 (f437ba4), principally
// libaegisub/common/parser.cpp, libaegisub/ass/dialogue_parser.cpp, and
// libaegisub/common/calltip_provider.cpp.

export type AegAssTokenType =
  | "text" | "line-break" | "override-begin" | "override-end" | "tag-start" | "tag-name"
  | "open-paren" | "close-paren" | "argument-separator" | "argument" | "error"
  | "comment" | "whitespace" | "drawing" | "karaoke-template" | "karaoke-variable";

export type AegAssStyleType =
  | "normal" | "comment" | "drawing" | "override" | "punctuation" | "tag" | "error"
  | "parameter" | "line-break" | "karaoke-template" | "karaoke-variable";

export interface AegAssToken {
  type: AegAssTokenType;
  start: number;
  end: number;
}

export interface AegAssStyleRange {
  type: AegAssStyleType;
  start: number;
  end: number;
}

export interface AegAssHighlight {
  /** Tokens after Aeg's drawing and unclosed-block normalization, for styling and call tips. */
  tokens: AegAssToken[];
  /** Display ranges are a projection of the text and never replace or edit it. */
  ranges: AegAssStyleRange[];
}

export interface AegAssCallTip {
  text: string;
  tagStart: number;
  highlightStart: number;
  highlightEnd: number;
}

type LexerState = "text" | "override" | "argument" | "tag-start" | "tag-name";

function isAsciiWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n" || char === "\f" || char === "\v";
}

function isLowerAlpha(char: string): boolean {
  return char >= "a" && char <= "z";
}

function isLowerAlphaNumeric(char: string): boolean {
  return isLowerAlpha(char) || (char >= "0" && char <= "9");
}

function karaokeTokenEnd(text: string, start: number, enabled: boolean): { type: AegAssTokenType; end: number } | null {
  if (!enabled) return null;
  if (text[start] === "!") {
    const end = text.indexOf("!", start + 1);
    return end < 0 ? null : { type: "karaoke-template", end: end + 1 };
  }
  if (text[start] === "$") {
    let end = start + 1;
    while (end < text.length && ((text[end] >= "A" && text[end] <= "Z")
      || isLowerAlpha(text[end]) || text[end] === "_")) end++;
    return end === start + 1 ? null : { type: "karaoke-variable", end };
  }
  return null;
}

/** Tokenize an ASS event body using the 3.4.2 lexer states and token boundaries. */
export function tokenizeAegAssText(text: string, karaokeTemplater = false): AegAssToken[] {
  const tokens: AegAssToken[] = [];
  let state: LexerState = "text";
  let parenDepth = 0;
  let index = 0;
  const push = (type: AegAssTokenType, end: number) => {
    const previous = tokens[tokens.length - 1];
    if (previous?.type === type && previous.end === index) previous.end = end;
    else tokens.push({ type, start: index, end });
    index = end;
  };
  const pushWhitespace = () => {
    let end = index + 1;
    while (end < text.length && isAsciiWhitespace(text[end])) end++;
    push("whitespace", end);
  };

  while (index < text.length) {
    const char = text[index];
    if (state === "text") {
      const karaoke = karaokeTokenEnd(text, index, karaokeTemplater);
      if (karaoke) { push(karaoke.type, karaoke.end); continue; }
      if (char === "\\" && /^[nNh]$/.test(text[index + 1] ?? "")) { push("line-break", index + 2); continue; }
      if (char === "{") { parenDepth = 0; state = "override"; push("override-begin", index + 1); continue; }
      push("text", index + 1);
      continue;
    }

    if (state === "override") {
      const karaoke = karaokeTokenEnd(text, index, karaokeTemplater);
      if (karaoke) { push(karaoke.type, karaoke.end); continue; }
      if (char === "{") { push("error", index + 1); continue; }
      if (char === "}") { state = "text"; push("override-end", index + 1); continue; }
      if (char === "\\") { state = "tag-start"; push("tag-start", index + 1); continue; }
      if (isAsciiWhitespace(char)) {
        pushWhitespace();
        continue;
      }
      push("comment", index + 1);
      continue;
    }

    if (state === "argument") {
      const karaoke = karaokeTokenEnd(text, index, karaokeTemplater);
      if (karaoke) { push(karaoke.type, karaoke.end); continue; }
      if (char === "{") { push("error", index + 1); continue; }
      if (char === "}") { state = "text"; push("override-end", index + 1); continue; }
      if (char === "(") { parenDepth++; push("open-paren", index + 1); continue; }
      if (char === ")") {
        parenDepth--;
        if (parenDepth === 0) state = "override";
        push("close-paren", index + 1);
        continue;
      }
      if (char === "\\") { state = "tag-start"; push("tag-start", index + 1); continue; }
      if (char === ",") { push("argument-separator", index + 1); continue; }
      if (isAsciiWhitespace(char)) {
        pushWhitespace();
        continue;
      }
      push("argument", index + 1);
      continue;
    }

    if (state === "tag-start") {
      const karaoke = karaokeTokenEnd(text, index, karaokeTemplater);
      if (karaoke) { push(karaoke.type, karaoke.end); continue; }
      if (isAsciiWhitespace(char)) {
        pushWhitespace();
        continue;
      }
      if (char === "r" || text.startsWith("fn", index)) {
        state = "argument";
        push("tag-name", index + (char === "r" ? 1 : 2));
        continue;
      }
      if (char === "\\") { push("tag-start", index + 1); continue; }
      if (char === "}") { state = "text"; push("override-end", index + 1); continue; }
      if (isLowerAlphaNumeric(char)) { state = "tag-name"; push("tag-name", index + 1); continue; }
      state = "override";
      push("comment", index + 1);
      continue;
    }

    // tag-name
    const karaoke = karaokeTokenEnd(text, index, karaokeTemplater);
    if (karaoke) { push(karaoke.type, karaoke.end); continue; }
    if (isLowerAlpha(char)) {
      let end = index + 1;
      while (end < text.length && isLowerAlpha(text[end])) end++;
      state = "argument";
      push("tag-name", end);
      continue;
    }
    if (char === "(") { parenDepth++; state = "argument"; push("open-paren", index + 1); continue; }
    if (char === ")") {
      parenDepth--;
      if (parenDepth === 0) state = "override";
      push("close-paren", index + 1);
      continue;
    }
    if (char === "}") { state = "text"; push("override-end", index + 1); continue; }
    if (char === "\\") { state = "tag-start"; push("tag-start", index + 1); continue; }
    state = "argument";
    push("argument", index + 1);
  }

  return tokens;
}

function markDrawings(text: string, inputTokens: AegAssToken[]): AegAssToken[] {
  const tokens = inputTokens.map(token => ({ ...token }));
  let lastOverrideEnd = 0;
  for (let index = tokens.length - 1; index >= 0; index--) {
    if (tokens[index].type === "override-end") { lastOverrideEnd = index + 1; break; }
  }

  let drawing = false;
  for (let index = 0; index < lastOverrideEnd; index++) {
    const token = tokens[index];
    if (token.type === "text" && drawing) token.type = "drawing";
    if (token.type !== "tag-name" || token.end - token.start !== 1 || text[token.start] !== "p") continue;

    drawing = false;
    const argument = tokens[index + 1];
    if (!argument || index + 1 === lastOverrideEnd || argument.type !== "argument") continue;
    for (let cursor = argument.start; cursor < argument.end; cursor++) {
      const char = text[cursor];
      if (char >= "1" && char <= "9") drawing = true;
      else if (char !== "0") break;
    }
  }

  for (let index = lastOverrideEnd; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type === "karaoke-template" || token.type === "karaoke-variable" || token.type === "line-break") continue;
    token.type = drawing ? "drawing" : "text";
    const previous = tokens[index - 1];
    if (previous && previous.type === token.type) {
      previous.end = token.end;
      tokens.splice(index, 1);
      index--;
    }
  }
  return tokens;
}

function styleType(token: AegAssToken, previous: AegAssStyleRange | undefined): AegAssStyleType {
  switch (token.type) {
    case "karaoke-template": return "karaoke-template";
    case "karaoke-variable": return "karaoke-variable";
    case "line-break": return "line-break";
    case "error": return "error";
    case "argument": return "parameter";
    case "comment": return "comment";
    case "drawing": return "drawing";
    case "text": return "normal";
    case "tag-name": return "tag";
    case "open-paren": case "close-paren": case "argument-separator": case "tag-start": return "punctuation";
    case "override-begin": case "override-end": return "override";
    case "whitespace": return previous?.type === "parameter" ? "parameter" : "normal";
  }
}

/** Return Aeg-normalized lexer tokens and display-only syntax ranges for one ASS Text value. */
export function highlightAegAssText(text: string, karaokeTemplater = false): AegAssHighlight {
  const tokens = markDrawings(text, tokenizeAegAssText(text, karaokeTemplater));
  const ranges: AegAssStyleRange[] = [];
  for (const token of tokens) {
    const type = styleType(token, ranges[ranges.length - 1]);
    const previous = ranges[ranges.length - 1];
    if (previous?.type === type && previous.end === token.start) previous.end = token.end;
    else ranges.push({ type, start: token.start, end: token.end });
  }
  return { tokens, ranges };
}

export function isAegKaraokeTemplateLine(kind: string, effect: string): boolean {
  return kind.toLowerCase() === "comment" && effect.toLowerCase().startsWith("template");
}

interface CallTipPrototype {
  name: string;
  text: string;
}

const prototypesByLength: readonly (readonly CallTipPrototype[])[] = [
  [
    { name: "K", text: "\\KDuration" }, { name: "a", text: "\\aAlignment" }, { name: "b", text: "\\bWeight" },
    { name: "c", text: "\\cColour" }, { name: "i", text: "\\i1/0" }, { name: "k", text: "\\kDuration" },
    { name: "p", text: "\\pExponent" }, { name: "q", text: "\\qWrap Style" }, { name: "r", text: "\\rStyle" },
    { name: "s", text: "\\s1/0" }, { name: "t", text: "\\t(Acceleration,Tags)" },
    { name: "t", text: "\\t(Start Time,End Time,Tags)" },
    { name: "t", text: "\\t(Start Time,End Time,Acceleration,Tags)" }, { name: "u", text: "\\u1/0" },
  ],
  [
    { name: "1a", text: "\\1aAlpha" }, { name: "1c", text: "\\1cColour" }, { name: "2a", text: "\\2aAlpha" },
    { name: "2c", text: "\\2cColour" }, { name: "3a", text: "\\3aAlpha" }, { name: "3c", text: "\\3cColour" },
    { name: "4a", text: "\\4aAlpha" }, { name: "4c", text: "\\4cColour" }, { name: "an", text: "\\anAlignment" },
    { name: "be", text: "\\beStrength" }, { name: "fe", text: "\\feEncoding" }, { name: "fn", text: "\\fnFont Name" },
    { name: "fr", text: "\\frAngle" }, { name: "fs", text: "\\fsFont Size" }, { name: "kf", text: "\\kfDuration" },
    { name: "ko", text: "\\koDuration" },
  ],
  [
    { name: "fax", text: "\\faxFactor" }, { name: "fay", text: "\\fayFactor" }, { name: "frx", text: "\\frxAngle" },
    { name: "fry", text: "\\fryAngle" }, { name: "frz", text: "\\frzAngle" }, { name: "fsp", text: "\\fspSpacing" },
    { name: "org", text: "\\org(X,Y)" }, { name: "pbo", text: "\\pboOffset" }, { name: "pos", text: "\\pos(X,Y)" },
  ],
  [
    { name: "blur", text: "\\blurStrength" }, { name: "bord", text: "\\bordWidth" },
    { name: "clip", text: "\\clip(Command)" }, { name: "clip", text: "\\clip(Scale,Command)" },
    { name: "clip", text: "\\clip(X1,Y1,X2,Y2)" }, { name: "fad", text: "\\fad(Start Time,End Time)" },
    { name: "fade", text: "\\fade(Start Alpha,Middle Alpha,End Alpha,Start In,End In,Start Out,End Out)" },
    { name: "fscx", text: "\\fscxScale" }, { name: "fscy", text: "\\fscyScale" },
    { name: "move", text: "\\move(X1,Y1,X2,Y2)" },
    { name: "move", text: "\\move(X1,Y1,X2,Y2,Start Time,End Time)" }, { name: "shad", text: "\\shadDepth" },
  ],
  [
    { name: "alpha", text: "\\alphaAlpha" }, { name: "iclip", text: "\\iclip(Command)" },
    { name: "iclip", text: "\\iclip(Scale,Command)" }, { name: "iclip", text: "\\iclip(X1,Y1,X2,Y2)" },
    { name: "xbord", text: "\\xbordWidth" }, { name: "xshad", text: "\\xshadDepth" },
    { name: "ybord", text: "\\ybordWidth" }, { name: "yshad", text: "\\yshadDepth" },
  ],
];

function prototypeArgumentCount(prototype: CallTipPrototype): number {
  const open = prototype.text.indexOf("(");
  if (open < 0) return 1;
  return prototype.text.slice(open + 1, -1).split(",").length;
}

/** Match Aegisub's calltip provider, including partial names and overload selection. */
export function getAegAssCallTip(tokens: readonly AegAssToken[], text: string, cursorPosition: number): AegAssCallTip | null {
  let index = 0;
  let remaining = Math.max(0, Math.min(text.length, cursorPosition));
  let tagNameIndex = -1;
  let commas = 0;
  for (; index < tokens.length && remaining > 0; index++) {
    const token = tokens[index];
    switch (token.type) {
      case "comment": case "override-end": tagNameIndex = -1; break;
      case "tag-name": tagNameIndex = index; commas = 0; break;
      case "argument-separator": commas++; break;
      default: break;
    }
    remaining -= Math.min(remaining, token.end - token.start);
  }
  if (tagNameIndex < 0) return null;

  const tagNameToken = tokens[tagNameIndex];
  const tagNameLength = tagNameToken.end - tagNameToken.start;
  if (tagNameLength === 0 || tagNameLength > 5) return null;
  const tagPrefix = text.slice(tagNameToken.start, tagNameToken.end);
  const prototypes = prototypesByLength[tagNameLength - 1];
  let prototypeIndex = prototypes.findIndex(prototype => prototype.name.startsWith(tagPrefix));
  if (prototypeIndex < 0) return null;

  const isValid = (candidate: CallTipPrototype | undefined) => !!candidate && candidate.name.startsWith(tagPrefix);
  if (isValid(prototypes[prototypeIndex + 1])) {
    let argumentCount = commas + 1;
    for (let lookahead = index + 1; lookahead < tokens.length; lookahead++) {
      const type = tokens[lookahead].type;
      if (type === "argument-separator") argumentCount++;
      else if (type !== "argument" && type !== "whitespace") break;
    }
    while (isValid(prototypes[prototypeIndex + 1])
      && argumentCount > prototypeArgumentCount(prototypes[prototypeIndex])) prototypeIndex++;
  }

  const prototype = prototypes[prototypeIndex];
  let highlightStart = tagNameLength + 1;
  let highlightEnd: number;
  const openParen = prototype.text.indexOf("(");
  if (openParen < 0) highlightEnd = prototype.text.length;
  else {
    let parameterStart = openParen + 1;
    for (let parameter = 0; parameter < commas; parameter++) {
      const separator = prototype.text.indexOf(",", parameterStart);
      if (separator < 0) return null;
      parameterStart = separator + 1;
    }
    highlightStart = parameterStart;
    const separator = prototype.text.indexOf(",", parameterStart);
    highlightEnd = separator >= 0 ? separator : prototype.text.length - 1;
  }
  return { text: prototype.text, tagStart: tagNameToken.start, highlightStart, highlightEnd };
}
