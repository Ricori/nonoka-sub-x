import { ASS_EVENT_FIELDS, ASS_STYLE_FIELDS, ASS_STYLE_FORMAT } from "./constants.ts";
import { FIELD_FALLBACK } from "./styles.ts";
import type { SharedAssEvent, SharedAssStyle, SharedSubtitleDocument } from "./sharedDocument.ts";

const eventFormatLine = `Format: ${ASS_EVENT_FIELDS.join(", ")}`;
const styleSections = new Set(["v4+ styles", "v4.00+ styles", "v4 styles"]);
const eventDefaults: Readonly<Record<string, string>> = {
  layer: "0", start: "0:00:00.00", end: "0:00:05.00", style: "Default", name: "",
  marginl: "0", marginr: "0", marginv: "0", effect: "", text: "",
};
const styleDefaults: Readonly<Record<string, string>> = { ...FIELD_FALLBACK, name: "Default" };

const keyOf = (name: string) => name.trim().toLowerCase();

function sectionName(line: string): string | null {
  const match = /^\s*\[([^\]]+)]\s*$/.exec(line);
  return match ? match[1].trim().toLowerCase() : null;
}

function standardFields(
  names: readonly string[],
  source: Record<string, string>,
  fallback: Readonly<Record<string, string>>,
  aliases: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return Object.fromEntries(names.map(name => {
    const key = keyOf(name);
    const value = source[key] ?? (aliases[key] ? source[aliases[key]] : undefined) ?? fallback[key] ?? "";
    return [key, value];
  }));
}

function rawValuesFor(
  names: readonly string[],
  fields: Record<string, string>,
  format: readonly string[],
  rawValues: readonly string[],
  aliases: Readonly<Record<string, string>> = {},
): string[] {
  return names.map(name => {
    const key = keyOf(name);
    let index = format.findIndex(field => keyOf(field) === key);
    if (index < 0 && aliases[key]) index = format.findIndex(field => keyOf(field) === aliases[key]);
    return index < 0 ? fields[key] ?? "" : rawValues[index] ?? fields[key] ?? "";
  });
}

function legacyStyleIDs(document: SharedSubtitleDocument): Set<string> {
  // Aeg chooses the Style parser version from each section heading, including repeated blocks.
  const legacy = new Set<string>();
  let section = "";
  for (const node of document.nodes) {
    if (node.kind === "raw") {
      const heading = sectionName(node.text);
      if (heading !== null) section = heading;
    } else if (node.kind === "style" && section === "v4 styles") {
      legacy.add(node.styleId);
    }
  }
  return legacy;
}

function ssaAlignment(value: string): string {
  if (!/^[+-]?\d+$/.test(value.trim())) return value;
  const alignment = Number(value);
  // Mirrors AssStyle::SsaToAss in the pinned Aegisub 3.4.2 source.
  return String(({ 1: 1, 2: 2, 3: 3, 5: 7, 6: 8, 7: 9, 9: 4, 10: 5, 11: 6 } as Record<number, number>)[alignment] ?? 2);
}

function standardEvent(event: SharedAssEvent): SharedAssEvent {
  const fields = standardFields(ASS_EVENT_FIELDS, event.fields, eventDefaults, { name: "actor" });
  fields.text = event.text;
  return {
    ...event,
    format: [...ASS_EVENT_FIELDS],
    fields,
    rawValues: rawValuesFor(ASS_EVENT_FIELDS, fields, event.format, event.rawValues, { name: "actor" })
      .map((value, index) => index === ASS_EVENT_FIELDS.length - 1 ? event.text : value),
    originalLine: "",
  };
}

function standardStyle(style: SharedAssStyle, isSsa: boolean): SharedAssStyle {
  const sourceFields = isSsa && style.fields.alignment !== undefined
    ? { ...style.fields, alignment: ssaAlignment(style.fields.alignment) }
    : style.fields;
  const aliases: Readonly<Record<string, string>> = isSsa ? { outlinecolour: "backcolour" } : {};
  const fields = standardFields(ASS_STYLE_FIELDS, sourceFields, styleDefaults, aliases);
  const rawValues = rawValuesFor(ASS_STYLE_FIELDS, fields, style.format, style.rawValues, aliases)
    .map((value, index) => isSsa && keyOf(ASS_STYLE_FIELDS[index]) === "alignment" ? fields.alignment : value);
  return {
    ...style,
    format: [...ASS_STYLE_FIELDS],
    fields,
    rawValues,
    // Style rendering may reuse originalLine when the raw values match. Seed it
    // with the normalized row so an output clone never falls back to the source row.
    originalLine: style.prefix + rawValues.join(","),
  };
}

function standardFormatRows(document: SharedSubtitleDocument): SharedSubtitleDocument["nodes"] {
  let section = "";
  return document.nodes.map(node => {
    if (node.kind !== "raw") return { ...node };
    const heading = sectionName(node.text);
    if (heading !== null) {
      section = heading;
      if (styleSections.has(heading)) return { ...node, text: "[V4+ Styles]" };
      return { ...node };
    }
    if (!/^\s*format\s*:/i.test(node.text)) return { ...node };
    if (section === "events") return { ...node, text: eventFormatLine };
    if (styleSections.has(section)) return { ...node, text: ASS_STYLE_FORMAT };
    return { ...node };
  });
}

/** Build a standard-column output view without changing the authoritative shared ASS document. */
export function standardAssOutputDocument(document: SharedSubtitleDocument): SharedSubtitleDocument {
  const legacyStyles = legacyStyleIDs(document);
  return {
    ...document,
    styles: document.styles.map(style => standardStyle(style, legacyStyles.has(style.id))),
    events: document.events.map(standardEvent),
    eventOrder: [...document.eventOrder],
    nodes: standardFormatRows(document),
  };
}
