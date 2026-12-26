import JASSUB from "jassub";
import workerUrl from "jassub/dist/worker/worker.js?worker&url";
import webViewWorkerUrl from "../../subtitles/vendor/jassub-worker.js?url";
import wasmUrl from "jassub/dist/wasm/jassub-worker-modern.wasm?url";
import { createAegVSFilterModPreview, usesAegVSFilterModPreview } from "./vsfilterModPreview.ts";

const fontUrl = (file: string) => new URL(`fonts/${file}`, document.baseURI).href;
const bundledFontUrls = () => [fontUrl("FZZhunYuan.woff2"), fontUrl("JingNanBoBoHei.woff2")];
const isWebView2 = () => typeof window !== "undefined"
  && !!(window as Window & { chrome?: { webview?: unknown } }).chrome?.webview;

export interface AegStylePreviewRenderer {
  setTrack(ass: string, width: number, height: number): Promise<void>;
  loadFontFamily(family: string, loadFonts: () => Promise<Uint8Array[]>): Promise<void>;
  destroy(): Promise<void>;
}

/** A short-lived, independent libass renderer for the modal's draft preview. */
export async function createAegStylePreviewRenderer(
  canvas: HTMLCanvasElement,
  initialAss: string,
): Promise<AegStylePreviewRenderer> {
  if (usesAegVSFilterModPreview()) {
    const fixed = await createAegVSFilterModPreview(canvas, initialAss);
    return {
      async setTrack(ass, width, height) {
        await fixed.setTrack(ass);
        await fixed.render(0, width, height, true);
      },
      // VSFilterMod resolves Windows-installed fonts through its native renderer.
      async loadFontFamily() {},
      destroy: () => fixed.destroy(),
    };
  }
  const instance = new JASSUB({
    canvas, subContent: initialAss,
    workerUrl: isWebView2() ? webViewWorkerUrl : workerUrl,
    wasmUrl, modernWasmUrl: wasmUrl,
    fonts: bundledFontUrls(), defaultFont: "方正准圆_GBK", queryFonts: false,
  });
  await instance.ready;
  let disposed = false;
  let updates = Promise.resolve();
  const loadedFontFamilies = new Set<string>();
  const enqueue = (update: () => Promise<void>) => {
    const next = updates.catch(() => {}).then(update);
    updates = next.catch(() => {});
    return next;
  };
  return {
    setTrack(ass, width, height) {
      return enqueue(async () => {
        if (disposed) return;
        await instance.renderer.setTrack(ass);
        if (disposed) return;
        await instance.manualRender({ mediaTime: 0, expectedDisplayTime: performance.now(), width, height }, true);
      });
    },
    loadFontFamily(family, loadFonts) {
      const key = family.trim().toLocaleLowerCase();
      if (!key) return Promise.resolve();
      return enqueue(async () => {
        if (disposed || loadedFontFamilies.has(key)) return;
        const fonts = await loadFonts();
        if (disposed || fonts.length === 0) return;
        await instance.renderer.addFonts(fonts);
        loadedFontFamilies.add(key);
      });
    },
    async destroy() {
      disposed = true;
      await updates.catch(() => {});
      await instance.destroy();
    },
  };
}
