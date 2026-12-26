import type { CtxItem } from "./types.ts";
import {
  resolveAegShortcut, type AegCommandID, type AegShortcutEvent, type AegShortcutKeydownEvent, type AegShortcutProfile,
} from "./aegCommands.ts";

export type AegGridContextMenuKind = "columns" | "grid";

/** The header owns its column chooser; every other grid surface uses grid_context. */
export function aegGridContextMenuKind(target: EventTarget | null): AegGridContextMenuKind {
  const element = target as (EventTarget & { closest?: (selector: string) => Element | null }) | null;
  return element?.closest?.("th[data-column]") ? "columns" : "grid";
}

export function isAegGridContextMenuKey(event: AegShortcutEvent): boolean {
  const noExtraModifiers = !event.ctrlKey && !event.metaKey && !event.altKey;
  if (event.key === "ContextMenu") return noExtraModifiers && !event.shiftKey;
  return event.key === "F10" && noExtraModifiers && event.shiftKey;
}

/** Consume matched bindings before browser context-menu defaults, even when the command is disabled. */
export function handleAegGridContextMenuKey(
  event: AegShortcutKeydownEvent & Pick<KeyboardEvent, "stopPropagation">,
  executeCommand: (command: AegCommandID) => unknown,
  profile?: AegShortcutProfile,
  medusaTimingHotkeys = false,
): "menu" | "shortcut" | null {
  if (!isAegGridContextMenuKey(event)) return null;
  const command = resolveAegShortcut(event, "subtitle-grid", profile, medusaTimingHotkeys);
  if (!command) return "menu";
  event.preventDefault();
  event.stopPropagation();
  executeCommand(command);
  return "shortcut";
}

/** Mark grid context menus for initial focus and reliable focus restoration. */
export function focusAegGridContextMenuItems(items: readonly CtxItem[], returnTarget: HTMLElement): CtxItem[] {
  let focusAssigned = false;
  return items.map(item => {
    if (item === "-") return item;
    const focusOnOpen = !focusAssigned && !item.disabled;
    if (focusOnOpen) focusAssigned = true;
    return { ...item, focusOnOpen, focusReturnTarget: returnTarget };
  });
}
