import { backHome, captureEditorSession, isCurrentEditorSession } from "../session.ts";
import { flushSave, saveStore } from "../store/saveStore.ts";
import { modalStore, toast } from "../store/uiStore.ts";
import { desktopWindows } from "../../bridge/windows.ts";

let pendingOpen: (() => void) | undefined;

export function beforeOpeningBackup(open: () => void) {
  const state = saveStore.get();
  if (!state.dirty && !state.saving && !state.conflicted) return open();
  pendingOpen = open;
  showClosePrompt();
}

function finishClose() {
  const next = pendingOpen ?? backHome;
  pendingOpen = undefined;
  modalStore.set({ closeOpen: false });
  next();
}

let closeRequestGeneration = 0;

export function requestAegClose() {
  pendingOpen = undefined;
  showClosePrompt();
}

function showClosePrompt() {
  const state = saveStore.get();
  if (!state.dirty && !state.saving && !state.conflicted) {
    closeRequestGeneration++;
    backHome();
    return;
  }
  if (modalStore.get().closeOpen) return;
  closeRequestGeneration++;
  modalStore.set({ closeOpen: true });
}

export function cancelClose() {
  pendingOpen = undefined;
  closeRequestGeneration++;
  modalStore.set({ closeOpen: false });
  void desktopWindows.cancelQuit();
}

export function discardAndClose() {
  closeRequestGeneration++;
  finishClose();
}

export async function saveAndClose() {
  if (!modalStore.get().closeOpen) return;
  const generation = closeRequestGeneration;
  const identity = captureEditorSession();
  const result = await flushSave();
  if (generation !== closeRequestGeneration || !modalStore.get().closeOpen || !isCurrentEditorSession(identity)) return;
  if (result.kind === "conflict" || saveStore.get().conflicted) {
    toast("文档版本冲突；未提交的改动仍在当前会话中", true);
    return;
  }
  if (result.kind === "failed" || result.kind === "cancelled" || saveStore.get().dirty || saveStore.get().saving) {
    toast(result.kind === "cancelled" ? "保存已取消，仍有未提交改动" : "保存失败，仍有未保存更改", true);
    return;
  }
  if (result.kind !== "saved" && result.kind !== "unchanged") return;
  closeRequestGeneration++;
  finishClose();
}
