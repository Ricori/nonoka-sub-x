import {
  automationMacroCommandID, automationStore,
  type AutomationMacro, type AutomationScript,
} from "../bridge/automation.ts";
import { registerAegCommandHandler, type AegMenuEntry } from "./aegCommands.ts";

interface AutomationMenuNode {
  label: string;
  commandID?: string;
  children?: AutomationMenuNode[];
}

/** Build the slash-delimited macro paths used by Aegisub's AutomationMenu. */
export function automationMacroMenuEntries(scripts: readonly AutomationScript[]): AegMenuEntry[] {
  const root: AutomationMenuNode[] = [];
  for (const script of scripts) {
    if (!script.loaded) continue;
    for (const macro of script.macros) {
      const sections = macro.name.split("/");
      let siblings = root;
      for (let index = 0; index < sections.length; index += 1) {
        const label = sections[index];
        if (index === sections.length - 1) {
          siblings.push({ label, commandID: automationMacroCommandID(script.id, macro.name) });
          continue;
        }
        let parent = siblings.find(entry => entry.commandID === undefined && entry.label === label);
        if (!parent) {
          parent = { label, children: [] };
          siblings.push(parent);
        }
        siblings = parent.children!;
      }
    }
  }

  const collator = new Intl.Collator(undefined, { usage: "sort" });
  const sortAndConvert = (entries: AutomationMenuNode[]): AegMenuEntry[] => entries
    .sort((left, right) => collator.compare(left.label, right.label))
    .map(entry => entry.commandID
      ? { id: entry.commandID, label: entry.label }
      : { label: entry.label, items: sortAndConvert(entry.children ?? []) });
  return sortAndConvert(root);
}

/** The menu-open state query must see macro commands under any submenu depth. */
export function automationMenuContainsMacro(entries: readonly AegMenuEntry[]): boolean {
  return entries.some(entry => entry !== "-" && ("items" in entry
    ? automationMenuContainsMacro(entry.items)
    : entry.id.startsWith("am/macro/")));
}

export function registerAutomationMacroCommands(
  scripts: readonly AutomationScript[],
  hasDocument: () => boolean,
  runMacro: (script: AutomationScript, macro: AutomationMacro) => void,
) {
  return scripts.filter(script => script.loaded).flatMap(script => script.macros.map(macro => {
    const commandID = automationMacroCommandID(script.id, macro.name);
    const currentMacro = () => automationStore.get().scripts
      .find(candidate => candidate.id === script.id)?.macros
      .find(candidate => candidate.name === macro.name);
    return registerAegCommandHandler(commandID, {
      execute: () => runMacro(script, macro),
      enabled: () => !!hasDocument() && currentMacro()?.enabled === true,
      checked: () => currentMacro()?.active ?? false,
    });
  }));
}

export function automationMenuSelectionKey(input: { selection: readonly number[]; active: number }) {
  return JSON.stringify([input.selection, input.active]);
}

export interface AutomationMenuQuerySnapshot {
  requestID: number;
  currentRequestID: number;
  cancelled: boolean;
  anchorConnected: boolean;
  sourceDocument: unknown;
  currentDocument: unknown;
  sourceVersion: number;
  currentVersion: number;
  sourceSelectionKey: string;
  currentSelectionKey: string;
  menuOpen: boolean;
}

export function automationMenuQueryIsCurrent(snapshot: AutomationMenuQuerySnapshot): boolean {
  return !snapshot.cancelled
    && snapshot.requestID === snapshot.currentRequestID
    && snapshot.anchorConnected
    && snapshot.sourceDocument === snapshot.currentDocument
    && snapshot.sourceVersion === snapshot.currentVersion
    && snapshot.sourceSelectionKey === snapshot.currentSelectionKey
    && !snapshot.menuOpen;
}
