import type { SharedSubtitleDocument } from "../subtitles/sharedDocument.ts";
import { AEG_STYLE_COMMANDS, registerAegCommandHandler } from "./aegCommands.ts";
import { toggleAegStyleTag, type AegStyleTag, type AegTextSelection } from "./aegStyleToggle.ts";
import { pushHistory } from "./lib/history.ts";
import { syncSubs } from "./lib/subtitles.ts";
import { syncAegDocumentToSharedRows, syncAegBoundSegment } from "./document-adapter.ts";
import { bumpDoc } from "./store/docStore.ts";
import { markDirty } from "./store/saveStore.ts";

export { AEG_STYLE_COMMANDS } from "./aegCommands.ts";

/** 用于按钮、菜单和快捷键的 B/I/U/S 文档事务：先预检，再单次历史提交和投影刷新。 */
export function executeAegStyleToggleCommand(document: SharedSubtitleDocument, eventIDs: readonly string[],
  activeEventID: string, selection: AegTextSelection, tag: AegStyleTag) {
  const probe = structuredClone(document);
  toggleAegStyleTag(probe, eventIDs, activeEventID, selection, tag);

  pushHistory();
  const result = toggleAegStyleTag(document, eventIDs, activeEventID, selection, tag);
  const selectedIDs = new Set(eventIDs);
  for (const event of document.events)
    if (selectedIDs.has(event.id)) syncAegBoundSegment(event, true, false, false);
  syncAegDocumentToSharedRows(document);
  bumpDoc();
  syncSubs();
  markDirty();
  return result;
}

/** AegEditor 与回归测试共用同一组命令 ID 注册。 */
export function registerAegStyleToggleCommands(toggle: (tag: AegStyleTag) => void, enabled: () => boolean) {
  return AEG_STYLE_COMMANDS.map(([tag, id]) => registerAegCommandHandler(id, {
    execute: () => toggle(tag),
    enabled,
  }));
}
