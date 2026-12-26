import type { EditorMode } from "../editor/mode.ts";

export type LibraryEditorWindowPreparation =
  | { kind: "ready" }
  | { kind: "flush-blocked" }
  | { kind: "failed"; detail: string };

/** Close the active editor only when the library request changes its media or mode. */
export async function prepareLibraryEditorWindow(input: {
  mediaID: string;
  mode: EditorMode;
  activeMediaID: string;
  activeMode: EditorMode | null;
  flush(mediaID: string): Promise<boolean>;
  close(): Promise<void>;
  notifyClosed(mediaID: string): Promise<void>;
}): Promise<LibraryEditorWindowPreparation> {
  if (!input.activeMediaID
    || (input.activeMediaID === input.mediaID && input.activeMode === input.mode)) {
    return { kind: "ready" };
  }

  try {
    if (!await input.flush(input.activeMediaID)) return { kind: "flush-blocked" };
    await input.close();
    await input.notifyClosed(input.activeMediaID);
    return { kind: "ready" };
  } catch (value) {
    return { kind: "failed", detail: value instanceof Error ? value.message : String(value) };
  }
}
