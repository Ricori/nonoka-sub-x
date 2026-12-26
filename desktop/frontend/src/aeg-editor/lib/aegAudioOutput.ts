import { aegMediaElementVolume } from "../../audio/aegAudioRendering.ts";

export function aegAudioOutputGain(position: number): number {
  const boundedPosition = Math.max(0, Math.min(100, Number.isFinite(position) ? position : 50));
  return Math.pow(boundedPosition / 50, 3);
}

/** Display the Aeg slider's actual gain as a percentage of normal volume (1×). */
export function formatAegAudioOutputGainPercent(position: number): string {
  const percent = aegAudioOutputGain(position) * 100;
  if (percent === 0) return "0%";
  const roundedPercent = Number(percent.toFixed(2));
  return `${roundedPercent === 0 ? "<0.01" : roundedPercent}%`;
}

interface AudioOutputContext {
  readonly state: AudioContextState;
  readonly destination: AudioDestinationNode;
  resume(): Promise<void>;
  close(): Promise<void>;
  createMediaElementSource(element: HTMLMediaElement): MediaElementAudioSourceNode;
  createGain(): GainNode;
}

interface AudioOutputState {
  context: AudioOutputContext;
  position: number;
  source: MediaElementAudioSourceNode | null;
  gain: GainNode | null;
  setup: Promise<boolean> | null;
  disposed: boolean;
}

const AMPLIFICATION_ERROR = "音量放大不可用，已保留视频的原生音量。";

/**
 * Keep the HTML media element as the only playback clock. Its output is routed
 * through one per-element gain node only when Aeg requests a value above 1×.
 */
export function createAegAudioOutputController(createContext: () => AudioOutputContext) {
  const outputs = new WeakMap<HTMLMediaElement, AudioOutputState>();

  const report = (onError?: (message: string) => void) => onError?.(AMPLIFICATION_ERROR);

  function resumeState(state: AudioOutputState, onError?: (message: string) => void): Promise<boolean> {
    if (state.setup) return state.setup;
    try {
      return state.context.resume().then(() => true).catch(() => {
        report(onError);
        return false;
      });
    } catch {
      report(onError);
      return Promise.resolve(false);
    }
  }

  async function setupOutput(
    element: HTMLMediaElement,
    state: AudioOutputState,
    resumePromise: Promise<void>,
    onError?: (message: string) => void,
  ): Promise<boolean> {
    try {
      await resumePromise;
      if (state.disposed || outputs.get(element) !== state) return false;

      // The user may have moved the slider back below unity while resume was
      // pending. In that case, preserve the direct element route entirely.
      if (state.position <= 50) {
        element.volume = aegMediaElementVolume(state.position);
        outputs.delete(element);
        await state.context.close();
        return true;
      }

      const gain = state.context.createGain();
      const source = state.context.createMediaElementSource(element);
      state.gain = gain;
      state.source = source;
      gain.gain.value = aegAudioOutputGain(state.position);
      source.connect(gain);
      gain.connect(state.context.destination);
      element.volume = 1;
      return true;
    } catch {
      if (state.source) {
        // MediaElementAudioSourceNode permanently replaces direct media
        // output. If connection failed after creation, try a unity route through
        // the same source so playback does not become silent.
        try {
          state.source.disconnect();
          state.source.connect(state.context.destination);
          state.gain?.disconnect();
          state.gain = null;
          element.volume = aegMediaElementVolume(state.position);
          report(onError);
          return false;
        } catch {
          // The graph cannot be recovered; the caller still receives a visible
          // error and stage teardown will close the context.
        }
      } else {
        outputs.delete(element);
        element.volume = aegMediaElementVolume(state.position);
        try { await state.context.close(); } catch { /* preserve native playback */ }
      }
      report(onError);
      return false;
    }
  }

  async function setVolume(
    element: HTMLMediaElement | null,
    position: number,
    onError?: (message: string) => void,
  ): Promise<boolean> {
    if (!element) return false;
    const boundedPosition = Math.max(0, Math.min(100, Number.isFinite(position) ? position : 50));
    const desiredGain = aegAudioOutputGain(boundedPosition);
    let state = outputs.get(element);

    if (!state && desiredGain <= 1) {
      element.volume = aegMediaElementVolume(boundedPosition);
      return true;
    }

    if (!state) {
      let context: AudioOutputContext;
      try {
        context = createContext();
      } catch {
        element.volume = aegMediaElementVolume(boundedPosition);
        report(onError);
        return false;
      }
      const setupState: AudioOutputState = { context, position: boundedPosition, source: null, gain: null, setup: null, disposed: false };
      state = setupState;
      outputs.set(element, setupState);
      // Before a source node exists, keep the working native route at its cap.
      element.volume = 1;
      try {
        // Call resume in the slider's user-activation task, before any await.
        const resumePromise = context.resume();
        const setup = setupOutput(element, setupState, resumePromise, onError).finally(() => {
          if (outputs.get(element) === setupState) setupState.setup = null;
        });
        setupState.setup = setup;
        return setup;
      } catch {
        outputs.delete(element);
        element.volume = aegMediaElementVolume(boundedPosition);
        void context.close().catch(() => {});
        report(onError);
        return false;
      }
    }

    state.position = boundedPosition;
    if (state.setup) {
      element.volume = desiredGain <= 1 ? aegMediaElementVolume(boundedPosition) : 1;
      return state.setup;
    }
    if (!state.source) {
      element.volume = aegMediaElementVolume(boundedPosition);
      return false;
    }

    element.volume = desiredGain <= 1 ? aegMediaElementVolume(boundedPosition) : 1;
    if (state.gain) {
      state.gain.gain.value = Math.max(1, desiredGain);
    } else if (desiredGain > 1) {
      report(onError);
      return resumeState(state).then(() => false);
    }
    return resumeState(state, onError);
  }

  function resume(element: HTMLMediaElement | null, onError?: (message: string) => void): Promise<boolean> {
    if (!element) return Promise.resolve(false);
    const state = outputs.get(element);
    return state ? resumeState(state, onError) : Promise.resolve(true);
  }

  async function dispose(element: HTMLMediaElement | null): Promise<void> {
    if (!element) return;
    const state = outputs.get(element);
    if (!state) return;
    state.disposed = true;
    outputs.delete(element);
    try { state.source?.disconnect(); } catch { /* already disconnected */ }
    try { state.gain?.disconnect(); } catch { /* already disconnected */ }
    try { await state.context.close(); } catch { /* the element is being removed */ }
  }

  return { setVolume, resume, dispose };
}

function createBrowserAudioContext(): AudioOutputContext {
  if (typeof AudioContext === "undefined") throw new Error("Web Audio 当前不可用");
  return new AudioContext();
}

const aegAudioOutput = createAegAudioOutputController(createBrowserAudioContext);

export const setAegAudioOutputVolume = aegAudioOutput.setVolume;
export const resumeAegAudioOutput = aegAudioOutput.resume;
export const disposeAegAudioOutput = aegAudioOutput.dispose;
