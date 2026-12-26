import { Service as AegSubtitleService } from "../../../bindings/github.com/Ricori/nonoka-x/desktop/internal/aegsubtitles/index.js";

export function encodeRendererFrameBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function decodeRendererFrameBytes(encoded: string | null): Uint8Array {
  if (!encoded) return new Uint8Array();
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let offset = 0; offset < binary.length; offset++) bytes[offset] = binary.charCodeAt(offset);
  return bytes;
}

export const aegSubtitles = {
  openRenderer: AegSubtitleService.OpenRenderer,
  setTrack: AegSubtitleService.SetTrack,
  renderOverlay: AegSubtitleService.RenderOverlay,
  closeRenderer: AegSubtitleService.CloseRenderer,
  async compositeBGRX(
    sessionID: string,
    width: number,
    height: number,
    seconds: number,
    frame: Uint8Array,
  ): Promise<Uint8Array> {
    return decodeRendererFrameBytes(await AegSubtitleService.CompositeBGRX(sessionID, width, height, seconds, encodeRendererFrameBytes(frame)));
  },
};
