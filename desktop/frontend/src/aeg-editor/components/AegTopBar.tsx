import { useEffect, useRef, useState } from "react";
import { openAegExportMenu } from "../lib/export.ts";
import { useAegTheme } from "../hooks/useAegTheme.ts";
import { shallowEqual } from "../../common/createStore.ts";
import {
  AEG_MAIN_MENUS, aegMenuContextItems, aegCommandState, aegCommandStore, executeAegCommand,
  type AegMenuEntry,
} from "../aegCommands.ts";
import { aegShortcutStore } from "../aegShortcuts.ts";
import { docStore } from "../store/docStore.ts";
import { editorSession } from "../session.ts";
import { subtitleSourceLabel } from "../../documents/versionLabel.ts";
import { aegGridStateFor } from "../aegGrid.ts";
import { automationInput } from "../aegAutomation.ts";
import {
  automationMacroMenuEntries, automationMenuContainsMacro,
  automationMenuQueryIsCurrent, automationMenuSelectionKey,
} from "../aegAutomationMenu.ts";
import { saveStore } from "../store/saveStore.ts";
import { ctxStore, showCtx } from "../store/uiStore.ts";
import {
  automationAPI, automationStore, type AutomationMacroMenuState,
} from "../../bridge/automation.ts";

/**
 * Aeg 模式的窗口壳：保留上游菜单肌肉记忆，并显式显示当前编辑模式。
 * 菜单项只保留命令 ID，显示状态和执行都回到 aegCommands 的同一注册表。
 */
export function AegTopBar() {
  const { theme, toggleTheme } = useAegTheme();
  const title = docStore.use(state => state.title);
  const sourceLabel = editorSession.use(state => subtitleSourceLabel(state.document?.version_source));
  const { stateText, stateCls } = saveStore.use(
    state => ({ stateText: state.stateText, stateCls: state.stateCls }), shallowEqual,
  );
  const [exportBusy, setExportBusy] = useState(false);
  const [includeScreenText, setIncludeScreenText] = useState(false);
  aegCommandStore.use(state => state.revision);
  const shortcuts = aegShortcutStore.use(state => state.shortcuts);
  const automationScripts = automationStore.use(state => state.scripts);
  const automationMenuRequest = useRef(0);
  const cancelPendingAutomationMenu = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    automationMenuRequest.current++;
    cancelPendingAutomationMenu.current?.();
  }, []);

  const openMenu = (event: React.MouseEvent<HTMLButtonElement>, items: readonly AegMenuEntry[]) => {
    event.preventDefault();
    automationMenuRequest.current++;
    cancelPendingAutomationMenu.current?.();
    cancelPendingAutomationMenu.current = null;
    const requestID = automationMenuRequest.current;
    const point = { clientX: event.clientX, clientY: event.clientY, preventDefault() {} };
    const anchor = event.currentTarget;
    const show = () => showCtx(point, aegMenuContextItems(items, shortcuts), anchor, "start");
    const hasMacroEntry = automationMenuContainsMacro(items);
    const document = docStore.get().assDocument;
    if (!hasMacroEntry || !document) {
      show();
      return;
    }

    const sourceVersion = docStore.get().version;
    const grid = aegGridStateFor(document);
    const input = automationInput(document, grid);
    const sourceSelectionKey = automationMenuSelectionKey(input);
    const checks = automationScripts.filter(script => script.loaded).flatMap(script =>
      script.macros.filter(macro => macro.hasActive || macro.hasValidation).map(macro => ({ script, macro })));
    if (!checks.length) {
      show();
      return;
    }
    let cancelled = false;
    const removeCancelListeners = () => {
      window.removeEventListener("pointerdown", cancelRequest, true);
      window.removeEventListener("keydown", cancelRequest, true);
      window.removeEventListener("blur", cancelRequest);
      if (cancelPendingAutomationMenu.current === cancelRequest) cancelPendingAutomationMenu.current = null;
    };
    const cancelRequest = () => {
      cancelled = true;
      if (automationMenuRequest.current === requestID) automationMenuRequest.current++;
      removeCancelListeners();
    };
    const isCurrentRequest = () => {
      const latest = docStore.get();
      const latestSelectionKey = latest.assDocument
        ? automationMenuSelectionKey(automationInput(latest.assDocument, aegGridStateFor(latest.assDocument)))
        : "";
      return automationMenuQueryIsCurrent({
        requestID,
        currentRequestID: automationMenuRequest.current,
        cancelled,
        anchorConnected: anchor.isConnected,
        sourceDocument: document,
        currentDocument: latest.assDocument,
        sourceVersion,
        currentVersion: latest.version,
        sourceSelectionKey,
        currentSelectionKey: latestSelectionKey,
        menuOpen: !!ctxStore.get().menu,
      });
    };
    window.addEventListener("pointerdown", cancelRequest, true);
    window.addEventListener("keydown", cancelRequest, true);
    window.addEventListener("blur", cancelRequest);
    cancelPendingAutomationMenu.current = cancelRequest;
    void Promise.all(checks.map(async ({ script, macro }) => {
      try {
        return { scriptID: script.id, macroName: macro.name,
          state: await automationAPI.macroMenuState(script.path, macro.name, input,
            macro.hasActive, macro.hasValidation) };
      } catch {
        return { scriptID: script.id, macroName: macro.name,
          state: {
            ...(macro.hasActive ? { active: false } : {}),
            ...(macro.hasValidation ? { enabled: false, help: "验证查询失败" } : {}),
          } };
      }
    })).then(results => {
      if (isCurrentRequest()) {
        const macroStates = new Map<string, AutomationMacroMenuState>(results.map(result =>
          [`${result.scriptID}\u0000${result.macroName}`, result.state] as const));
        if (macroStates.size) automationStore.set(state => ({
          scripts: state.scripts.map(script => ({
            ...script,
            macros: script.macros.map(macro => {
              const key = `${script.id}\u0000${macro.name}`;
              const queried = macroStates.get(key);
              return queried ? { ...macro, ...queried } : macro;
            }),
          })),
        }));
      }
    }).finally(() => {
      const shouldShow = isCurrentRequest();
      removeCancelListeners();
      if (shouldShow) show();
    });
  };
  const macroEntries = automationMacroMenuEntries(automationScripts);
  const runExport = async (action: () => Promise<void>) => {
    setExportBusy(true);
    try { await action(); } finally { setExportBusy(false); }
  };
  const menus = AEG_MAIN_MENUS.map(menu => menu.label !== "自动化" ? menu : ({
    ...menu,
    items: [
      ...menu.items,
      ...(macroEntries.length ? ["-" as const] : []),
      ...macroEntries,
    ],
  }));

  return <>
    <header className="topbar aeg-topbar" aria-label="Aeg 编辑器标题栏">
      <div className="topbar-side l">
        <div className="brand"><b>Aeg 编辑模式</b><span>ASS 工作区</span></div>
      </div>
      <div className="filechip"><span className="dot" />
        {sourceLabel && <span className="filechip-source" title={sourceLabel}>{sourceLabel}</span>}
        <span id="filetitle" title={title}>{title}</span>
      </div>
      <div className="topbar-side r">
        <span className={"savestate" + (stateCls ? " " + stateCls : "")}>{stateText}</span>
        <div className="btn-group">
          <button type="button" className="btn" title="切换亮/暗主题" onClick={toggleTheme}>{theme === "light" ? "☀" : "☾"}</button>
          <button type="button" className="btn" title="导出字幕或内嵌字幕的视频" disabled={exportBusy}
            onClick={event => openAegExportMenu(event, action => { void runExport(action); },
              includeScreenText, () => setIncludeScreenText(value => !value))}>导出 ▾</button>
          <button type="button" className="btn primary" title="保存字幕 (Ctrl+S)"
            disabled={!aegCommandState("subtitle/save").enabled} onClick={() => executeAegCommand("subtitle/save")}>保存</button>
        </div>
      </div>
    </header>
    <nav className="aeg-menu-row" aria-label="Aeg 主菜单">
      <div className="aeg-main-menus">
        {menus.map(menu => <button type="button" key={menu.label} className="aeg-menu-trigger"
          onClick={event => openMenu(event, menu.items)}>{menu.label}</button>)}
      </div>
    </nav>
  </>;
}
