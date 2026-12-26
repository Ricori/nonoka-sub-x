import { useEffect } from "react";
import { handleAegShortcutKeydown, registerAegCommandHandler } from "../aegCommands.ts";
import { aegHotkeyOptionsStore, aegShortcutStore, setAegMedusaTimingHotkeys } from "../aegShortcuts.ts";
import { undo, redo } from "../lib/history.ts";
import { requestAegClose } from "../lib/closeFlow.ts";
import { manualSave } from "../store/saveStore.ts";
import { modalStore } from "../store/uiStore.ts";

export function useAegShortcuts() {
  useEffect(() => {
    const dispose = [
      registerAegCommandHandler("subtitle/save", () => void manualSave()),
      registerAegCommandHandler("subtitle/open", requestAegClose),
      registerAegCommandHandler("video/open", requestAegClose),
      registerAegCommandHandler("edit/undo", undo),
      registerAegCommandHandler("edit/redo", redo),
      registerAegCommandHandler("app/options", () => modalStore.set({ aegShortcutOpen: true })),
      registerAegCommandHandler("app/toggle/global_hotkeys", {
        execute: () => setAegMedusaTimingHotkeys(!aegHotkeyOptionsStore.get().medusaTimingHotkeys),
        checked: () => aegHotkeyOptionsStore.get().medusaTimingHotkeys,
      }),
    ];
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector("dialog.aeg-backup[open]")) return;
      const target = event.target && typeof event.target === "object" && "closest" in event.target
        ? event.target as HTMLElement : document.activeElement as HTMLElement | null;
      handleAegShortcutKeydown(event, target, aegShortcutStore.get().shortcuts,
        aegHotkeyOptionsStore.get().medusaTimingHotkeys);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      dispose.forEach(remove => remove());
    };
  }, []);
}
