import { createSubtitlePreviewStartupGate } from "../../media/subtitlePreviewStartupGate.ts";
import { toast } from "../store/uiStore.ts";
import { videoStore } from "../store/videoStore.ts";
import { destroySubtitles, initSubtitles } from "./subtitles.ts";

const startup = createSubtitlePreviewStartupGate(() => {
  void initSubtitles(text => videoStore.set({ subBusy: text }))
    .catch(error => toast("字幕预览渲染器加载失败：" + (error instanceof Error ? error.message : String(error))));
}, destroySubtitles);

export const markSubtitlePreviewBootReady = () => startup.markBootReady();
export const markSubtitlePreviewCanvasMounted = (canvas: HTMLCanvasElement) => startup.markCanvasMounted(canvas);
export const markSubtitlePreviewCanvasUnmounted = (canvas: HTMLCanvasElement) => startup.markCanvasUnmounted(canvas);
