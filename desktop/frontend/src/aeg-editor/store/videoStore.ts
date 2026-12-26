import { createStore } from "../../common/createStore.ts";

export interface AegVideoState {
  src: string;
  /** A relink can keep the same media URL while changing the underlying file. */
  sourceRevision: number;
  audioOnly: boolean;
  fallbackOpen: boolean;
  collapsed: boolean;
  retrieving: boolean;
  retrievePct: string;
  transcoding: boolean;
  transcodePct: string;
  canTranscode: boolean;
  fbMsg: string;
  warn: string;
  usePath: string | null;
  badge: string | null;
  subBusy: string | null;
}

export const videoStore = createStore<AegVideoState>({
  src: "", sourceRevision: 0, audioOnly: false, fallbackOpen: false, collapsed: false, retrieving: false, retrievePct: "",
  transcoding: false, transcodePct: "", canTranscode: false, fbMsg: "", warn: "",
  usePath: null, badge: null, subBusy: null,
});
