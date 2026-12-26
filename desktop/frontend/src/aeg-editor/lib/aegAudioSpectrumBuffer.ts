import type { AudioSpectrumResult } from "../../bridge/library.ts";
import {
  aegSpectrumCoversViewport,
  aegSpectrumIntersectsViewport,
  aegSpectrumRequestForViewport,
  type AegAudioTimeViewport,
} from "../../audio/aegAudioRendering.ts";

export type AegAudioSpectrumProvider = (
  start: number,
  duration: number,
  columns: number,
) => Promise<AudioSpectrumResult>;

type ScrollDirection = -1 | 1;
type SpectrumRequest = NonNullable<ReturnType<typeof aegSpectrumRequestForViewport>>;

interface InFlightSpectrumRequest {
  kind: "visible" | "lookahead";
  direction: ScrollDirection | null;
  range: SpectrumRequest;
}

const maxInFlightSpectrumRequests = 2;

function spectrumRequestCoversViewport(
  request: SpectrumRequest,
  viewport: AegAudioTimeViewport,
  minimumColumns: number,
): boolean {
  const viewportDuration = viewport.end - viewport.start;
  const timeTolerance = 0.001 + 1e-9;
  const densityDuration = Math.max(viewportDuration, request.duration - timeTolerance);
  return viewportDuration > 0
    && request.start <= viewport.start + timeTolerance
    && request.start + request.duration + timeTolerance >= viewport.end
    && request.columns * viewportDuration / densityDuration + 1e-9 >= minimumColumns;
}

/** Keep an active FFT range and one directional lookahead, with two bounded RPC slots. */
export function createAegAudioSpectrumBuffer(
  requestSpectrum: AegAudioSpectrumProvider,
  onSpectrum: (result: AudioSpectrumResult) => void,
) {
  let viewport: AegAudioTimeViewport | null = null;
  let mediaDuration = 0;
  let bounds: AegAudioTimeViewport | undefined;
  let width = 1;
  let enabled = false;
  let disposed = false;
  let result: AudioSpectrumResult | null = null;
  let lookahead: AudioSpectrumResult | null = null;
  let lookaheadDirection: ScrollDirection | null = null;
  let direction: ScrollDirection | null = null;
  let previousViewport: AegAudioTimeViewport | null = null;
  let lastLookaheadStart: number | null = null;
  let failedVisibleRange: SpectrumRequest | null = null;
  const inFlight = new Set<InFlightSpectrumRequest>();

  const startRequest = (range: SpectrumRequest, kind: InFlightSpectrumRequest["kind"]) => {
    if (disposed || inFlight.size >= maxInFlightSpectrumRequests) return;
    const request: InFlightSpectrumRequest = {
      kind,
      direction: kind === "lookahead" ? direction : null,
      range,
    };
    inFlight.add(request);
    void Promise.resolve().then(() => requestSpectrum(range.start, range.duration, range.columns)).then(data => {
      inFlight.delete(request);
      if (disposed) return;
      const latestViewport = viewport;
      if (!latestViewport) return;
      const requiredColumns = Math.min(width, 4096);
      const dataCoversViewport = aegSpectrumCoversViewport(data, latestViewport, requiredColumns);
      const activeCoversViewport = aegSpectrumCoversViewport(result, latestViewport, requiredColumns);

      if (request.kind === "lookahead") {
        if (!activeCoversViewport && dataCoversViewport) {
          result = data;
          lookahead = null;
          lookaheadDirection = null;
          onSpectrum(data);
        } else if (activeCoversViewport && result && request.direction !== null && request.direction === direction
          && (request.direction === 1
            ? data.start + data.duration > result.start + result.duration
            : request.direction === -1 && data.start < result.start)) {
          lookahead = data;
          lookaheadDirection = request.direction;
        } else if (!activeCoversViewport && aegSpectrumIntersectsViewport(data, latestViewport)) {
          // Keep a partially useful lookahead separate from the active range.
          // It can become the next complete viewport as scrolling continues.
          lookahead = data;
          lookaheadDirection = request.direction;
        } else {
          lookahead = null;
          lookaheadDirection = null;
        }
      } else if (dataCoversViewport && !activeCoversViewport) {
        result = data;
        lookahead = null;
        lookaheadDirection = null;
        onSpectrum(data);
      }
      ensure();
    }).catch(() => {
      inFlight.delete(request);
      if (disposed) return;
      // A failed prefetch must not keep newer visible demand queued behind it.
      // Visible failures are left for the next viewport update to retry, avoiding
      // an automatic request loop if the provider is persistently failing.
      const latestViewport = viewport;
      if (request.kind === "visible" && latestViewport
        && spectrumRequestCoversViewport(request.range, latestViewport, Math.min(width, 4096))) {
        failedVisibleRange = request.range;
      }
      if (request.kind === "lookahead" || (latestViewport
        && !spectrumRequestCoversViewport(request.range, latestViewport, Math.min(width, 4096)))) ensure();
    });
  };

  const startLookahead = () => {
    if (disposed || !enabled || !viewport || !result || !direction || lookahead || width < 1 || inFlight.size > 0) return;
    const visibleDuration = viewport.end - viewport.start;
    if (!(visibleDuration > 0)) return;

    const bufferedEnd = result.start + result.duration;
    const remaining = direction > 0 ? bufferedEnd - viewport.end : viewport.start - result.start;
    if (remaining > visibleDuration * 1.5) return;

    // Avoid issuing another expensive RPC just because the prior lookahead
    // completed. Scroll at least a quarter view before scheduling the next one.
    if (lastLookaheadStart !== null
      && Math.abs(viewport.start - lastLookaheadStart) < visibleDuration * 0.25) return;

    // Fetch around the first complete viewport that reaches the active range's
    // edge. Planning around the next viewport from the current position can
    // leave a gap when scrolling has already advanced while the current range
    // still covers the screen.
    const targetViewport = direction > 0
      ? { start: bufferedEnd - visibleDuration, end: bufferedEnd }
      : { start: result.start, end: result.start + visibleDuration };
    if (targetViewport.start < 0 || targetViewport.end <= targetViewport.start) return;
    const range = aegSpectrumRequestForViewport(targetViewport, mediaDuration, width, direction, bounds);
    if (!range) return;

    // Schedule only when this bounded request can cover the next viewport
    // before the active range stops covering it. At the 4096-column ceiling
    // there is no overscan budget, so a predictive range cannot overlap.
    const handoffViewport = direction > 0
      ? { start: bufferedEnd - visibleDuration, end: bufferedEnd }
      : { start: result.start, end: result.start + visibleDuration };
    const rangeEnd = range.start + range.duration;
    const canCoverHandoff = range.start <= handoffViewport.start + 0.001
      && rangeEnd + 0.001 >= handoffViewport.end
      && (direction > 0 ? rangeEnd > bufferedEnd + 0.001 : range.start < result.start - 0.001)
      && range.columns * visibleDuration / range.duration + 1e-9 >= Math.min(width, 4096);
    if (!canCoverHandoff) return;

    lastLookaheadStart = viewport.start;
    startRequest(range, "lookahead");
  };

  const ensure = () => {
    if (disposed || !enabled || !viewport) return;
    const requiredColumns = Math.min(width, 4096);
    if (aegSpectrumCoversViewport(result, viewport, requiredColumns)) return;

    const prefetched = lookahead;
    if (prefetched && aegSpectrumCoversViewport(prefetched, viewport, requiredColumns)) {
      result = prefetched;
      lookahead = null;
      lookaheadDirection = null;
      onSpectrum(prefetched);
      startLookahead();
      return;
    }
    if (lookahead) {
      lookahead = null;
      lookaheadDirection = null;
    }
    if ([...inFlight].some(request => spectrumRequestCoversViewport(request.range, viewport!, requiredColumns))) return;
    if (inFlight.size >= maxInFlightSpectrumRequests) return;

    const request = aegSpectrumRequestForViewport(viewport, mediaDuration, width, null, bounds);
    if (!request) return;
    if (failedVisibleRange && spectrumRequestCoversViewport(failedVisibleRange, viewport, requiredColumns)) return;
    failedVisibleRange = null;
    startRequest(request, "visible");
  };

  return {
    update(nextViewport: AegAudioTimeViewport, nextMediaDuration: number, nextWidth: number, nextEnabled: boolean,
      nextBounds?: AegAudioTimeViewport) {
      mediaDuration = nextMediaDuration;
      // A new public viewport update is the retry signal after a visible request
      // failed; internal completions must not silently retry the same demand.
      failedVisibleRange = null;
      const maximumMediaDuration = Number.isFinite(mediaDuration) && mediaDuration > 0 ? mediaDuration : Infinity;
      const scopeStart = Math.max(0, nextBounds && Number.isFinite(nextBounds.start) ? nextBounds.start : 0);
      const scopeEnd = Math.min(maximumMediaDuration,
        nextBounds && Number.isFinite(nextBounds.end) ? nextBounds.end : maximumMediaDuration);
      bounds = nextBounds ? { start: scopeStart, end: Math.max(scopeStart, scopeEnd) } : undefined;
      const start = Math.min(scopeEnd, Math.max(scopeStart, nextViewport.start));
      viewport = { start, end: Math.min(scopeEnd, Math.max(start, nextViewport.end)) };
      width = nextWidth;
      enabled = nextEnabled;
      const previous = previousViewport;
      const previousDuration = previous ? previous.end - previous.start : 0;
      const currentDuration = viewport.end - viewport.start;
      if (previous && Math.abs(previousDuration - currentDuration) <= Math.max(0.001, currentDuration * 0.01)) {
        const delta = viewport.start - previous.start;
        if (Math.abs(delta) > 0.001) {
          const nextDirection: ScrollDirection = delta > 0 ? 1 : -1;
          if (direction !== nextDirection) lastLookaheadStart = null;
          direction = nextDirection;
        }
      } else if (previous) {
        direction = null;
        lastLookaheadStart = null;
      }
      previousViewport = viewport;
      if (lookahead && direction && lookaheadDirection && lookaheadDirection !== direction
        && !aegSpectrumCoversViewport(lookahead, viewport, Math.min(width, 4096))) {
        lookahead = null;
        lookaheadDirection = null;
      }
      ensure();
      if (aegSpectrumCoversViewport(result, viewport, Math.min(width, 4096))) startLookahead();
    },
    current() { return result; },
    dispose() {
      disposed = true;
      result = null;
      lookahead = null;
      previousViewport = null;
      viewport = null;
      // Wails RPCs cannot be aborted; releasing the buffer makes every late
      // completion inert while the provider settles independently.
      inFlight.clear();
    },
  };
}
