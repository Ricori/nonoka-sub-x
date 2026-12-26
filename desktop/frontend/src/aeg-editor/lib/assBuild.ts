import { buildAssFromWithSources, outputLinesOf, unknownStylesOf } from "./assProjection.ts";
import { composeSheet } from "../../subtitles/styles.ts";
import { renderSharedAssWithEffects, type SharedAssEffectRender } from "./sharedEffectRender.ts";
import { aegVisibleSubtitleDocument } from "../../subtitles/aegOriginalVisibility.ts";
import { sharedAssStylesText, type SharedSubtitleDocument } from "../../subtitles/sharedDocument.ts";
import { hasExplicitAegKaraokeTags } from "../aegKaraoke.ts";
import type { SubtitleSource } from "../../subtitles/types.ts";
import type { OutputLine } from "./assProjection.ts";
import { docStore } from "../store/docStore.ts";

export const docSource = (): SubtitleSource => {
  const { segs, tracks, trackMeta, effects, originalSourceEventIDs } = docStore.get();
  return { segs, tracks, trackMeta, effects, originalSourceEventIDs };
};

function currentSheet() {
  const state = docStore.get();
  return composeSheet(state.assDocument ? sharedAssStylesText(state.assDocument) : state.styles);
}

export const outputLines = (): OutputLine[] => outputLinesOf(docSource(), currentSheet());
export const unknownStyles = (): string[] => unknownStylesOf(docSource(), currentSheet());

// Aegisub 3.4.2 AssFixStylesFilter checks names case-insensitively but
// preserves the spelling of every match, including aliases such as CN for cn.
function renderingCopy(document: SharedSubtitleDocument): SharedSubtitleDocument {
  // Boost lowercases UTF-8 bytes here, without Unicode case folding.
  const key = (name = "") => name.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const styles = new Set(document.styles.map(style => key(style.fields.name)));
  return {
    ...document,
    events: document.events.map(event => styles.has(key(event.fields.style))
      ? event : { ...event, fields: { ...event.fields, style: "Default" } }),
  };
}

export function buildAssWithReport(target: "file" | "render" = "file"): SharedAssEffectRender {
  const { assDocument } = docStore.get();
  const sheet = currentSheet();
  const source = docSource();
  return assDocument
    ? renderSharedAssWithEffects(
      aegVisibleSubtitleDocument(assDocument, [...source.segs, ...source.tracks.flatMap(track => track.segs)]),
      { ...source,
        trackMeta: source.trackMeta ? {
          ...source.trackMeta,
          ja: { ...source.trackMeta.ja, hidden: false },
          zh: { ...source.trackMeta.zh, hidden: false },
        } : null,
        tracks: source.tracks.map(track => ({
          ...track,
          ja: { ...track.ja, hidden: false },
          zh: { ...track.zh, hidden: false },
        })),
      }, sheet, {
        isReliableKSource: event => hasExplicitAegKaraokeTags(event.text),
        prepareOutput: target === "render" ? renderingCopy : undefined,
      })
    : { ass: buildAssFromWithSources(docSource(), sheet).ass, skipped: [] };
}

export const buildRenderAss = () => buildAssWithReport("render").ass;
export const buildAss = () => buildAssWithReport().ass;
export const buildAssForSharedDocument = () => buildAssFromWithSources(docSource(), currentSheet());
export const sharedEffectSkips = () => buildAssWithReport().skipped;
