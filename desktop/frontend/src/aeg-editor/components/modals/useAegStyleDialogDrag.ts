import { useCallback, useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent, PointerEventHandler } from "react";

type DialogRef = { current: HTMLDialogElement | null };
type DialogPosition = { x: number; y: number };
type DragSession = {
  pointerId: number;
  startX: number;
  startY: number;
  left: number;
  top: number;
};

const NON_DRAG_TARGET = "button, a, input, select, textarea, [contenteditable='true'], [role='button'], [role='combobox'], [role='option']";
const MIN_VISIBLE_DRAG_WIDTH = 48;
const MIN_VISIBLE_DRAG_HEIGHT = 18;

function clampPosition(value: number, minimum: number, maximum: number): number {
  if (minimum <= maximum) return Math.max(minimum, Math.min(maximum, value));
  return (minimum + maximum) / 2;
}

function positionDialog(dialog: HTMLDialogElement, left: number, top: number): DialogPosition {
  let rect = dialog.getBoundingClientRect();
  if (!dialog.style.width) dialog.style.width = `${rect.width}px`;
  if (!dialog.style.height) dialog.style.height = `${rect.height}px`;
  rect = dialog.getBoundingClientRect();
  const header = dialog.querySelector<HTMLElement>("[data-aeg-style-dialog-drag-handle]");
  const headerRect = header?.getBoundingClientRect() ?? rect;
  const leftGrip = dialog.querySelector<HTMLElement>('[data-aeg-style-dialog-drag-grip="left"]');
  const rightGrip = dialog.querySelector<HTMLElement>('[data-aeg-style-dialog-drag-grip="right"]');
  const leftGripRect = leftGrip?.getBoundingClientRect() ?? headerRect;
  const rightGripRect = rightGrip?.getBoundingClientRect() ?? headerRect;
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
  const reachableWidth = Math.min(MIN_VISIBLE_DRAG_WIDTH, leftGripRect.width, rightGripRect.width, viewportWidth);
  const reachableHeight = Math.min(MIN_VISIBLE_DRAG_HEIGHT, headerRect.height, viewportHeight);
  const minLeft = reachableWidth - (rightGripRect.right - rect.left);
  const maxLeft = viewportWidth - reachableWidth - (leftGripRect.left - rect.left);
  const minTop = reachableHeight - (headerRect.bottom - rect.top);
  const maxTop = viewportHeight - reachableHeight - (headerRect.top - rect.top);
  const x = clampPosition(left, minLeft, maxLeft);
  const y = clampPosition(top, minTop, maxTop);

  dialog.style.position = "fixed";
  dialog.style.inset = "auto";
  dialog.style.left = `${x}px`;
  dialog.style.top = `${y}px`;
  dialog.style.right = "auto";
  dialog.style.bottom = "auto";
  dialog.style.margin = "0";
  return { x, y };
}

export function useAegStyleDialogDrag(dialogRef: DialogRef): {
  onPointerDown: PointerEventHandler<HTMLElement>;
  onPointerMove: PointerEventHandler<HTMLElement>;
  onPointerUp: PointerEventHandler<HTMLElement>;
  onPointerCancel: PointerEventHandler<HTMLElement>;
  onLostPointerCapture: PointerEventHandler<HTMLElement>;
} {
  const dragSession = useRef<DragSession | null>(null);
  const position = useRef<DialogPosition | null>(null);
  const activeDialog = useRef<HTMLDialogElement | null>(null);

  const finishDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (dragSession.current?.pointerId === event.pointerId) dragSession.current = null;
  }, []);

  const onPointerDown = useCallback<PointerEventHandler<HTMLElement>>(event => {
    if (event.button !== 0 || event.isPrimary === false) return;
    if (event.target instanceof Element && event.target.closest(NON_DRAG_TARGET)) return;
    const dialog = dialogRef.current;
    if (!dialog?.open) return;
    if (activeDialog.current !== dialog) {
      activeDialog.current = dialog;
      position.current = null;
    }
    const rect = dialog.getBoundingClientRect();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      return;
    }
    dragSession.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
    };
    event.preventDefault();
  }, [dialogRef]);

  const onPointerMove = useCallback<PointerEventHandler<HTMLElement>>(event => {
    const active = dragSession.current;
    const dialog = dialogRef.current;
    if (!active || active.pointerId !== event.pointerId || !dialog?.open) return;
    event.preventDefault();
    position.current = positionDialog(
      dialog,
      active.left + event.clientX - active.startX,
      active.top + event.clientY - active.startY,
    );
  }, [dialogRef]);

  useEffect(() => {
    const clampPosition = () => {
      const dialog = dialogRef.current;
      if (!dialog?.open) return;
      if (activeDialog.current !== dialog) {
        activeDialog.current = dialog;
        position.current = null;
        dragSession.current = null;
        return;
      }
      if (!position.current) return;
      position.current = positionDialog(dialog, position.current.x, position.current.y);
    };
    window.addEventListener("resize", clampPosition);
    window.visualViewport?.addEventListener("resize", clampPosition);
    return () => {
      window.removeEventListener("resize", clampPosition);
      window.visualViewport?.removeEventListener("resize", clampPosition);
    };
  }, [dialogRef]);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: finishDrag,
    onPointerCancel: finishDrag,
    onLostPointerCapture: finishDrag,
  };
}
