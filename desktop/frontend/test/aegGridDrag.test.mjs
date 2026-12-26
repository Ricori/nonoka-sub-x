import assert from "node:assert/strict";
import test from "node:test";

import { createAegGridState, visibleAegGridRows } from "../src/aeg-editor/aegGrid.ts";
import {
  AEG_GRID_DRAG_AUTO_SCROLL_INTERVAL_MS, aegGridDragAutoScrollDelta, aegGridDragRowIndex, aegGridPointerHasLeftButton,
  beginAegGridDragSelection, extendAegGridDragSelection,
} from "../src/aeg-editor/aegGridDrag.ts";
import { aegShortcutFocusForElement, resolveAegShortcut } from "../src/aeg-editor/aegCommands.ts";
import { importAssDocument, isGeneratedAssEvent } from "../src/subtitles/sharedDocument.ts";

const source = `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, VendorFlag, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Default,First,0,0,0,,keep-first,第一行
Comment: 0,0:00:02.00,0:00:03.00,Default,Template,0,0,0,template,keep-template,{\\k20}模板
Dialogue: 0,0:00:03.00,0:00:04.00,Default,Middle,0,0,0,,keep-middle,中间行
Dialogue: 0,0:00:04.00,0:00:05.00,Default,Generated,0,0,0,fx,keep-generated,生成行
Dialogue: 0,0:00:05.00,0:00:06.00,Default,Last,0,0,0,,keep-last,末行
`;

function setupGrid() {
  const document = importAssDocument(source);
  const grid = createAegGridState(document);
  const rows = visibleAegGridRows(document, grid);
  const byName = new Map(document.events.map(event => [event.fields.name, event]));
  return { document, grid, rows, byName };
}

test("拖选保持按下行锚点与活动行；反向拖动收缩范围", () => {
  const { document, grid, rows } = setupGrid();
  const first = rows[0];
  const second = rows[1];
  const last = rows.at(-1);

  const drag = beginAegGridDragSelection(document, grid, first.id, 7, {});
  assert.equal(drag.anchorEventID, first.id);
  assert.equal(grid.activeEventID, first.id);
  assert.deepEqual(grid.selectedEventIDs, new Set([first.id]));

  extendAegGridDragSelection(document, grid, drag, last.id, {});
  assert.equal(grid.activeEventID, last.id);
  assert.deepEqual(grid.selectedEventIDs, new Set(rows.map(row => row.id)));
  extendAegGridDragSelection(document, grid, drag, second.id, {});
  assert.equal(grid.activeEventID, second.id);
  assert.equal(grid.selectionAnchorEventID, first.id);
  assert.deepEqual(grid.selectedEventIDs, new Set(rows.slice(0, 2).map(row => row.id)));
});

test("拖选保持三行步幅并以较慢的边缘重复节奏滚动", () => {
  const rowHeight = 28;
  const pixelsPerPulse = aegGridDragAutoScrollDelta(18, 14, 10, 280, rowHeight);
  assert.equal(pixelsPerPulse, 3 * rowHeight, "the fixed-source scroll step remains three rows");
  assert.equal(AEG_GRID_DRAG_AUTO_SCROLL_INTERVAL_MS, 250, "held-edge repeat uses one pulse per quarter second");
  assert.equal((pixelsPerPulse / rowHeight) * 1000 / AEG_GRID_DRAG_AUTO_SCROLL_INTERVAL_MS, 12,
    "the nominal repeated rate is twelve rows per second");
});
