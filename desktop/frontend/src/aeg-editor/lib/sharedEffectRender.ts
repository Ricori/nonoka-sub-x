import { DEFAULT_EFFECT_TRACK_ID } from '../../subtitles/effects.ts';
import { buildAssFrom, cueStyleIn, outputLinesOf, type OutputLine } from './assProjection.ts';
import { assSec, assTx } from '../../subtitles/format.ts';
import { parseSimpleAssStyleText } from '../../subtitles/assTextStyles.ts';
import { applyAssTextOverridesToAssStyle } from '../../subtitles/assTextOverrides.ts';
import { composeSheet, type StyleSheet } from '../../subtitles/styles.ts';
import type { Lang, SubtitleSegment, SubtitleSource } from '../../subtitles/types.ts';
import {
  assEffectText, exportAssDocument, importAssDocument, parseAssDialogueMargin, renderAssEventLine, sharedAssStylesText,
} from '../../subtitles/sharedDocument.ts';
import type { SharedAssEvent, SharedSubtitleDocument } from '../../subtitles/sharedDocument.ts';
import { EFFECT_TEMPLATES } from '../../subtitles/effects.ts';
import { sharedAssForOutput } from '../../subtitles/sharedOutput.ts';
import { standardAssOutputDocument } from '../../subtitles/standardAssOutput.ts';

type BoundSegment = SubtitleSegment & {
  id?: string;
  ass_event_ids?: Partial<Record<Lang, string>>;
};

export interface SharedEffectSkip {
  eventId: string | null;
  trackId: string;
  trackName: string;
  lang: Lang;
  templates: string[];
  reason: string;
}

export interface SharedAssEffectRender {
  ass: string;
  skipped: SharedEffectSkip[];
}

export interface SharedAssEffectRenderOptions {
  /** Apply renderer-only field corrections after visibility and effect binding are settled. */
  prepareOutput?: (output: SharedSubtitleDocument) => SharedSubtitleDocument;
  /** The caller owns the source policy for existing Karaoke tags. */
  isReliableKSource?: (event: SharedAssEvent, segment: SubtitleSegment) => boolean;
}

interface BoundLine {
  line: OutputLine;
  segment: BoundSegment;
}

interface UnboundLine {
  line: OutputLine;
  segment: BoundSegment;
}

const timeFields = ["layer", "start", "end", "style", "text"] as const;
const styleTemplateNames = new Map(EFFECT_TEMPLATES.map(template => [template.id, template.name]));

function lineBindings(source: SubtitleSource, sheet: StyleSheet): { byEvent: Map<string, BoundLine[]>; unbound: UnboundLine[] } {
  const byEvent = new Map<string, BoundLine[]>();
  const unbound: UnboundLine[] = [];
  for (const line of outputLinesOf(source, sheet)) {
    if (!line.effects.length) continue;
    for (const raw of line.arr) {
      const segment = raw as BoundSegment;
      const eventId = segment.ass_event_ids?.[line.lang];
      if (!eventId) {
        if ((segment[line.lang] || "").length) unbound.push({ line, segment });
        continue;
      }
      const entries = byEvent.get(eventId) ?? [];
      entries.push({ line, segment });
      byEvent.set(eventId, entries);
    }
  }
  return { byEvent, unbound };
}

/**
 * Find Events assigned to more than one language lane, including hidden lanes.
 * Output-line enumeration omits hidden lanes, but their association still makes
 * a shared ASS Event ambiguous and therefore ineligible for synthetic Effects.
 */
function ambiguousEventBindings(source: SubtitleSource): Set<string> {
  const ownersByEvent = new Map<string, Set<object>>();
  const bind = (segments: readonly BoundSegment[], owner: object, lang: Lang) => {
    for (const segment of segments) {
      const eventID = segment.ass_event_ids?.[lang];
      if (!eventID) continue;
      const owners = ownersByEvent.get(eventID) ?? new Set<object>();
      owners.add(owner);
      ownersByEvent.set(eventID, owners);
    }
  };

  if (source.trackMeta) {
    bind(source.segs as BoundSegment[], {}, "ja");
    bind(source.segs as BoundSegment[], {}, "zh");
  }
  for (const track of source.tracks) {
    bind(track.segs as BoundSegment[], {}, "ja");
    bind(track.segs as BoundSegment[], {}, "zh");
  }
  return new Set([...ownersByEvent].filter(([, owners]) => owners.size > 1).map(([eventID]) => eventID));
}

function withLane(line: OutputLine, segment: SubtitleSegment): SubtitleSource {
  const lane = { hidden: false, style: line.meta.style };
  const hidden = { hidden: true, style: null };
  const ja = line.lang === "ja" ? lane : hidden;
  const zh = line.lang === "zh" ? lane : hidden;
  const effects = line.effects.map(effect => ({
    ...effect,
    target: { scope: "lane" as const, trackId: line.trackId, lang: line.lang },
  }));
  if (line.trackId === DEFAULT_EFFECT_TRACK_ID) {
    return {
      segs: [segment], tracks: [], effects,
      trackMeta: { name: line.name, ja, zh },
    };
  }
  return {
    segs: [], effects, trackMeta: null,
    tracks: [{ id: line.trackId, name: line.name, ja, zh, segs: [segment] }],
  };
}

function skipReason(
  event: SharedAssEvent,
  sourceFormat: readonly string[],
  styleName: string,
  sourceText: string,
  hasFade: boolean,
  allowKaraoke: boolean,
): string | null {
  if (event.fields.effect !== undefined && typeof event.fields.effect !== "string")
    return "ASS Effect 字段无法读取，保留原行，不叠加 NNK Effects";
  const effect = assEffectText(event.fields.effect);
  if (effect) return effect.toLowerCase() === "fx"
    ? "这是已有的 fx 生成行，保留原行，不重复生成"
    : `ASS Effect 字段为“${effect}”，保留原行，不叠加 NNK Effects`;
  if (timeFields.some(field => !sourceFormat.some(name => name.trim().toLowerCase() === field)))
    return "ASS Events Format 缺少 Layer、Start、End、Style 或 Text 字段，保留原行";
  if (event.fields.style !== styleName || !styleName)
    return "ASS Event.Style 与当前轨道 Style 不能精确对应，保留原行";
  if (!Number.isInteger(Number(event.fields.layer)) || !Number.isFinite(assSec(event.fields.start))
    || !Number.isFinite(assSec(event.fields.end)) || assSec(event.fields.end) <= assSec(event.fields.start))
    return "ASS Event 的 Layer 或时间字段无效，保留原行";
  if (hasFade) return "原 Text 已含 \\fad/\\fade，避免重复渐变，保留原行";
  if (/\\n/.test(event.text)) return "Text 含 WrapStyle 相关的 ASS 软换行，保留原行";
  const parsed = parseSimpleAssStyleText(event.text, { allowKaraoke });
  if (!parsed) return "Text 含不支持的 ASS 覆写、绘图或模板标签，保留原行";
  if (parsed.staticOverrides === null) return "Text 的静态样式在字间不同，保留原行，不合成 NNK Effects";
  const projectedSource = parseSimpleAssStyleText(sourceText, { allowKaraoke });
  if (!projectedSource || assTx(parsed.text) !== assTx(projectedSource.text))
    return "NNK 投影与源 ASS Text 已不同步，保留原行";
  return null;
}

function fadePrefix(text: string, line: OutputLine, sheet: StyleSheet): string | null {
  const seed: SubtitleSegment = { t0: 0, t1: 1, ja: "", zh: "" };
  seed[line.lang] = text;
  const actual = importAssDocument(buildAssFrom(withLane(line, seed), sheet));
  const event = actual.events.find(candidate => candidate.kind === "Dialogue");
  if (!event) return null;
  const outputText = event.text;
  const escapedPlain = assTx(text);
  if (!outputText.endsWith(escapedPlain)) return null;
  return outputText.slice(0, outputText.length - escapedPlain.length);
}

function buildGeneratedLines(
  event: SharedAssEvent,
  binding: BoundLine,
  sheet: StyleSheet,
  allowKaraoke: boolean,
): string[] | null {
  const { line, segment: boundSegment } = binding;
  const styleName = cueStyleIn(sheet, boundSegment, line);
  const start = assSec(event.fields.start), end = assSec(event.fields.end);
  const parsed = parseSimpleAssStyleText(event.text, { allowKaraoke });
  if (!parsed || parsed.staticOverrides === null) return null;

  const sourceSegment: SubtitleSegment = {
    ...boundSegment,
    t0: start, t1: end,
    [line.lang]: parsed.text,
    ...(parsed.hasOverrides ? { effectGlyphStyles: parsed.glyphStyles } : {}),
    ...(parsed.position ? { effectPosition: parsed.position } : {}),
  };
  const parentStyle = sheet.styleMap[styleName];
  if (!parentStyle) return null;
  const sourceStyle = applyAssTextOverridesToAssStyle(parentStyle, parsed.staticOverrides);
  const margin = (field: string, fallback: number): number | null => {
    if (!event.format.some(name => name.trim().toLowerCase() === field)) return fallback;
    const raw = event.fields[field];
    if (raw === undefined) return null;
    const value = parseAssDialogueMargin(raw.trim());
    return value === null ? null : value === 0 ? fallback : value;
  };
  const ml = margin("marginl", sourceStyle.ml);
  const mr = margin("marginr", sourceStyle.mr);
  const mv = margin("marginv", sourceStyle.mv);
  if (ml === null || mr === null || mv === null) return null;
  const rowSheet: StyleSheet = {
    ...sheet,
    styleMap: { ...sheet.styleMap, [styleName]: { ...sourceStyle, ml, mr, mv } },
  };
  const isolated = withLane({ ...line, style: styleName }, sourceSegment);
  const generated = importAssDocument(buildAssFrom(isolated, rowSheet));
  const sourceLayer = Number(event.fields.layer);
  const staticTagPrefix = Object.entries(parsed.staticOverrides)
    .map(([name, value]) => `\\${name}${value}`).join("");
  const textPrefix = staticTagPrefix ? `{${staticTagPrefix}}` : "";
  const output: string[] = [];
  for (const generatedEvent of generated.events) {
    if (generatedEvent.kind !== "Dialogue") continue;
    const relativeLayer = Number(generatedEvent.fields.layer);
    if (!Number.isInteger(relativeLayer)) return null;
    const fields = { ...event.fields };
    fields.layer = String(sourceLayer + relativeLayer);
    fields.start = generatedEvent.fields.start;
    fields.end = generatedEvent.fields.end;
    fields.style = styleName;
    fields.text = textPrefix + generatedEvent.text;
    const rawValues = event.format.map((name, index) =>
      fields[name.trim().toLowerCase()] ?? event.rawValues[index] ?? "");
    output.push(renderAssEventLine({
      ...event,
      fields,
      rawValues,
      text: fields.text,
      originalLine: "",
    }));
  }
  return output.length ? output : null;
}

/**
 * Apply shared lane Effects to exact ASS Event links in a transient preview/export string.
 * The caller supplies its Karaoke-source policy; generated rows are never saved here.
 */
export function renderSharedAssWithEffects(
  document: SharedSubtitleDocument,
  source: SubtitleSource,
  sheet = composeSheet(sharedAssStylesText(document)),
  options: SharedAssEffectRenderOptions = {},
): SharedAssEffectRender {
  const outputDocument = standardAssOutputDocument(sharedAssForOutput(document, source));
  const ambiguousBindings = ambiguousEventBindings(source);
  const { byEvent: bindings, unbound } = lineBindings(source, sheet);
  const events = new Map(outputDocument.events.map(event => [event.id, event]));
  const sourceEvents = new Map(document.events.map(event => [event.id, event]));
  const overrides = new Map<string, readonly string[]>();
  const skipped: SharedEffectSkip[] = unbound.map(({ line }) => ({
    eventId: null, trackId: line.trackId, trackName: line.name, lang: line.lang,
    templates: line.effects.map(effect => styleTemplateNames.get(effect.templateId) ?? effect.templateId),
    reason: "字幕没有精确关联到共享 ASS Event；保留原字幕且不生成 Effects",
  }));

  for (const [eventId, matches] of bindings) {
    const event = events.get(eventId);
    const sourceEvent = sourceEvents.get(eventId);
    const binding = matches[0];
    const templates = binding.line.effects.map(effect => styleTemplateNames.get(effect.templateId) ?? effect.templateId);
    if (!event) {
      skipped.push({ eventId, trackId: binding.line.trackId, trackName: binding.line.name,
        lang: binding.line.lang, templates, reason: "绑定的 ASS Event 已不存在；不猜测替代行" });
      continue;
    }
    if (event.kind !== "Dialogue") {
      skipped.push({ eventId, trackId: binding.line.trackId, trackName: binding.line.name,
        lang: binding.line.lang, templates, reason: "绑定目标是 Comment 行，保留原行且不生成 Effects" });
      continue;
    }
    if (assEffectText(event.fields.effect).toLowerCase() === "fx") {
      skipped.push({ eventId, trackId: binding.line.trackId, trackName: binding.line.name,
        lang: binding.line.lang, templates, reason: "绑定目标已有 Effect=fx，保留生成行且不重复处理" });
      continue;
    }
    if (ambiguousBindings.has(eventId)) {
      skipped.push({ eventId, trackId: binding.line.trackId, trackName: binding.line.name,
        lang: binding.line.lang, templates, reason: "此 Event 绑定到多个 NNK lane，保留原行且不合成 Effects" });
      continue;
    }
    if (matches.length !== 1) {
      skipped.push({
        eventId, trackId: binding.line.trackId, trackName: binding.line.name, lang: binding.line.lang,
        templates: binding.line.effects.map(effect => styleTemplateNames.get(effect.templateId) ?? effect.templateId),
        reason: "此 Event 被多个 NNK lane 关联，无法确定唯一生成源；保留原行",
      });
      continue;
    }
    if (!document.styles.some(style => style.fields.name === event.fields.style)) {
      skipped.push({ eventId, trackId: binding.line.trackId, trackName: binding.line.name,
        lang: binding.line.lang, templates,
        reason: `共享 ASS 中不存在样式「${event.fields.style}」，保留原行且不生成 Effects`,
      });
      continue;
    }
    const hasFade = /\\(?:fad|fade)\b/i.test(event.text);
    const reliableK = !!sourceEvent && options.isReliableKSource?.(sourceEvent, binding.segment) === true;
    const expectedStyle = cueStyleIn(sheet, binding.segment, binding.line);
    const reason = skipReason(event, sourceEvent?.format ?? [], expectedStyle,
      binding.segment[binding.line.lang], hasFade, reliableK);
    if (reason) {
      skipped.push({ eventId, trackId: binding.line.trackId, trackName: binding.line.name,
        lang: binding.line.lang, templates, reason });
      continue;
    }
    if (binding.line.effects.some(effect => effect.templateId === "fade")
      && !binding.line.effects.some(effect => effect.templateId === "character-particle" || effect.templateId === "karaoke-particle")) {
      const parsed = parseSimpleAssStyleText(event.text, { allowKaraoke: reliableK });
      const prefix = parsed ? fadePrefix(parsed.text, binding.line, sheet) : null;
      if (!prefix || !/^\{\\fad\(/.test(prefix)) {
        skipped.push({ eventId, trackId: binding.line.trackId, trackName: binding.line.name,
          lang: binding.line.lang, templates, reason: "无法安全合成渐变覆写，保留原行" });
        continue;
      }
      const textField = `${prefix}${event.text}`;
      const fields: Record<string, string> = { ...event.fields, text: textField };
      const rawValues = event.format.map((name, index) =>
        fields[name.trim().toLowerCase()] ?? event.rawValues[index] ?? "");
      overrides.set(eventId, [renderAssEventLine({ ...event, fields, text: textField, rawValues, originalLine: "" })]);
      continue;
    }
    const generated = buildGeneratedLines(event, binding, sheet, reliableK);
    if (!generated) {
      skipped.push({ eventId, trackId: binding.line.trackId, trackName: binding.line.name,
        lang: binding.line.lang, templates, reason: "无法安全复算源行的样式、边距或时间，保留原行" });
      continue;
    }
    overrides.set(eventId, generated);
  }

  return { ass: exportAssDocument(options.prepareOutput?.(outputDocument) ?? outputDocument, overrides), skipped };
}
