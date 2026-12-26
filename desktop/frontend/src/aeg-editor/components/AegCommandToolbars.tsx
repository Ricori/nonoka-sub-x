import {
  AEG_COMMANDS, AEG_VISIBLE_TOOLBARS, aegCommandContextItems, aegCommandShortcutHint, aegCommandState, aegCommandStore, aegToolbarLayout, executeAegCommand,
  type AegCommandID,
} from "../aegCommands.ts";
import { aegShortcutStore } from "../aegShortcuts.ts";
import { showCtx } from "../store/uiStore.ts";

const commandsByID = new Map(AEG_COMMANDS.map(command => [command.id, command]));

/** Aeg 工具栏只消费命令注册表，避免按钮另建一套 onClick 行为。 */
export function AegCommandToolbars() {
  aegCommandStore.use(state => state.revision);
  const shortcuts = aegShortcutStore.use(state => state.shortcuts);
  if (AEG_VISIBLE_TOOLBARS.length === 0) return null;

  const renderButton = (id: AegCommandID) => {
    const command = commandsByID.get(id);
    if (!command) return null;
    const state = aegCommandState(id);
    const shortcut = aegCommandShortcutHint(command, shortcuts);
    return <button type="button" key={id} disabled={!state.enabled} aria-label={command.label}
      aria-pressed={state.checked} title={shortcut ? `${command.label} (${shortcut})` : command.label}
      onClick={() => { executeAegCommand(id); }}>{command.toolbarLabel ?? command.label}</button>;
  };

  return <section className="aeg-command-toolbars" aria-label="Aeg 工具栏">
    {AEG_VISIBLE_TOOLBARS.map(toolbar => {
      const layout = aegToolbarLayout(toolbar);
      return <div className="aeg-command-toolbar" key={toolbar.label} aria-label={`${toolbar.label}工具栏`}>
        <strong>{toolbar.label}</strong>
        {layout.visible.map(renderButton)}
        {layout.overflow.length > 0 && <button type="button" className="aeg-toolbar-more"
          aria-label={`${toolbar.label}工具栏更多命令`} title={`${toolbar.label}工具栏更多命令`}
          onClick={event => showCtx(event, aegCommandContextItems(layout.overflow), event.currentTarget, "start")}>更多 ▾</button>}
      </div>;
    })}
  </section>;
}
