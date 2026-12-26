import { createStore } from "../../common/createStore.ts";
import { trackNameOf } from "../lib/assProjection.ts";
import type { SharedSubtitleDocument } from "../../subtitles/sharedDocument.ts";
import type { SubtitleEffectBinding } from "../../subtitles/types.ts";
import type { Peaks, Seg, Track, TrackMeta, Ti } from "../types.ts";

export interface AegDocumentState {
  segs: Seg[];
  tracks: Track[];
  trackMeta: TrackMeta | null;
  effects: SubtitleEffectBinding[];
  assDocument: SharedSubtitleDocument | null;
  legacyOriginalOutputEnabled?: boolean;
  originalSourceEventIDs: string[];
  styles: string;
  rev: number;
  title: string;
  videoFp: string | null;
  peaks: Peaks | null;
  version: number;
}

export const docStore = createStore<AegDocumentState>({
  segs: [], tracks: [], trackMeta: null, effects: [], assDocument: null,
  legacyOriginalOutputEnabled: undefined, originalSourceEventIDs: [],
  styles: "", rev: 0, title: "", videoFp: null, peaks: null, version: 0,
});

export const bumpDoc = () => docStore.set(state => ({ version: state.version + 1 }));

export function locateSeg(segment: Seg): { ti: Ti; i: number } | null {
  const state = docStore.get();
  const defaultIndex = state.segs.indexOf(segment);
  if (defaultIndex >= 0) return { ti: -1, i: defaultIndex };
  for (let ti = 0; ti < state.tracks.length; ti++) {
    const index = state.tracks[ti].segs.indexOf(segment);
    if (index >= 0) return { ti, i: index };
  }
  return null;
}

export function trackName(ti: Ti): string {
  const state = docStore.get();
  return trackNameOf({ segs: state.segs, tracks: state.tracks, trackMeta: state.trackMeta }, ti);
}
