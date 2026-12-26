import { aegSubtitles } from "./aegSubtitles.ts";

export interface AegVSFilterModPreview {
  setTrack(ass: string): Promise<void>;
  render(seconds: number, width: number, height: number, invalidateOlderFrame?: boolean): Promise<void>;
  destroy(): Promise<void>;
}

export function usesAegVSFilterModPreview(): boolean {
  return typeof window !== "undefined"
    && !!(window as Window & { chrome?: { webview?: unknown } }).chrome?.webview
    && typeof navigator !== "undefined"
    && /Windows NT/i.test(navigator.userAgent);
}

class FixedRendererPreview implements AegVSFilterModPreview {
  private trackGeneration = 0;
  private trackUpdate: Promise<void> = Promise.resolve();
  private latestTrackUpdate: Promise<void> = Promise.resolve();
  private pending: { generation: number; frameEpoch: number; seconds: number; width: number; height: number } | null = null;
  private renderLoop: Promise<void> | null = null;
  private frameEpoch = 0;
  private requestedTrack: string;
  private appliedTrack: string;
  private destroyed = false;
  private readonly canvas: HTMLCanvasElement;
  private readonly sessionID: string;
  private readonly onError?: (error: unknown) => void;

  private constructor(
    canvas: HTMLCanvasElement,
    sessionID: string,
    initialAss: string,
    onError?: (error: unknown) => void,
  ) {
    this.canvas = canvas;
    this.sessionID = sessionID;
    this.requestedTrack = initialAss;
    this.appliedTrack = initialAss;
    this.onError = onError;
  }

  static async create(canvas: HTMLCanvasElement, ass: string, onError?: (error: unknown) => void) {
    const sessionID = await aegSubtitles.openRenderer(ass);
    return new FixedRendererPreview(canvas, sessionID, ass, onError);
  }

  setTrack(ass: string): Promise<void> {
    if (this.destroyed) return Promise.reject(new Error("VSFilterMod 预览会话已关闭"));
    if (ass === this.requestedTrack) return this.latestTrackUpdate;
    const generation = ++this.trackGeneration;
    this.requestedTrack = ass;
    let update: Promise<void>;
    update = this.trackUpdate.catch(() => {}).then(async () => {
      if (this.destroyed || generation !== this.trackGeneration) return;
      await aegSubtitles.setTrack(this.sessionID, ass);
      this.appliedTrack = ass;
    }).catch(error => {
      if (generation === this.trackGeneration) {
        this.requestedTrack = this.appliedTrack;
        this.trackGeneration++;
        if (this.latestTrackUpdate === update) this.latestTrackUpdate = Promise.resolve();
      }
      throw error;
    });
    this.latestTrackUpdate = update;
    this.trackUpdate = update.catch(() => {});
    return update;
  }

  render(seconds: number, width: number, height: number, invalidateOlderFrame = false): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    if (invalidateOlderFrame) this.frameEpoch++;
    const generation = this.trackGeneration;
    this.pending = { generation, frameEpoch: this.frameEpoch, seconds, width, height };
    return this.scheduleRender();
  }

  private scheduleRender(): Promise<void> {
    if (!this.renderLoop) {
      this.renderLoop = this.drain().finally(() => {
        this.renderLoop = null;
        if (this.pending && !this.destroyed) void this.scheduleRender().catch(() => {});
      });
    }
    return this.renderLoop;
  }

  private async drain(): Promise<void> {
    while (this.pending && !this.destroyed) {
      const request = this.pending;
      this.pending = null;
      try {
        await this.trackUpdate;
      } catch {
        // Track callers surface the update error; do not render the prior track as if it succeeded.
        continue;
      }
      if (this.destroyed || request.generation !== this.trackGeneration) continue;
      try {
        const dataURL = await aegSubtitles.renderOverlay(
          this.sessionID, request.width, request.height, request.seconds,
        );
        if (this.destroyed || request.frameEpoch !== this.frameEpoch || request.generation !== this.trackGeneration) continue;
        const image = new Image();
        image.src = dataURL;
        await image.decode();
        if (this.destroyed || request.frameEpoch !== this.frameEpoch || request.generation !== this.trackGeneration) continue;
        const context = this.canvas.getContext("2d");
        if (!context) throw new Error("字幕预览画布不可用");
        if (this.canvas.width !== request.width || this.canvas.height !== request.height) {
          this.canvas.width = request.width;
          this.canvas.height = request.height;
        }
        context.clearRect(0, 0, request.width, request.height);
        context.drawImage(image, 0, 0, request.width, request.height);
      } catch (error) {
        this.pending = null;
        this.onError?.(error);
        throw error;
      }
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pending = null;
    await this.renderLoop?.catch(() => {});
    await this.trackUpdate.catch(() => {});
    await aegSubtitles.closeRenderer(this.sessionID);
  }
}

export function createAegVSFilterModPreview(
  canvas: HTMLCanvasElement,
  ass: string,
  onError?: (error: unknown) => void,
): Promise<AegVSFilterModPreview> {
  return FixedRendererPreview.create(canvas, ass, onError);
}
