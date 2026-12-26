export interface AutomationDialogRunState {
  pendingRuns: ReadonlySet<string>;
  pendingMenuQueries?: ReadonlySet<string>;
  cancelRequestedRuns: ReadonlySet<string>;
  dialogRequests: Readonly<Record<string, string>>;
}

export interface AutomationDialogRequest {
  runId: string;
  requestId: string;
}

export type AutomationDialogLifecycleAction<T extends AutomationDialogRequest> =
  | { type: "request"; dialog: T; runState: AutomationDialogRunState }
  | { type: "runs-changed"; runState: AutomationDialogRunState }
  | { type: "dismiss"; runId: string; requestId: string };

export function canRespondToAutomationDialog(runId: string, state: AutomationDialogRunState): boolean {
  return state.pendingRuns.has(runId) && !state.cancelRequestedRuns.has(runId);
}

export function canRespondToAutomationTextExtents(runId: string, state: AutomationDialogRunState): boolean {
  return canRespondToAutomationDialog(runId, state) || state.pendingMenuQueries?.has(runId) === true;
}

export function visibleAutomationDialog<T extends AutomationDialogRequest>(
  dialog: T | null,
  state: AutomationDialogRunState,
): T | null {
  return dialog && canRespondToAutomationDialog(dialog.runId, state)
    && state.dialogRequests[dialog.runId] === dialog.requestId ? dialog : null;
}

export function shouldClearAutomationDialogValues<T extends AutomationDialogRequest>(
  dialog: T | null,
  state: Pick<AutomationDialogRunState, "pendingRuns" | "dialogRequests">,
): boolean {
  return !dialog || !state.pendingRuns.has(dialog.runId) || state.dialogRequests[dialog.runId] !== dialog.requestId;
}

function sendIfActive<TResponse>(
  active: boolean,
  runId: string,
  requestId: string,
  response: TResponse,
  send: (runId: string, requestId: string, response: TResponse) => Promise<void>,
): Promise<void> {
  if (!active) return Promise.resolve();
  try {
    return Promise.resolve(send(runId, requestId, response));
  } catch (error) {
    return Promise.reject(error);
  }
}

export function respondToAutomationDialogIfActive<TResponse>(
  runId: string,
  requestId: string,
  response: TResponse,
  state: AutomationDialogRunState,
  send: (runId: string, requestId: string, response: TResponse) => Promise<void>,
): Promise<void> {
  return sendIfActive(canRespondToAutomationDialog(runId, state) && state.dialogRequests[runId] === requestId,
    runId, requestId, response, send);
}

export function respondToAutomationTextExtentsIfActive<TResponse>(
  runId: string,
  requestId: string,
  response: TResponse,
  state: AutomationDialogRunState,
  send: (runId: string, requestId: string, response: TResponse) => Promise<void>,
): Promise<void> {
  return sendIfActive(canRespondToAutomationTextExtents(runId, state) && state.dialogRequests[runId] === requestId,
    runId, requestId, response, send);
}

export function reduceAutomationDialog<T extends AutomationDialogRequest>(
  current: T | null,
  action: AutomationDialogLifecycleAction<T>,
): T | null {
  switch (action.type) {
    case "request":
      return visibleAutomationDialog(action.dialog, action.runState) ? action.dialog : current;
    case "runs-changed":
      return current && (!action.runState.pendingRuns.has(current.runId)
        || action.runState.dialogRequests[current.runId] !== current.requestId) ? null : current;
    case "dismiss":
      return current?.runId === action.runId && current.requestId === action.requestId ? null : current;
  }
}
