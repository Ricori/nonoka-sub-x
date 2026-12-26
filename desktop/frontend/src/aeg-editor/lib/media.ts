import { createStore } from "../../common/createStore.ts";

let videoEl: HTMLVideoElement | null = null;
let subCanvasEl: HTMLCanvasElement | null = null;
let presentedAegVideoFrameTime: number | null = null;
let presentedAegVideoMediaTime: number | null = null;
let aegVideoFrameTimes: number[] | null = null;
let aegAudioKeyframeMarkers: number[] = [];
let aegVideoFrameIndexMediaID = "";
let aegVideoFrameIndexSourceRevision = -1;
let pendingMetadataSync: { element: HTMLVideoElement; listener: () => void } | null = null;
let pendingAegVideoRestoreTime: number | null = null;

export const aegVideoFrameTimesStore = createStore({
  revision: 0, ready: false, audioKeyframeMarkers: [] as number[], mediaID: "", sourceRevision: -1,
});
export const aegPresentedVideoFrameStore = createStore<{ time: number | null; index: number | null }>({
  time: null, index: null,
});
const notifyFrameTimesChanged = () => aegVideoFrameTimesStore.set(state => ({
  revision: state.revision + 1, ready: aegVideoFrameTimes !== null,
  audioKeyframeMarkers: [...aegAudioKeyframeMarkers],
  mediaID: aegVideoFrameIndexMediaID, sourceRevision: aegVideoFrameIndexSourceRevision,
}));

export function setVideoEl(element: HTMLVideoElement | null, getPlayhead?: () => number) {
  if (pendingMetadataSync) {
    pendingMetadataSync.element.removeEventListener("loadedmetadata", pendingMetadataSync.listener);
    pendingMetadataSync = null;
  }
  videoEl = element;
  if (!element) pendingAegVideoRestoreTime = null;
  if (!element || !getPlayhead) return;
  const syncPlayhead = () => {
    if (videoEl !== element || element.readyState < 1) return;
    safeSeekVideo(getPlayhead());
    element.removeEventListener("loadedmetadata", syncPlayhead);
    if (pendingMetadataSync?.listener === syncPlayhead) pendingMetadataSync = null;
  };
  if (element.readyState >= 1) syncPlayhead();
  else {
    pendingMetadataSync = { element, listener: syncPlayhead };
    element.addEventListener("loadedmetadata", syncPlayhead);
  }
}

export const video = () => videoEl;
export const videoSize = () => videoEl?.videoWidth && videoEl.videoHeight
  ? { width: videoEl.videoWidth, height: videoEl.videoHeight } : undefined;

function frameIndexAtMediaTime(frameTimes: readonly number[], mediaTime: number): number | null {
  if (!frameTimes.length || !Number.isFinite(mediaTime)) return null;
  let low = 0, high = frameTimes.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (frameTimes[middle] < mediaTime) low = middle + 1;
    else high = middle;
  }
  return low === frameTimes.length ? frameTimes.length - 1
    : low > 0 && Math.abs(frameTimes[low - 1] - mediaTime) < Math.abs(frameTimes[low] - mediaTime) ? low - 1 : low;
}

function frameStartTimeAtIndex(frameTimes: readonly number[], index: number): number {
  if (index === 0) return 0;
  const previousMs = Math.round(frameTimes[index - 1] * 1000);
  const currentMs = Math.round(frameTimes[index] * 1000);
  return Math.max(0, previousMs + Math.ceil((currentMs - previousMs) / 2)) / 1000;
}

export function aegVideoFrameStartTime(frameTimes: readonly number[], mediaTime: number): number | null {
  const index = frameIndexAtMediaTime(frameTimes, mediaTime);
  return index === null ? null : frameStartTimeAtIndex(frameTimes, index);
}

function publishPresentedFrame(mediaTime: number | null) {
  const frameTimes = aegVideoFrameTimes;
  const index = mediaTime !== null && frameTimes ? frameIndexAtMediaTime(frameTimes, mediaTime) : null;
  const time = index !== null && frameTimes ? frameTimes[index] : null;
  presentedAegVideoFrameTime = index !== null && frameTimes ? frameStartTimeAtIndex(frameTimes, index) : null;
  aegPresentedVideoFrameStore.set({ time, index });
}

export const resetPresentedAegVideoFrameTime = () => {
  presentedAegVideoFrameTime = null;
  presentedAegVideoMediaTime = null;
  aegPresentedVideoFrameStore.set({ time: null, index: null });
};

export function clearStalePresentedAegVideoFrame(currentTime: number) {
  const index = aegVideoFrameTimes ? frameIndexAtMediaTime(aegVideoFrameTimes, currentTime) : null;
  // A seeking event can arrive after the callback for the newly presented frame.
  if (index !== null && index === aegPresentedVideoFrameStore.get().index) return;
  resetPresentedAegVideoFrameTime();
}

export const clearAegVideoFrameTimes = () => {
  aegVideoFrameTimes = null;
  aegAudioKeyframeMarkers = [];
  aegVideoFrameIndexMediaID = "";
  aegVideoFrameIndexSourceRevision = -1;
  resetPresentedAegVideoFrameTime();
  notifyFrameTimesChanged();
};

export function setAegVideoFrameTimes(frameTimes: number[] | null) {
  const valid = frameTimes !== null && frameTimes.length > 0
    && frameTimes.every((time, index) => Number.isFinite(time) && (index === 0 || time >= frameTimes[index - 1]));
  aegVideoFrameTimes = valid && frameTimes ? [...frameTimes] : null;
  aegAudioKeyframeMarkers = [];
  aegVideoFrameIndexMediaID = "";
  aegVideoFrameIndexSourceRevision = -1;
  publishPresentedFrame(presentedAegVideoMediaTime);
  notifyFrameTimesChanged();
}

export function setAegVideoFrameIndex(index: {
  frameTimes: number[];
  audioKeyframeMarkers: number[];
}, mediaID: string, sourceRevision: number) {
  const validFrameTimes = index.frameTimes.length > 0
    && index.frameTimes.every((time, position) => Number.isFinite(time)
      && (position === 0 || time >= index.frameTimes[position - 1]));
  const validMarkers = index.audioKeyframeMarkers.every((time, position) => Number.isFinite(time)
    && (position === 0 || time >= index.audioKeyframeMarkers[position - 1]));
  aegVideoFrameTimes = validFrameTimes && validMarkers ? [...index.frameTimes] : null;
  aegAudioKeyframeMarkers = validFrameTimes && validMarkers ? [...index.audioKeyframeMarkers] : [];
  aegVideoFrameIndexMediaID = aegVideoFrameTimes ? mediaID : "";
  aegVideoFrameIndexSourceRevision = aegVideoFrameTimes ? sourceRevision : -1;
  publishPresentedFrame(presentedAegVideoMediaTime);
  notifyFrameTimesChanged();
}

export const getAegVideoFrameTimes = () => aegVideoFrameTimes;
export const setPresentedAegVideoFrameTime = (mediaTime: number | null) => {
  presentedAegVideoMediaTime = mediaTime !== null && Number.isFinite(mediaTime) ? mediaTime : null;
  publishPresentedFrame(presentedAegVideoMediaTime);
};
export const getPresentedAegVideoFrameTime = () => presentedAegVideoFrameTime;
export const setSubCanvasEl = (element: HTMLCanvasElement | null) => { subCanvasEl = element; };
export const subCanvas = () => subCanvasEl;

export function safeSeekVideo(time: number) {
  if (!videoEl || videoEl.currentTime === time) return;
  // Invalidate before assigning currentTime; the browser's seeking event can arrive later.
  resetPresentedAegVideoFrameTime();
  try { videoEl.currentTime = time; } catch { /* video metadata is not ready */ }
}

export function preserveAegVideoTimeForSourceChange() {
  const time = videoEl?.currentTime;
  pendingAegVideoRestoreTime = videoEl && videoEl.readyState >= 1 && typeof time === "number"
    && Number.isFinite(time) && time >= 0 ? time : null;
}

export function restoreAegVideoTimeAfterMetadata(fallbackTime: number) {
  const time = pendingAegVideoRestoreTime;
  pendingAegVideoRestoreTime = null;
  safeSeekVideo(time ?? fallbackTime);
}

export function disposeAegMedia() {
  setVideoEl(null);
  setSubCanvasEl(null);
  clearAegVideoFrameTimes();
}
