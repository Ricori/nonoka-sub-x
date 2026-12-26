import { Dialogs } from "@wailsio/runtime";
import { Service as AegAudioService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/aegaudio/index.js";

export async function chooseAegAudioClipDestination(): Promise<string> {
  try {
    return await Dialogs.SaveFile({
      Title: "保存音频剪辑",
      Filters: [{ DisplayName: "WAV 音频", Pattern: "*.wav" }],
    });
  } catch (error) {
    // Wails rejects SaveFile when a Windows dialog is dismissed; normalize that to no selection.
    const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
    if (message.includes("cancelled by user") || message.includes("canceled by user")) return "";
    throw error;
  }
}

export const saveAegAudioClip = AegAudioService.SaveAudioClip;
