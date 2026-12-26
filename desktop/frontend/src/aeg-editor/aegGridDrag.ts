import type { SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import {
  selectAegGridRow, selectAegGridRowFromPointer, visibleAegGridRows,
  type AegGridPointerModifiers, type AegGridState,
} from "./aegGrid.ts";

export interface AegGridDragSelection {
  pointerID: number;
  anchorEventID: string;
  lastEventID: string;
  activeLineFollowed: boolean;
}

/** Repeat three-row edge-scroll pulses at a slower four-per-second browser cadence. */
export const AEG_GRID_DRAG_AUTO_SCROLL_INTERVAL_MS = 250;

/** PointerEvent.buttons uses bit 0 for the left mouse button. */
export function aegGridPointerHasLeftButton(buttons: number): boolean {
  return (buttons & 1) !== 0;
}

/** Map captured pointer Y to the document row using BaseGrid's `y / lineHeight + yPos - 1` rule. */
export function aegGridDragRowIndex(
  clientY: number,
  viewportTop: number,
  scrollTopRow: number,
  rowCount: number,
  rowHeight: number,
): number {
  if (rowCount <= 0) return -1;
  const height = Math.max(1, rowHeight);
  // C++ integer division truncates toward zero for negative pointer Y values.
  const pointerRow = Math.trunc((clientY - viewportTop) / height) + Math.max(0, scrollTopRow) - 1;
  return Math.min(rowCount - 1, Math.max(0, pointerRow));
}

/** Start the same click selection Aeg makes on mouse-down, then freeze its range anchor for the drag. */
export function beginAegGridDragSelection(
  document: SharedSubtitleDocument,
  grid: AegGridState,
  eventID: string,
  pointerID: number,
  modifiers: AegGridPointerModifiers,
  afterActiveLineChanged?: (previousID: string | null, currentID: string | null) => boolean | void,
): AegGridDragSelection | null {
  const rows = visibleAegGridRows(document, grid);
  if (!rows.some(row => row.id === eventID)) return null;

  const previousActiveID = grid.activeEventID;
  selectAegGridRowFromPointer(document, grid, eventID, modifiers);
  const activeLineFollowed = previousActiveID !== grid.activeEventID
    && afterActiveLineChanged?.(previousActiveID, grid.activeEventID) === true;
  const anchorEventID = rows.some(row => row.id === grid.selectionAnchorEventID)
    ? grid.selectionAnchorEventID!
    : eventID;
  grid.selectionAnchorEventID = anchorEventID;
  return { pointerID, anchorEventID, lastEventID: eventID, activeLineFollowed };
}

/** Extend the held-button selection over currently visible rows while preserving hidden prior selections on Ctrl. */
export function extendAegGridDragSelection(
  document: SharedSubtitleDocument,
  grid: AegGridState,
  drag: AegGridDragSelection,
  eventID: string,
  modifiers: AegGridPointerModifiers,
  afterActiveLineChanged?: (previousID: string | null, currentID: string | null) => boolean | void,
): boolean {
  const rows = visibleAegGridRows(document, grid);
  if (!rows.some(row => row.id === eventID)) return false;
  if (!rows.some(row => row.id === drag.anchorEventID)) drag.anchorEventID = eventID;

  grid.selectionAnchorEventID = drag.anchorEventID;
  const previousActiveID = grid.activeEventID;
  selectAegGridRow(document, grid, eventID, {
    range: true,
    toggle: !!(modifiers.ctrlKey || modifiers.metaKey),
  });
  if (previousActiveID !== grid.activeEventID)
    afterActiveLineChanged?.(previousActiveID, grid.activeEventID);
  drag.lastEventID = eventID;
  return true;
}

/** Match BaseGrid's row-based edge zones and three-row auto-scroll step. */
export function aegGridDragAutoScrollDelta(
  rowIndex: number,
  anchorIndex: number,
  scrollTopRow: number,
  viewportHeight: number,
  rowHeight: number,
): number {
  const height = Math.max(1, rowHeight);
  const step = height * 3;
  if (rowIndex === anchorIndex) return 0;
  if (rowIndex <= scrollTopRow) return -step;
  const bottomMargin = rowIndex > anchorIndex ? 3 : 1;
  const bottomThreshold = scrollTopRow + Math.floor(Math.max(0, viewportHeight) / height) - bottomMargin;
  if (rowIndex > bottomThreshold) return step;
  return 0;
}
