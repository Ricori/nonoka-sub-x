import { createStore } from "../../common/createStore.ts";

export type PlaybackSource = "media" | "aeg-audio" | "aeg-audio-fixed";
export const playStore = createStore<{ t: number; playing: boolean; rate: number; source: PlaybackSource }>({
  t: 0, playing: false, rate: 1, source: "media",
});
