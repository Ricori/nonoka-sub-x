import { parseAegAssTime } from "./aegWorkspace.ts";
import { registerAegCommandHandler } from "./aegCommands.ts";
import type { SharedAssEvent } from "../subtitles/sharedDocument.ts";

export interface AegAudioClipSelection {
  mediaID: string;
  audioReady: boolean;
  events: readonly SharedAssEvent[];
  selectedEventIDs: ReadonlySet<string>;
  visibleEventIDs: ReadonlySet<string>;
}

interface AegAudioClipRange {
  mediaID: string;
  startMS: number;
  endMS: number;
}

interface AegAudioClipDependencies {
  getSelection(): AegAudioClipSelection;
  chooseDestination(): Promise<string>;
  saveAudioClip(mediaID: string, destination: string, startMS: number, endMS: number): Promise<void>;
  reportFailure(error: unknown): void;
}

function selectedAudioClipRange(selection: AegAudioClipSelection): AegAudioClipRange | null {
  if (!selection.audioReady || !selection.mediaID) return null;

  let startMS = Number.POSITIVE_INFINITY;
  let endMS = Number.NEGATIVE_INFINITY;
  for (const event of selection.events) {
    if (!selection.selectedEventIDs.has(event.id) || !selection.visibleEventIDs.has(event.id)) continue;
    startMS = Math.min(startMS, Math.round(parseAegAssTime(event.fields.start) * 1000));
    endMS = Math.max(endMS, Math.round(parseAegAssTime(event.fields.end) * 1000));
  }
  if (!Number.isFinite(startMS) || !Number.isFinite(endMS)) return null;
  return { mediaID: selection.mediaID, startMS, endMS };
}

/** Binds the native grid command to the applied Event times and current visible selection. */
export function registerAegAudioClipCommand(dependencies: AegAudioClipDependencies) {
  return registerAegCommandHandler("audio/save/clip", {
    enabled: () => selectedAudioClipRange(dependencies.getSelection()) !== null,
    execute: async () => {
      const range = selectedAudioClipRange(dependencies.getSelection());
      if (!range) return;
      try {
        const chosenPath = await dependencies.chooseDestination();
        if (!chosenPath) return;
        await dependencies.saveAudioClip(
          range.mediaID,
          chosenPath,
          range.startMS,
          range.endMS,
        );
      } catch (error) {
        dependencies.reportFailure(error);
      }
    },
  });
}
