export type FloatingMenuPosition = {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
  side: "top" | "bottom";
};

type AnchorRect = Pick<DOMRect, "left" | "top" | "bottom" | "width">;
type ViewportSize = { width: number; height: number };
type FloatingMenuOptions = { itemCount: number; maxHeight: number; searchable?: boolean };

export function floatingMenuPosition(
  anchor: AnchorRect,
  viewport: ViewportSize,
  { itemCount, maxHeight: menuMaxHeight, searchable = false }: FloatingMenuOptions,
): FloatingMenuPosition {
  const gutter = 8;
  const gap = 6;
  const width = Math.min(Math.max(anchor.width, 168), viewport.width - gutter * 2);
  const estimatedHeight = Math.min(itemCount * 36 + 10 + (searchable ? 44 : 0), menuMaxHeight);
  const roomBelow = viewport.height - anchor.bottom - gutter;
  const roomAbove = anchor.top - gutter;
  const side = roomBelow < estimatedHeight && roomAbove > roomBelow ? "top" : "bottom";
  const maxHeight = Math.max(92, Math.min(menuMaxHeight, (side === "bottom" ? roomBelow : roomAbove) - gap));
  const left = Math.min(Math.max(gutter, anchor.left), viewport.width - width - gutter);

  return side === "bottom"
    ? { top: anchor.bottom + gap, left, width, maxHeight, side }
    : { bottom: viewport.height - anchor.top + gap, left, width, maxHeight, side };
}
