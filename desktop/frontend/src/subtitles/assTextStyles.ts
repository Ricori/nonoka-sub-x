import {
  parseAssOverrideBody, parseAssTextPosition, uniformAssTextRotation,
  type AssTextPosition,
  type AssTextProjectionOptions,
} from "./assTextProjection.ts";
import { parseAssTextOverrideTag } from "./assTextOverrides.ts";

/** Read-only parser for the static ASS Text subset that NNK can safely display and expand. */
export interface AssGlyphStyleState {
  bold: boolean | null;
  italic: boolean | null;
  underline: boolean | null;
  strikeout: boolean | null;
}

export interface ParsedSimpleAssStyleText {
  text: string;
  /** One entry per Unicode code point in text. Null inherits from the document Style. */
  glyphStyles: AssGlyphStyleState[];
  /** Uniform non-glyph overrides by canonical ASS tag name; null means local/unknown state. */
  staticOverrides: Readonly<Record<string, string>> | null;
  hasOverrides: boolean;
  hasKaraoke: boolean;
  position?: AssTextPosition;
}

const emptyStyle = (): AssGlyphStyleState => ({
  bold: null, italic: null, underline: null, strikeout: null,
});

const glyphField = (field: string): keyof AssGlyphStyleState | null =>
  field === "bold" || field === "italic" || field === "underline" || field === "strikeout" ? field : null;

const staticKey = (state: ReadonlyMap<string, string>) => JSON.stringify([...state.entries()].sort(([a], [b]) => a.localeCompare(b)));

/** Supports the NNK static tag whitelist and, when requested, trusted raw K source tags. */
export function parseSimpleAssStyleText(
  value: string,
  options: AssTextProjectionOptions & { allowKaraoke?: boolean } = {},
): ParsedSimpleAssStyleText | null {
  const glyphStyles: AssGlyphStyleState[] = [];
  const glyphState = emptyStyle();
  const staticState = new Map<string, string>();
  const eventState = new Map<string, string>();
  const staticStates: ReadonlyMap<string, string>[] = [];
  let text = "";
  let hasOverrides = false;
  let hasKaraoke = false;
  let conflictingAlignment = false;
  let position: AssTextPosition | undefined;
  let positionCount = 0;

  const appendGlyph = (glyph: string) => {
    text += glyph;
    glyphStyles.push({ ...glyphState });
    staticStates.push(new Map(staticState));
  };

  for (let index = 0; index < value.length;) {
    const current = value[index];
    if (current === "\\" && value[index + 1] === "N") {
      appendGlyph("\n");
      index += 2;
      continue;
    }
    // `\\n` is a soft break whose rendering depends on Script Info.WrapStyle.
    if (current === "\\" && value[index + 1] === "n") return null;
    if (current === "{") {
      const close = value.indexOf("}", index + 1);
      if (close < 0) return null;
      const tags = parseAssOverrideBody(value.slice(index + 1, close));
      if (!tags) return null;
      for (const tag of tags) {
        if (tag.name === "pos") {
          const parsedPosition = parseAssTextPosition(tag.value);
          if (!parsedPosition || ++positionCount > 1) return null;
          position = parsedPosition;
          hasOverrides = true;
          continue;
        }
        const parsed = parseAssTextOverrideTag(tag.name, tag.value);
        if (parsed) {
          const key = glyphField(parsed.field);
          if (key) glyphState[key] = parsed.value !== "0";
          else if (parsed.field === "alignment") {
            const previous = eventState.get(parsed.name);
            if (previous !== undefined && previous !== parsed.value) conflictingAlignment = true;
            eventState.set(parsed.name, parsed.value);
          } else if (parsed.field !== "angle") {
            staticState.set(parsed.name, parsed.value);
          }
          hasOverrides = true;
          continue;
        }
        if (options.allowKaraoke && ["k", "K", "kf", "ko"].includes(tag.name) && /^\d+$/.test(tag.value)) {
          hasKaraoke = true;
          hasOverrides = true;
          continue;
        }
        return null;
      }
      index = close + 1;
      continue;
    }
    if (current === "}" || current === "\\") return null;

    const point = String.fromCodePoint(value.codePointAt(index)!);
    appendGlyph(point);
    index += point.length;
  }

  const staticIsUniform = staticStates.length > 0 && new Set(staticStates.map(staticKey)).size === 1;
  const rotation = uniformAssTextRotation(value, options);
  const staticOverrides = staticIsUniform && !conflictingAlignment && rotation !== null
    ? {
      ...Object.fromEntries(staticStates[0]),
      ...Object.fromEntries(eventState),
      ...(rotation === undefined ? {} : { frz: rotation }),
    }
    : null;
  return {
    text,
    glyphStyles,
    staticOverrides,
    hasOverrides,
    hasKaraoke,
    ...(position ? { position } : {}),
  };
}
