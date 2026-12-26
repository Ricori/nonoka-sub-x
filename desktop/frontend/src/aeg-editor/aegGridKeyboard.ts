import type { SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import { isAegGridNavigationKey, resolveAegShortcut, type AegShortcutEvent, type AegShortcutProfile } from "./aegCommands.ts";
import { AEG_GRID_ROW_HEIGHT, selectAegGridRow, visibleAegGridRows, type AegGridState } from "./aegGrid.ts";

export type AegGridNavigationKeyEvent = AegShortcutEvent & Pick<KeyboardEvent, "preventDefault">
  & { currentTarget?: Pick<HTMLElement, "clientHeight"> };

/** Route unbound Aeg grid navigation while letting configured shortcuts keep priority. */
export function handleAegGridNavigationKeydown(
  event: AegGridNavigationKeyEvent,
  document: SharedSubtitleDocument,
  grid: AegGridState,
  profile: AegShortcutProfile | undefined,
  medusaTimingHotkeys: boolean,
  syncSelection: (grid: AegGridState) => void,
  repaint: () => void,
  beforeNavigate: () => void = () => {},
  afterActiveLineChanged?: (previousID: string | null, currentID: string | null) => void,
): boolean {
  if (!isAegGridNavigationKey(event)) return false;
  const shortcut = resolveAegShortcut(event, "subtitle-grid", profile, medusaTimingHotkeys);
  if (shortcut) {
    const gridMove = shortcut === "grid/move/up" || shortcut === "grid/move/down";
    if (gridMove && !grid.selectedEventIDs.size) {
      event.preventDefault();
      return true;
    }
    return false;
  }
  event.preventDefault();
  const rows = visibleAegGridRows(document, grid);
  if (!rows.length) return true;

  const activeIndex = rows.findIndex(row => row.id === grid.activeEventID);
  const currentIndex = activeIndex < 0 ? 0 : activeIndex;
  let nextIndex = currentIndex;
  if (event.key === "ArrowUp") nextIndex--;
  else if (event.key === "ArrowDown") nextIndex++;
  else if (event.key === "PageUp" || event.key === "PageDown") {
    const viewportRows = Math.floor(Math.max(0, event.currentTarget?.clientHeight ?? 0) / AEG_GRID_ROW_HEIGHT);
    const pageStep = Math.max(1, viewportRows - 2);
    nextIndex += (event.key === "PageUp" ? -1 : 1) * pageStep;
  } else if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = rows.length - 1;
  nextIndex = Math.min(rows.length - 1, Math.max(0, nextIndex));

  const previousActiveID = grid.activeEventID;
  beforeNavigate();
  const next = rows[nextIndex];
  const command = event.ctrlKey || event.metaKey;
  if (!command && !event.shiftKey && !event.altKey) {
    selectAegGridRow(document, grid, next.id);
  } else if (event.shiftKey && !command && !event.altKey) {
    selectAegGridRow(document, grid, next.id, { range: true });
  } else {
    // OnKeyDown changes the active Event first; modifiers other than Shift alone leave selection intact.
    selectAegGridRow(document, grid, next.id, { activeOnly: true });
  }
  if (previousActiveID !== grid.activeEventID)
    afterActiveLineChanged?.(previousActiveID, grid.activeEventID);
  syncSelection(grid);
  repaint();
  return true;
}
