import { createStore } from "../../common/createStore.ts";
import { docStore, locateSeg } from "./docStore.ts";
import type { Seg, Ti } from "../types.ts";

interface SelectionState {
  curTrack: Ti;
  sel: number;
  selSet: Set<Seg>;
  preview: Set<Seg> | null;
}

export const selStore = createStore<SelectionState>({ curTrack: -1, sel: -1, selSet: new Set(), preview: null });

export function setActiveTrack(ti: Ti, _options: { silent?: boolean } = {}) {
  const state = selStore.get();
  const candidates = ti < 0 ? docStore.get().segs : docStore.get().tracks[ti]?.segs ?? [];
  const selected = [...state.selSet].filter(segment => candidates.includes(segment));
  const primary = candidates.findIndex(segment => selected.includes(segment));
  selStore.set({ curTrack: ti, sel: primary, selSet: new Set(selected), preview: null });
}

export function setSelectionSegs(segments: Seg[], _options: { scroll?: boolean } = {}) {
  const selSet = new Set(segments.filter(Boolean));
  const first = segments.find(segment => !!locateSeg(segment));
  const location = first ? locateSeg(first) : null;
  const curTrack = location?.ti ?? selStore.get().curTrack;
  const currentSegments = curTrack < 0 ? docStore.get().segs : docStore.get().tracks[curTrack]?.segs ?? [];
  const sel = currentSegments.findIndex(segment => selSet.has(segment));
  selStore.set({ curTrack, sel, selSet, preview: null });
}

export function deselect() { selStore.set({ sel: -1, selSet: new Set(), preview: null }); }
export function restoreSelection(curTrack: Ti, sel: number) { selStore.set({ curTrack, sel, selSet: new Set(), preview: null }); }
