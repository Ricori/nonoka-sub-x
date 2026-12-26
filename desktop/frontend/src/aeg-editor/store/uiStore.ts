import { createStore } from "../../common/createStore.ts";
import type { CtxItem, TrackPopTarget } from "../types.ts";

export const toastStore = createStore({
  msg: "", show: false, sticky: false, ok: false, onClick: null as (() => void) | null, seq: 0,
});
let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function toast(msg: string, sticky = false, onClick?: (() => void) | null, durationMs?: number, ok = false) {
  toastStore.set(state => ({ msg, show: true, sticky, ok, onClick: onClick ?? null, seq: state.seq + 1 }));
  clearTimeout(toastTimer);
  const duration = durationMs ?? (sticky ? 0 : 2600);
  if (duration) toastTimer = setTimeout(() => toastStore.set({ show: false }), duration);
}

export interface AskState { title: string; hint: string; value: string | null; okLabel: string; danger: boolean; }
export const askStore = createStore<{ dialog: AskState | null }>({ dialog: null });
let askResolve: ((value: unknown) => void) | null = null;
export function askModal(options: { title: string; hint?: string; value?: string | null; okLabel?: string; danger?: boolean }) {
  const dialog = { title: options.title, hint: options.hint ?? "", value: options.value ?? null,
    okLabel: options.okLabel ?? "确定", danger: options.danger ?? false };
  askStore.set({ dialog });
  return new Promise<unknown>(resolve => { askResolve = resolve; });
}
export const setAskValue = (value: string) => askStore.set(state => ({ dialog: state.dialog ? { ...state.dialog, value } : null }));
export function closeAsk(ok: boolean) {
  const dialog = askStore.get().dialog;
  const resolve = askResolve;
  askResolve = null;
  askStore.set({ dialog: null });
  if (resolve && dialog) resolve(ok ? (dialog.value !== null ? dialog.value : true) : (dialog.value !== null ? null : false));
}

export interface CtxState { items: CtxItem[]; x: number; y: number; anchor: DOMRect | null; anchorAlign: "start" | "end"; }
export const ctxStore = createStore<{ menu: CtxState | null }>({ menu: null });
export function showCtx(event: { preventDefault(): void; clientX: number; clientY: number }, items: CtxItem[], anchor?: Element | null, anchorAlign: "start" | "end" = "end") {
  event.preventDefault();
  ctxStore.set({ menu: { items, x: event.clientX, y: event.clientY, anchor: anchor?.getBoundingClientRect() ?? null, anchorAlign } });
}
export const closeCtx = () => ctxStore.set({ menu: null });

interface ModalState {
  trkPop: { target: TrackPopTarget; rect: DOMRect } | null;
  closeOpen: boolean;
  styleManagerOpen: boolean;
  styleManagerActiveStyle: string;
  styleManagerActiveEventID: string;
  styleManagerDirectEdit: boolean;
  aegShortcutOpen: boolean;
  automationManagerOpen: boolean;
  bootDone: boolean;
}

export const modalStore = createStore<ModalState>({
  trkPop: null, closeOpen: false, styleManagerOpen: false,
  styleManagerActiveStyle: "", styleManagerActiveEventID: "", styleManagerDirectEdit: false,
  aegShortcutOpen: false, automationManagerOpen: false, bootDone: false,
});

export function cancelAegTransientState() {
  if (askStore.get().dialog) closeAsk(false);
  closeCtx();
  modalStore.set({ trkPop: null, closeOpen: false,
    styleManagerOpen: false, styleManagerActiveStyle: "", styleManagerActiveEventID: "",
    styleManagerDirectEdit: false, aegShortcutOpen: false, automationManagerOpen: false });
  document.dispatchEvent(new Event("editor:cancel-transient"));
}

function syncDragLock() {
  if (typeof document === "undefined") return;
  document.body.classList.toggle("ctx-open", !!ctxStore.get().menu || !!modalStore.get().trkPop
    || modalStore.get().styleManagerOpen);
}
ctxStore.subscribe(syncDragLock);
modalStore.subscribe(syncDragLock);
