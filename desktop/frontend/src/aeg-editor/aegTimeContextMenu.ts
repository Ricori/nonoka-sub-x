import type { CtxItem } from "./types.ts";
import { showCtx } from "./store/uiStore.ts";

type TimeContextEvent = {
  preventDefault(): void;
  clientX: number;
  clientY: number;
  button: number;
  detail?: number;
};

/** TimeEdit copy uses the complete displayed value, independent of its text selection. */
export async function copyAegTimeToClipboard(value: string): Promise<void> {
  if (typeof navigator === "undefined") return;
  try { await navigator.clipboard?.writeText(value); } catch { /* clipboard denial leaves the field unchanged */ }
}

/** Read plain time text only when the user activates Paste from the menu. */
export async function pasteAegTimeFromClipboard(onPaste: (value: string) => void): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.readText) return;
  let value: string;
  try { value = await navigator.clipboard.readText(); } catch { return; }
  onPaste(value);
}

export function showAegTimeContextMenu(
  event: TimeContextEvent,
  input: HTMLInputElement,
  value: string,
  onPaste: (value: string) => void,
): void {
  const items: CtxItem[] = [
    {
      label: "复制",
      focusOnOpen: true,
      focusReturnTarget: input,
      onClick: async () => { await copyAegTimeToClipboard(value); },
    },
    {
      label: "粘贴",
      focusReturnTarget: input,
      onClick: async () => { await pasteAegTimeFromClipboard(onPaste); },
    },
  ];
  // Chromium reports detail === 0 for ordinary contextmenu events too. The
  // right button distinguishes the pointer menu from keyboard invocation.
  const keyboardOpen = event.button !== 2 && event.detail === 0;
  showCtx(event, items, keyboardOpen ? input : undefined, keyboardOpen ? "start" : "end");
}
