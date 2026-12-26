import { createStore } from "../../common/createStore.ts";

export interface AegViewState {
  duration: number;
  t0: number;
  t1: number;
  pps: number;
  blkWin: [number, number] | null;
}

export const viewStore = createStore<AegViewState>({
  duration: 60, t0: 0, t1: 60, pps: 46, blkWin: null,
});

export function setDuration(duration: number) {
  viewStore.set({ duration, t0: 0, t1: duration });
}
