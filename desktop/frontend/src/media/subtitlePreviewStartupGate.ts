/**
 * 字幕预览依赖两项彼此独立的条件：工程数据可渲染，以及 React 已提交视频画布。
 * 两者的先后由编辑模式和代码分块决定，不能把任一方当成另一方已经完成的信号。
 * React effect 可能在同一画布上重跑；只有画布身份变了才重建 JASSUB。
 */
export function createSubtitlePreviewStartupGate(start: () => void, stop: () => void = () => {}) {
  let bootReady = false;
  let canvasMounted: object | null = null;
  let activeCanvas: object | null = null;
  let started = false;

  const tryStart = () => {
    if (!bootReady || !canvasMounted) return;
    if (started && activeCanvas === canvasMounted) return;
    if (started) stop();
    started = true;
    activeCanvas = canvasMounted;
    start();
  };

  return {
    markBootReady() {
      bootReady = true;
      tryStart();
    },
    markCanvasMounted(canvas: object) {
      canvasMounted = canvas;
      tryStart();
    },
    markCanvasUnmounted(canvas: object) {
      if (canvasMounted === canvas) canvasMounted = null;
    },
  };
}
