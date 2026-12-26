import { Call, Dialogs, Events } from "@wailsio/runtime";
import { createStore } from "../home/lib/createStore.ts";
import {
  canRespondToAutomationDialog, canRespondToAutomationTextExtents,
  respondToAutomationDialogIfActive, respondToAutomationTextExtentsIfActive,
} from "./automationDialogLifecycle.ts";

export interface AutomationMacro {
  name: string;
  description: string;
  hasValidation: boolean;
  hasActive: boolean;
  enabled: boolean;
  active: boolean;
  help: string;
}

export interface AutomationScript {
  id: string;
  name: string;
  path: string;
  trusted: boolean;
  description: string;
  author: string;
  version: string;
  loaded: boolean;
  autoload: boolean;
  reason: string;
  macros: AutomationMacro[];
}

export interface AutomationDialogEvent {
  runId: string;
  requestId: string;
  kind: "display" | "file-open" | "file-save";
  title: string;
  controls: Record<string, unknown>[];
  buttons: string[];
  defaultButtons: boolean;
  options: Record<string, unknown>;
}

export interface AutomationProgressEvent {
  runId: string;
  kind: string;
  value: number;
  message: string;
}

export interface AutomationLogEvent { runId: string; message: string; }

export interface AutomationTextExtentsEvent {
  runId: string;
  requestId: string;
  style: Record<string, unknown>;
  text: string;
}

export interface AutomationDialogResponse {
  button: string;
  values: Record<string, unknown>;
}

export interface AutomationMacroResult {
  runId: string;
  scriptId: string;
  trusted: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  outputJson: string;
}

export interface AutomationMacroMenuState {
  enabled?: boolean;
  active?: boolean;
  help?: string;
}

interface AutomationState {
  scripts: AutomationScript[];
  directories: { autoload: string; include: string };
  pendingRuns: Set<string>;
  pendingMenuQueries: Set<string>;
  cancelRequestedRuns: Set<string>;
  dialogRequests: Record<string, string>;
  progress: Record<string, AutomationProgressEvent>;
  logs: Record<string, string[]>;
  displayRunId: string | null;
  retainedRunId: string | null;
}

export const automationStore = createStore<AutomationState>({
  scripts: [], directories: { autoload: "", include: "" }, pendingRuns: new Set(), pendingMenuQueries: new Set(),
  cancelRequestedRuns: new Set(),
  dialogRequests: {}, progress: {}, logs: {}, displayRunId: null, retainedRunId: null,
});

export const AUTOMATION_RUN_LOG_RETENTION_MS = 5_500;

let automationRunStatusSurfaceCount = 0;
let automationRunLogRetentionTimer: ReturnType<typeof setTimeout> | null = null;
let automationRunLogRetentionRunId: string | null = null;

function cancelAutomationRunLogRetention(runId?: string) {
  if (automationRunLogRetentionTimer === null || (runId && automationRunLogRetentionRunId !== runId)) return;
  clearTimeout(automationRunLogRetentionTimer);
  automationRunLogRetentionTimer = null;
  automationRunLogRetentionRunId = null;
}

function latestPendingAutomationRun(pendingRuns: ReadonlySet<string>) {
  return [...pendingRuns].at(-1) ?? null;
}

function clearRetainedAutomationRun(runId: string) {
  cancelAutomationRunLogRetention(runId);
  const state = automationStore.get();
  if (state.retainedRunId !== runId || state.displayRunId !== runId || state.pendingRuns.has(runId)) return;
  const logs = { ...state.logs };
  const progress = { ...state.progress };
  delete logs[runId];
  delete progress[runId];
  automationStore.set({
    logs, progress, retainedRunId: null,
    displayRunId: latestPendingAutomationRun(state.pendingRuns),
  });
}

function scheduleRetainedAutomationRunCleanup(runId: string) {
  cancelAutomationRunLogRetention();
  let timer: ReturnType<typeof setTimeout>;
  timer = setTimeout(() => {
    if (automationRunLogRetentionTimer !== timer || automationRunLogRetentionRunId !== runId) return;
    automationRunLogRetentionTimer = null;
    automationRunLogRetentionRunId = null;
    clearRetainedAutomationRun(runId);
  }, AUTOMATION_RUN_LOG_RETENTION_MS);
  automationRunLogRetentionTimer = timer;
  automationRunLogRetentionRunId = runId;
}

export const automationRunStatus = {
  begin(runId: string) {
    const state = automationStore.get();
    if (state.retainedRunId) clearRetainedAutomationRun(state.retainedRunId);
    const current = automationStore.get();
    const pendingRuns = new Set(current.pendingRuns);
    pendingRuns.add(runId);
    const cancelRequestedRuns = new Set(current.cancelRequestedRuns);
    cancelRequestedRuns.delete(runId);
    const dialogRequests = { ...current.dialogRequests };
    const logs = { ...current.logs };
    const progress = { ...current.progress };
    delete dialogRequests[runId];
    delete logs[runId];
    delete progress[runId];
    automationStore.set({
      pendingRuns, cancelRequestedRuns, dialogRequests, logs, progress,
      displayRunId: runId, retainedRunId: null,
    });
  },
  receiveLog(event: AutomationLogEvent) {
    if (!automationStore.get().pendingRuns.has(event.runId)) return false;
    automationStore.set(state => ({
      logs: { ...state.logs, [event.runId]: [...(state.logs[event.runId] ?? []), event.message].slice(-300) },
    }));
    return true;
  },
  finish(runId: string, succeeded: boolean) {
    const state = automationStore.get();
    const pendingRuns = new Set(state.pendingRuns);
    pendingRuns.delete(runId);
    const cancelRequestedRuns = new Set(state.cancelRequestedRuns);
    cancelRequestedRuns.delete(runId);
    const dialogRequests = { ...state.dialogRequests };
    delete dialogRequests[runId];
    const logs = { ...state.logs };
    const progress = { ...state.progress };
    delete progress[runId];

    const keepVisible = state.displayRunId === runId && succeeded && pendingRuns.size === 0
      && automationRunStatusSurfaceCount > 0 && (logs[runId]?.length ?? 0) > 0;
    if (!keepVisible) delete logs[runId];
    const retainedRunId = keepVisible ? runId : state.retainedRunId === runId ? null : state.retainedRunId;
    const displayRunId = state.displayRunId === runId
      ? keepVisible ? runId : latestPendingAutomationRun(pendingRuns) ?? retainedRunId
      : state.displayRunId;

    if (state.retainedRunId === runId && !keepVisible) cancelAutomationRunLogRetention(runId);
    automationStore.set({
      pendingRuns, cancelRequestedRuns, dialogRequests, logs, progress, displayRunId, retainedRunId,
    });
    if (keepVisible) scheduleRetainedAutomationRunCleanup(runId);
  },
  attachSurface() {
    automationRunStatusSurfaceCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      automationRunStatusSurfaceCount = Math.max(0, automationRunStatusSurfaceCount - 1);
      if (automationRunStatusSurfaceCount === 0) {
        const retainedRunId = automationStore.get().retainedRunId;
        if (retainedRunId) clearRetainedAutomationRun(retainedRunId);
      }
    };
  },
};

export const automationMacroCommandID = (scriptID: string, macroName: string) =>
  `am/macro/${scriptID}/${encodeURIComponent(macroName)}` as const;

const method = (name: string, ...args: unknown[]) =>
  Call.ByName(`github.com/Ricori/nonoka-x/desktop/internal/automation.Service.${name}`, ...args);
const cancelRequests = new Map<string, Promise<void>>();

export const automationAPI = {
  async refresh(): Promise<AutomationScript[]> {
    const [scripts, directories] = await Promise.all([
      method("ScriptSnapshot") as Promise<AutomationScript[]>,
      method("AutomationDirectories") as Promise<{ autoload: string; include: string }>,
    ]);
    automationStore.set({ scripts: scripts ?? [], directories: directories ?? { autoload: "", include: "" } });
    return scripts ?? [];
  },
  async rescanAutoload(reloadAll = false): Promise<AutomationScript[]> {
    const scripts = await method("RescanAutoload", reloadAll) as AutomationScript[];
    automationStore.set({ scripts: scripts ?? [] });
    return scripts ?? [];
  },
  async reloadAll(): Promise<AutomationScript[]> {
    const scripts = await method("ReloadAll") as AutomationScript[];
    automationStore.set({ scripts: scripts ?? [] });
    return scripts ?? [];
  },
  async loadScript(path: string, autoload = false): Promise<AutomationScript> {
    const script = await method("LoadScript", path, autoload) as AutomationScript;
    await automationAPI.refresh();
    return script;
  },
  async reloadScript(path: string): Promise<AutomationScript> {
    const script = await method("ReloadScript", path) as AutomationScript;
    await automationAPI.refresh();
    return script;
  },
  async unloadScript(path: string): Promise<boolean> {
    const result = await method("UnloadScript", path) as boolean;
    await automationAPI.refresh();
    return result;
  },
  async grantTrust(path: string): Promise<AutomationScript> {
    const script = await method("GrantTrust", path) as AutomationScript;
    await automationAPI.refresh();
    return script;
  },
  async revokeTrust(scriptId: string): Promise<void> {
    await method("RevokeTrust", scriptId);
    await automationAPI.refresh();
  },
  async runMacro(path: string, macroName: string, input: unknown): Promise<AutomationMacroResult> {
    const runId = crypto.randomUUID();
    automationRunStatus.begin(runId);
    let succeeded = false;
    try {
      const result = await method("RunMacro", { runId, path, macroName, inputJson: JSON.stringify(input) }) as AutomationMacroResult;
      succeeded = true;
      return result;
    } finally {
      automationRunStatus.finish(runId, succeeded);
    }
  },
  async macroIsActive(path: string, macroName: string, input: unknown): Promise<boolean> {
    const result = await method("RunMacro", {
      runId: crypto.randomUUID(), path, macroName, inputJson: JSON.stringify(input), checkActive: true,
    }) as AutomationMacroResult;
    const output = JSON.parse(result.outputJson) as { macroActive?: unknown };
    return output.macroActive === true;
  },
  async macroMenuState(path: string, macroName: string, input: object, checkActive: boolean,
    checkValidation: boolean): Promise<AutomationMacroMenuState> {
    const macroInput = { ...input } as Record<string, unknown>;
    const runId = crypto.randomUUID();
    if ((checkActive || checkValidation) && macroInput.active === 0) macroInput.active = null;
    automationStore.set(state => ({ pendingMenuQueries: new Set([...state.pendingMenuQueries, runId]) }));
    try {
      const result = await method("RunMacro", {
        runId, path, macroName, inputJson: JSON.stringify(macroInput), checkActive, checkValidation,
      }) as AutomationMacroResult;
      const output = JSON.parse(result.outputJson) as Record<string, unknown>;
      return {
        ...(checkValidation ? {
          enabled: output.macroEnabled === true,
          help: typeof output.macroHelp === "string" ? output.macroHelp : "",
        } : {}),
        ...(checkActive ? { active: output.macroActive === true } : {}),
      };
    } finally {
      automationStore.set(state => {
        const pendingMenuQueries = new Set(state.pendingMenuQueries);
        pendingMenuQueries.delete(runId);
        const dialogRequests = { ...state.dialogRequests };
        delete dialogRequests[runId];
        return { pendingMenuQueries, dialogRequests };
      });
    }
  },
  respondDialog(runId: string, requestId: string, response: AutomationDialogResponse): Promise<void> {
    const state = automationStore.get();
    if (!canRespondToAutomationDialog(runId, state) || state.dialogRequests[runId] !== requestId) {
      return Promise.resolve();
    }
    const dialogRequests = { ...state.dialogRequests };
    delete dialogRequests[runId];
    automationStore.set({ dialogRequests });
    return respondToAutomationDialogIfActive(runId, requestId, response, state,
      (activeRunId, activeRequestId, activeResponse) =>
        method("RespondMacroDialog", activeRunId, activeRequestId, activeResponse) as Promise<void>);
  },
  respondTextExtents(runId: string, requestId: string, response: AutomationDialogResponse): Promise<void> {
    const state = automationStore.get();
    if (!canRespondToAutomationTextExtents(runId, state) || state.dialogRequests[runId] !== requestId) {
      return Promise.resolve();
    }
    const dialogRequests = { ...state.dialogRequests };
    delete dialogRequests[runId];
    automationStore.set({ dialogRequests });
    return respondToAutomationTextExtentsIfActive(runId, requestId, response, state,
      (activeRunId, activeRequestId, activeResponse) =>
        method("RespondMacroDialog", activeRunId, activeRequestId, activeResponse) as Promise<void>);
  },
  cancelMacro(runId: string): Promise<void> {
    const existing = cancelRequests.get(runId);
    if (existing) return existing;
    if (!automationStore.get().pendingRuns.has(runId)) return Promise.resolve();

    automationStore.set(state => ({ cancelRequestedRuns: new Set([...state.cancelRequestedRuns, runId]) }));
    let request: Promise<void>;
    request = Promise.resolve().then(() => method("CancelMacro", runId) as Promise<void>).catch(error => {
      automationStore.set(state => {
        if (!state.cancelRequestedRuns.has(runId)) return {};
        const cancelRequestedRuns = new Set(state.cancelRequestedRuns);
        cancelRequestedRuns.delete(runId);
        return { cancelRequestedRuns };
      });
      throw error;
    }).finally(() => {
      if (cancelRequests.get(runId) === request) cancelRequests.delete(runId);
    });
    cancelRequests.set(runId, request);
    return request;
  },
  pickScript(): Promise<string> {
    return Dialogs.OpenFile({
      Title: "添加 Automation 脚本",
      Filters: [{ DisplayName: "Lua Automation scripts", Pattern: "*.lua" }],
    });
  },
  async openMacroFile(options: Record<string, unknown>): Promise<string | string[]> {
    return Dialogs.OpenFile(toNativeFileOptions(options));
  },
  async saveMacroFile(options: Record<string, unknown>): Promise<string> {
    return Dialogs.SaveFile(toNativeSaveOptions(options));
  },
};

function toNativeFileOptions(options: Record<string, unknown>) {
  return {
    Title: String(options.title ?? "打开文件"),
    Message: String(options.message ?? ""),
    ButtonText: String(options.button ?? options.button_text ?? "打开"),
    Directory: String(options.directory ?? options.default_directory ?? ""),
    AllowsMultipleSelection: options.multiple === true,
    Filters: nativeFilters(options.filters),
  };
}

function toNativeSaveOptions(options: Record<string, unknown>) {
  return {
    Title: String(options.title ?? "保存文件"),
    Message: String(options.message ?? ""),
    ButtonText: String(options.button ?? options.button_text ?? "保存"),
    Directory: String(options.directory ?? options.default_directory ?? ""),
    Filename: String(options.filename ?? options.default_filename ?? ""),
    Filters: nativeFilters(options.filters),
  };
}

function nativeFilters(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap(filter => {
    if (typeof filter === "string") return [{ DisplayName: filter, Pattern: filter }];
    if (!filter || typeof filter !== "object") return [];
    const option = filter as Record<string, unknown>;
    return [{ DisplayName: String(option.name ?? option.description ?? "Files"), Pattern: String(option.pattern ?? "*.*") }];
  });
}

export function listenAutomationEvents(handlers: {
  dialog?: (event: AutomationDialogEvent) => void;
  progress?: (event: AutomationProgressEvent) => void;
  log?: (event: AutomationLogEvent) => void;
  textExtents?: (event: AutomationTextExtentsEvent) => void;
}) {
  const subscriptions = [
    Events.On("automation:dialog", event => {
      const value = event.data as AutomationDialogEvent;
      if (!canRespondToAutomationDialog(value.runId, automationStore.get())) return;
      automationStore.set(state => ({ dialogRequests: { ...state.dialogRequests, [value.runId]: value.requestId } }));
      handlers.dialog?.(value);
    }),
    Events.On("automation:text-extents", event => {
      const value = event.data as AutomationTextExtentsEvent;
      if (!canRespondToAutomationTextExtents(value.runId, automationStore.get())) return;
      automationStore.set(state => ({ dialogRequests: { ...state.dialogRequests, [value.runId]: value.requestId } }));
      handlers.textExtents?.(value);
    }),
    Events.On("automation:progress", event => {
      const value = event.data as AutomationProgressEvent;
      automationStore.set(state => ({ progress: { ...state.progress, [value.runId]: value } }));
      handlers.progress?.(value);
    }),
    Events.On("automation:log", event => {
      const value = event.data as AutomationLogEvent;
      automationRunStatus.receiveLog(value);
      handlers.log?.(value);
    }),
  ];
  return () => subscriptions.forEach(unsubscribe => unsubscribe());
}
