export type TextSelectionDirection = "forward" | "backward" | "none";

/** Return the active caret endpoint of a textarea selection. */
export function getTextareaCaretPosition(
  selectionStart: number,
  selectionEnd: number,
  selectionDirection: TextSelectionDirection,
): number {
  return selectionDirection === "backward" ? selectionStart : selectionEnd;
}
