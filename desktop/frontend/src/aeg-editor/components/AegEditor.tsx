import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Browser } from "@wailsio/runtime";
import { shallowEqual } from "../../common/createStore.ts";
import {
  findUniqueAssEvent, karaokeTemplaterResultState, sharedAssScriptInfoText,
  type SharedAssEvent, type SharedSubtitleDocument,
} from "../../subtitles/sharedDocument.ts";
import {
  AEG_GRID_COLUMNS, AEG_GRID_ROW_HEIGHT, aegGridActiveScrollTop, aegGridColumnWidths, aegGridRowState,
  aegGridRowValues, aegGridStateFor, aegGridViewportWindow, cycleAegGridTagDisplayMode,
  AEG_GRID_CLIPBOARD_MIME, cachedAegGridClipboardRichText, hasAegGridClipboardText,
  captureAegGridClipboard, loadAegPasteOverOptions, pasteAegGridRows,
  rememberAegGridClipboard, restoreAegGridSelection, retainAegGridStateForDocument, runAegGridCut,
  canCreateAegGridLinkedTranslation, handleAegGridRowDoubleClick, registerAegGridSelectAllCommand, runAegGridBilingualDelete, selectAegGridRow,
  writeAegGridLinkedTranslationText,
  saveAegPasteOverOptions, setAegGridColumnVisible, setAegGridTagDisplayMode, syncAegGridOriginalVisibility,
  toggleAegGridComments, visibleAegGridColumns,
  visibleAegGridRows, registerAegGridDocumentCommands, type AegGridPointerModifiers, type AegGridState,
  applyAegGridPasteOver,
} from "../aegGrid.ts";
import {
  AEG_GRID_DRAG_AUTO_SCROLL_INTERVAL_MS, aegGridDragAutoScrollDelta, aegGridDragRowIndex,
  aegGridPointerHasLeftButton,
  beginAegGridDragSelection, extendAegGridDragSelection,
  type AegGridDragSelection,
} from "../aegGridDrag.ts";
import { applyAegGridPasteOverToSession } from "../aegGridPasteOver.ts";
import { registerAegLineEditCommands, type AegLineEditResult } from "../aegLineEdits.ts";
import { handleAegGridNavigationKeydown } from "../aegGridKeyboard.ts";
import {
  aegGridContextMenuKind, focusAegGridContextMenuItems, handleAegGridContextMenuKey,
} from "../aegGridContextMenu.ts";
import { historyRevision, pushHistory } from "../lib/history.ts";
import { AegTextHistory } from "../lib/aegTextHistory.ts";
import { syncSubs, syncSubsSoon } from "../lib/subtitles.ts";
import { aegAssTextOptionsStore } from "../aegAssTextOptions.ts";
import { aegCharacterOptionsStore } from "../aegCharacterOptions.ts";
import { bumpDoc, docStore, locateSeg } from "../store/docStore.ts";
import { markDirty } from "../store/saveStore.ts";
import { setActiveTrack, setSelectionSegs, selStore } from "../store/selectionStore.ts";
import { videoStore } from "../store/videoStore.ts";
import { modalStore, showCtx, toast } from "../store/uiStore.ts";
import { editorSession } from "../session.ts";
import { Transport } from "./Transport.tsx";
import { AegAudioWorkspace } from "./AegAudioWorkspace.tsx";
import { AegCommandToolbars } from "./AegCommandToolbars.tsx";
import { AegEventForm } from "./AegEventForm.tsx";
import { AegFormatActions } from "./AegFormatActions.tsx";
import { AegAssTextInput } from "./AegAssTextInput.tsx";
import { AegVideoStage } from "./AegVideoStage.tsx";
import { SharedEffectStatus } from "./SharedEffectStatus.tsx";
import { aegEventStartTime, parseAegAssTime, setAegVideoPosition } from "../aegWorkspace.ts";
import { aegCrossEventVisibleAtFrame } from "../aegCrossPosition.ts";
import { seek } from "../lib/playback.ts";
import { aegVideoFrameTimesStore, getAegVideoFrameTimes, getPresentedAegVideoFrameTime, videoSize } from "../lib/media.ts";
import { playStore } from "../store/playStore.ts";
import { viewStore } from "../store/viewStore.ts";
import { aegCommandState, aegGridContextMenuItems, aegStyleCommandID, executeAegCommand, notifyAegCommandStateChanged, registerAegCommandHandler, type AegCommandID } from "../aegCommands.ts";
import { aegVideoOptionsStore, setAegVideoOptions } from "../aegVideoOptions.ts";
import {
  aegDoubleClickSeekSuppressionForClick, followAegActiveLineChange,
} from "../aegVideoSelection.ts";
import {
  aegCurrentVideoFrameBounds, aegVideoFrameSeekTime, aegVideoLineBoundaryFrameIndex, type AegVideoSliderGridKeyEvent,
} from "../aegVideoTransport.ts";
import { aegHotkeyOptionsStore, aegShortcutStore } from "../aegShortcuts.ts";
import { allAegSegments as allSegments, syncAegAudioTimingToSharedRows, syncAegBoundSegment as syncBoundSegment,
  syncAegDocumentToSharedRows, syncAegTextChangesToSharedRows } from "../document-adapter.ts";
import { executeAegStyleToggleCommand, registerAegStyleToggleCommands } from "../aegStyleCommand.ts";
import { aegBilingualSegmentForEvent, aegSourceReferenceForEvent } from "../aegSourceReference.ts";
import { aegOriginalsAreVisible, aegOriginalVisibilityProjection } from "../../subtitles/aegOriginalVisibility.ts";
import { AegSourceReferencePanel } from "./AegSourceReferencePanel.tsx";
import { AegBilingualTextPair } from "./AegBilingualTextPair.tsx";
import { AegOriginalVisibilitySwitch } from "./AegOriginalVisibilitySwitch.tsx";
import { AegPasteOverDialog } from "./AegPasteOverDialog.tsx";
import { AegFindReplaceDialog } from "./AegFindReplaceDialog.tsx";
import { AegShiftTimesDialog, type AegShiftTimesDialogApplyResult } from "./AegShiftTimesDialog.tsx";
import {
  commitAegShiftTimesPlan, createAegShiftTimesPlan, createAegShiftTimesWorkflow,
  makeAegShiftHistoryEntry, registerAegShiftTimesCommand,
  type AegShiftTimesOptions,
} from "../aegShiftTimes.ts";
import {
  createAegFindReplaceWorkflow, findReplaceStyleChangedEventIDs, getAegFindReplaceErrorFeedback,
  registerAegFindReplaceCommands,
  type AegFindReplaceAction, type AegFindReplaceContext, type AegFindReplaceOptions, type AegFindReplaceResult,
} from "../aegFindReplace.ts";
import {
  aegEventFieldTargets, aegEventTimeFieldTargets, applyAegEventFieldEdit, applyAegEventTextEdit, completeAegTimeEdit, createAegNextEvent,
  normalizeAegTextPaste, observeAegTimeSelection, prepareAegTimeEdit, type AegEventField,
  syncAegBilingualTimePairs,
} from "../aegEventFields.ts";
import { isAegKaraokeTemplateLine } from "../lib/aegAssSyntax.ts";
import { commitAegKaraokeText } from "../aegKaraoke.ts";
import type { AegStyleTag } from "../aegStyleToggle.ts";
import { aegPlayResFromScriptInfo, aegVideoPointToPlayRes } from "../aegVideoLayout.ts";
import type { CtxItem } from "../types.ts";
import {
  automationAPI, automationStore, type AutomationMacro, type AutomationScript,
} from "../../bridge/automation.ts";
import {
  applyAutomationMacroOutput, automationInput, automationOutputChangesDocument, parseAutomationOutput,
} from "../aegAutomation.ts";
import { registerAutomationMacroCommands } from "../aegAutomationMenu.ts";
import { automationMacroFailureNotice } from "../automationRunOutcome.ts";
import { AegAutomationDialog, AegAutomationManagerModal, AegAutomationRunStatus } from "./modals/AegAutomationManagerModal.tsx";

function selectedAegEventIDs() {
  return [...selStore.get().selSet].flatMap(segment => Object.values(segment.ass_event_ids ?? {}).filter((eventID): eventID is string => !!eventID));
}

function selectedAegSegments(eventIDs: ReadonlySet<string>) {
  return allSegments().filter(segment => Object.values(segment.ass_event_ids ?? {})
    .some(eventID => !!eventID && eventIDs.has(eventID)));
}

/** Aeg 的 Event 选择比双语段投影更细；无可映射段时保留当前选择。 */
function restoreAegGridSelectionFromSession(document: SharedSubtitleDocument, grid: AegGridState) {
  const sessionSelection = selStore.get().selSet;
  const gridSelectionSegments = selectedAegSegments(grid.selectedEventIDs);
  if (gridSelectionSegments.length !== sessionSelection.size
    || !gridSelectionSegments.every(segment => sessionSelection.has(segment))) {
    restoreAegGridSelection(document, grid, selectedAegEventIDs(), grid.activeEventID);
  }
  retainAegGridStateForDocument(document, grid);
}

/** 将能投影的 Aeg Event 选择同步到 Aeg 自己的段选择状态。 */
function syncSessionSelection(grid: AegGridState) {
  const selected = selectedAegSegments(grid.selectedEventIDs);
  const activeEventID = grid.activeEventID;
  const active = activeEventID
    ? selected.find(segment => Object.values(segment.ass_event_ids ?? {}).includes(activeEventID))
    : null;
  const location = active ? locateSeg(active) : null;
  if (location) setActiveTrack(location.ti, { silent: true });
  setSelectionSegs(selected, { scroll: false });
}

interface AegGridClipboardRead { text: string; richText?: string; }

function aegGridEventIDFromTarget(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const row = target.closest("tbody tr[data-event-id]") as HTMLTableRowElement | null;
  return row?.dataset.eventId ?? null;
}

interface AegGridPointerDragSession {
  selection: AegGridDragSelection;
  viewport: HTMLDivElement;
  startClientX: number;
  startClientY: number;
  clientY: number;
  hasMoved: boolean;
  modifiers: AegGridPointerModifiers;
  scrollTimer: number | null;
}

function makeAegGridRowVisible(viewport: HTMLDivElement, rowIndex: number, rowCount: number): boolean {
  const nextScrollTop = aegGridActiveScrollTop(rowIndex, rowCount, viewport.scrollTop,
    viewport.clientHeight, AEG_GRID_ROW_HEIGHT);
  if (Math.abs(nextScrollTop - viewport.scrollTop) <= 1) return false;
  viewport.scrollTop = nextScrollTop;
  return true;
}

let systemClipboardTextAvailable = false;

function setSystemClipboardTextAvailable(available: boolean) {
  if (systemClipboardTextAvailable === available) return;
  systemClipboardTextAvailable = available;
  notifyAegCommandStateChanged();
}

function canReadSystemClipboard(): boolean {
  return systemClipboardTextAvailable && typeof navigator !== "undefined"
    && (!!navigator.clipboard?.readText || !!navigator.clipboard?.read);
}

function canWriteSystemClipboard(): boolean {
  return typeof navigator !== "undefined" && !!navigator.clipboard?.writeText;
}

async function refreshSystemClipboardTextAvailability(): Promise<boolean> {
  const api = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (!api) { setSystemClipboardTextAvailable(false); return false; }
  if (api.read) {
    try {
      const items = await api.read();
      if (items.length) {
        const textByItem = await Promise.all(items.map(async item => {
          const mimeType = item.types.find(type => type.split(";", 1)[0].trim().toLowerCase() === "text/plain");
          if (!mimeType) return undefined;
          try { return await (await item.getType(mimeType)).text(); } catch { return undefined; }
        }));
        const available = hasAegGridClipboardText(items, textByItem);
        setSystemClipboardTextAvailable(available);
        return available;
      }
    } catch { /* Fall back to readText for permission and MIME-provider differences. */ }
  }
  try {
    const available = hasAegGridClipboardText([{ types: ["text/plain"] }], [await api.readText()]);
    setSystemClipboardTextAvailable(available);
    return available;
  } catch {
    setSystemClipboardTextAvailable(false);
    return false;
  }
}

async function writeAegGridClipboard(
  clipboard: ReturnType<typeof captureAegGridClipboard>,
  cutting = false,
): Promise<boolean> {
  const api = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (!api) {
    toast(cutting ? "无法写入系统剪贴板；未执行剪切" : "无法写入系统剪贴板");
    return false;
  }
  try {
    const ClipboardItemConstructor = globalThis.ClipboardItem;
    if (api.write && ClipboardItemConstructor && typeof Blob !== "undefined") {
      try {
        await api.write([new ClipboardItemConstructor({
          "text/plain": new Blob([clipboard.text], { type: "text/plain" }),
          [AEG_GRID_CLIPBOARD_MIME]: new Blob([clipboard.richText], { type: AEG_GRID_CLIPBOARD_MIME }),
        })]);
        rememberAegGridClipboard(clipboard);
        setSystemClipboardTextAvailable(true);
        return true;
      } catch { /* Older clipboard providers may reject custom MIME; preserve native text/plain. */ }
    }
    await api.writeText(clipboard.text);
    rememberAegGridClipboard(clipboard);
    setSystemClipboardTextAvailable(true);
    return true;
  } catch {
    toast(cutting ? "无法写入系统剪贴板；未执行剪切" : "无法写入系统剪贴板");
    return false;
  }
}

async function readAegGridClipboard(): Promise<AegGridClipboardRead> {
  const api = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (!api) throw new Error("无法读取系统剪贴板");
  let text: string | undefined;
  let richText: string | undefined;
  if (api.read) {
    try {
      for (const item of await api.read()) {
        if (item.types.includes("text/plain")) text ??= await (await item.getType("text/plain")).text();
        if (item.types.includes(AEG_GRID_CLIPBOARD_MIME)) richText ??= await (await item.getType(AEG_GRID_CLIPBOARD_MIME)).text();
      }
    } catch { /* Fall back to readText for permission and MIME-provider differences. */ }
  }
  if (text === undefined) {
    try { text = await api.readText(); }
    catch (error) { setSystemClipboardTextAvailable(false); throw error; }
  }
  const hasText = hasAegGridClipboardText([{ types: ["text/plain"] }], [text]);
  setSystemClipboardTextAvailable(hasText);
  if (!hasText) throw new Error("剪贴板为空");
  richText ??= cachedAegGridClipboardRichText(text) ?? undefined;
  return { text, richText };
}

/** Aeg 编辑根只显示权威 ASS Event；异步工程载入完成后才允许首次投影。 */
export function AegEditor() {
  const documentVersion = docStore.use(state => state.version);
  const document = docStore.use(state => state.assDocument);
  const view = viewStore.use(state => ({ duration: state.duration, t0: state.t0, t1: state.t1 }), shallowEqual);
  const { loadedDocumentID, documentLoadGeneration } = editorSession.use(state => ({
    loadedDocumentID: state.document?.document_id ?? "",
    documentLoadGeneration: state.documentLoadGeneration,
  }), shallowEqual);
  const grid = useRef<AegGridState | null>(null);
  const gridDocumentID = useRef("");
  const gridLoadGeneration = useRef(-1);
  const selectionSyncPending = useRef(false);
  const [, redraw] = useState(0);

  useEffect(() => {
    const openManager = () => modalStore.set({ automationManagerOpen: true });
    const dispose = [
      registerAegCommandHandler("am/meta", openManager),
      registerAegCommandHandler("am/manager", openManager),
      registerAegCommandHandler("am/reload/autoload", () => {
        void automationAPI.rescanAutoload(true).catch(error => toast(`自动加载脚本重载失败：${error instanceof Error ? error.message : String(error)}`, false, null, 5000));
      }),
      registerAegCommandHandler("am/reload", () => {
        void automationAPI.reloadAll().catch(error => toast(`自动化脚本重载失败：${error instanceof Error ? error.message : String(error)}`, false, null, 5000));
      }),
    ];
    void automationAPI.refresh()
      .then(() => automationAPI.rescanAutoload(false))
      .catch(error => toast(`自动化脚本初始化失败：${error instanceof Error ? error.message : String(error)}`, false, null, 5000));
    return () => dispose.forEach(stop => stop());
  }, []);

  useLayoutEffect(() => {
    if (!selectionSyncPending.current || !grid.current) return;
    selectionSyncPending.current = false;
    syncSessionSelection(grid.current);
  }, [documentVersion, loadedDocumentID, documentLoadGeneration, view.duration, view.t0, view.t1]);

  if (!document) return <div className="aeg-loading">正在准备 Aeg 字幕表…</div>;
  if (!grid.current || gridDocumentID.current !== loadedDocumentID || gridLoadGeneration.current !== documentLoadGeneration) {
    grid.current = aegGridStateFor(document);
    gridDocumentID.current = loadedDocumentID;
    gridLoadGeneration.current = documentLoadGeneration;
  }
  if (syncAegGridOriginalVisibility(document, grid.current,
    aegOriginalVisibilityProjection(document, allSegments()))) selectionSyncPending.current = true;
  restoreAegGridSelectionFromSession(document, grid.current);
  retainAegGridStateForDocument(document, grid.current);
  return <>
    <AegEditorContents document={document} documentVersion={documentVersion} grid={grid.current} redraw={() => redraw(value => value + 1)} />
    <AegAutomationManagerModal />
    <AegAutomationDialog />
    <AegAutomationRunStatus />
  </>;
}

function AegEditorContents({ document, documentVersion, grid, redraw }: {
  document: SharedSubtitleDocument;
  documentVersion: number;
  grid: AegGridState;
  redraw(): void;
}) {
  const templaterState = useMemo(() => karaokeTemplaterResultState(document, videoSize()), [document, documentVersion]);
  const view = viewStore.use(state => ({
    duration: state.duration, t0: state.t0, t1: state.t1,
  }), shallowEqual);
  const findReplaceWorkflowRef = useRef<ReturnType<typeof createAegFindReplaceWorkflow> | null>(null);
  if (!findReplaceWorkflowRef.current) {
    findReplaceWorkflowRef.current = createAegFindReplaceWorkflow(
      typeof localStorage === "undefined" ? undefined : localStorage,
    );
  }
  const findReplaceWorkflow = findReplaceWorkflowRef.current;
  const shiftTimesWorkflowRef = useRef<ReturnType<typeof createAegShiftTimesWorkflow> | null>(null);
  if (!shiftTimesWorkflowRef.current) {
    shiftTimesWorkflowRef.current = createAegShiftTimesWorkflow();
  }
  const shiftTimesWorkflow = shiftTimesWorkflowRef.current;
  const frameTimesRevision = aegVideoFrameTimesStore.use(state => state.revision);
  const shiftFrameTimes = useMemo(() => getAegVideoFrameTimes(), [frameTimesRevision]);
  const subtitleSyncEnabled = aegVideoOptionsStore.use(state => state.subtitleSyncEnabled);
  const [gridRevision, setGridRevision] = useState(0);
  const automationScripts = automationStore.use(state => state.scripts);
  const [gridDataRevision, setGridDataRevision] = useState(0);
  const [pasteOverDialogOpen, setPasteOverDialogOpen] = useState(false);
  const [shiftTimesDialogOpen, setShiftTimesDialogOpen] = useState(false);
  const [audioTimingResetRevision, setAudioTimingResetRevision] = useState(0);
  const [findReplaceDialog, setFindReplaceDialog] = useState<"find" | "replace" | null>(null);
  const findReplaceDialogRef = useRef<"find" | "replace" | null>(null);
  findReplaceDialogRef.current = findReplaceDialog;
  const [findReplaceMessage, setFindReplaceMessage] = useState("");
  const [findReplaceOptions, setFindReplaceOptions] = useState<AegFindReplaceOptions>(() => ({
    ...findReplaceWorkflow.getPreferences(),
    find: findReplaceWorkflow.getHistory("find")[0] ?? "",
    replace: findReplaceWorkflow.getHistory("replace")[0] ?? "",
  }));
  const [activeLineFollowRequest, setActiveLineFollowRequest] = useState(0);
  const commitRef = useRef<() => void>(() => {});
  const flushTextUiRef = useRef<() => void>(() => {});
  const commitAndFlushText = () => {
    commitRef.current();
    flushTextUiRef.current();
  };
  const gridScrollRef = useRef<HTMLDivElement>(null);
  const previousFindReplaceFocusRef = useRef<HTMLElement | null>(null);
  const previousShiftTimesFocusRef = useRef<HTMLElement | null>(null);
  const openShiftTimesDialogRef = useRef<() => void>(() => {});
  const pendingFindReplaceSelectionRef = useRef<{ eventID: string; start: number; end: number } | null>(null);
  const pendingLineEditTextSelectionRef = useRef<{ eventID: string; start: number; end: number } | null>(null);
  const textSplitCaretRef = useRef<number | null>(null);
  const audioTimingCommitRef = useRef<() => boolean>(() => true);
  const gridPointerDragRef = useRef<AegGridPointerDragSession | null>(null);
  const lastPointerRowID = useRef<string | null>(null);
  const pendingPointerFollowRef = useRef<{ eventID: string; followed: boolean } | null>(null);
  const lastPointerClickFollowRef = useRef<{ eventID: string; followed: boolean } | null>(null);
  const suppressDoubleClickSeekRef = useRef<string | null>(null);
  const updateGridPointerDragRef = useRef<(clientY: number, modifiers: AegGridPointerModifiers) => void>(() => {});
  const autoScrollGridPointerDragRef = useRef<() => void>(() => {});
  const finishGridPointerDragRef = useRef<() => void>(() => {});
  const [gridViewport, setGridViewport] = useState({ scrollTop: 0, height: 0, width: 0 });
  const forwardGridKey = (key: AegVideoSliderGridKeyEvent) => {
    gridScrollRef.current?.dispatchEvent(new KeyboardEvent("keydown", {
      key: key.key, code: key.code, shiftKey: key.shiftKey, ctrlKey: key.ctrlKey,
      altKey: key.altKey, metaKey: key.metaKey, repeat: key.repeat,
      bubbles: true, cancelable: true,
    }));
  };

  useEffect(() => {
    const refreshClipboard = () => { void refreshSystemClipboardTextAvailability(); };
    refreshClipboard();
    window.addEventListener("focus", refreshClipboard);
    return () => window.removeEventListener("focus", refreshClipboard);
  }, []);
  const readGridViewport = () => {
    const viewport = gridScrollRef.current;
    if (!viewport) return;
    const next = { scrollTop: viewport.scrollTop, height: viewport.clientHeight, width: viewport.clientWidth };
    setGridViewport(current => current.scrollTop === next.scrollTop && current.height === next.height && current.width === next.width
      ? current : next);
  };
  useLayoutEffect(() => {
    const viewport = gridScrollRef.current;
    if (!viewport) return;
    readGridViewport();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(readGridViewport);
      observer.observe(viewport);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", readGridViewport);
    return () => window.removeEventListener("resize", readGridViewport);
  }, []);
  const rows = useMemo(() => visibleAegGridRows(document, grid), [document, grid.showGenerated,
    grid.hiddenEventIDs, gridDataRevision]);
  const visibleEventIDs = useMemo(() => new Set(rows.map(event => event.id)), [rows]);
  const columns = useMemo(() => visibleAegGridColumns(grid), [grid.visibleColumns]);
  const characterOptions = aegCharacterOptionsStore.use(state => state);
  const columnWidths = useMemo(() => {
    const canvas = globalThis.document?.createElement("canvas");
    const context = canvas?.getContext("2d") ?? null;
    const table = gridScrollRef.current?.querySelector("table");
    const tableStyle = table ? window.getComputedStyle(table) : null;
    const rootStyle = canvas ? window.getComputedStyle(canvas.ownerDocument.documentElement) : null;
    const uiFamily = tableStyle?.fontFamily || rootStyle?.getPropertyValue("--font-ui").trim();
    const monoFamily = tableStyle?.getPropertyValue("--font-mono").trim()
      || rootStyle?.getPropertyValue("--font-mono").trim();
    const monoColumns = new Set(["start", "end", "cps", "marginLeft", "marginRight", "marginVert", "text"]);
    const fonts = new Map<string, string>();
    let activeFont = "";
    const measureText = (value: string, key: string, part: "content" | "header") => {
      if (!context) return Array.from(value).length * 7;
      const fontKey = `${key}:${part}`;
      let font = fonts.get(fontKey);
      if (!font) {
        const header = table?.querySelector<HTMLElement>(`thead th[data-column="${key}"]`);
        const cell = table?.querySelector<HTMLElement>(`tbody td[data-column="${key}"]`);
        const element = part === "header" ? header : cell;
        if (element) {
          const style = window.getComputedStyle(element);
          const weight = style.fontWeight;
          font = `${style.fontStyle} ${weight} ${style.fontSize} ${style.fontFamily}`;
        } else {
          const weight = part === "header" ? "600" : "400";
          const size = tableStyle?.fontSize ?? "11px";
          const family = part === "content" && monoColumns.has(key) ? monoFamily || uiFamily : uiFamily;
          font = `normal ${weight} ${size} ${family || "sans-serif"}`;
        }
        fonts.set(fontKey, font);
      }
      if (font !== activeFont) {
        context.font = font;
        activeFont = font;
      }
      return context.measureText(value).width;
    };
    return aegGridColumnWidths(rows, columns, measureText);
  }, [rows, columns, gridViewport.width]);
  const gridColumns = columns.filter(column => columnWidths[column.key] > 0);
  const tableWidth = gridColumns.reduce((width, column) => width + columnWidths[column.key], 0);
  const viewportRows = aegGridViewportWindow(rows, gridViewport.scrollTop, gridViewport.height, AEG_GRID_ROW_HEIGHT, 8);
  const playhead = playStore.use(state => state.t);
  const active = useMemo(() => rows.find(event => event.id === grid.activeEventID) ?? rows[0] ?? null,
    [grid.activeEventID, rows]);
  const aegEventStartFrame = (event: SharedAssEvent, sourceDocument: SharedSubtitleDocument = document) => {
    const frameTimes = getAegVideoFrameTimes();
    if (!frameTimes || !sourceDocument.events.some(candidate => candidate.id === event.id)) return null;
    const currentView = viewStore.get();
    const frameIndex = aegVideoLineBoundaryFrameIndex(frameTimes, aegEventStartTime(event), "start",
      { start: currentView.t0, end: currentView.t1 });
    return frameIndex === null ? null : {
      time: frameTimes[frameIndex], videoSeekTime: aegVideoFrameSeekTime(frameTimes, frameIndex),
    };
  };
  const seekAegEventStart = (event: SharedAssEvent) => {
    const startTime = aegEventStartTime(event);
    const videoState = videoStore.get();
    if (videoState.src && !videoState.audioOnly && !getAegVideoFrameTimes()) return;
    const startFrame = aegEventStartFrame(event);
    const requestedTime = startFrame?.time ?? startTime;
    seek(requestedTime, startFrame?.videoSeekTime === null || startFrame?.videoSeekTime === undefined
      ? {} : { videoSeekTime: startFrame.videoSeekTime });
  };
  const followActiveLine = (
    previousEventID: string | null,
    currentEventID: string | null,
    sourceDocument: SharedSubtitleDocument = document,
  ): boolean => {
    const currentEvent = currentEventID ? sourceDocument.events.find(event => event.id === currentEventID) : null;
    const startFrame = currentEvent ? aegEventStartFrame(currentEvent, sourceDocument) : null;
    const targetTime = currentEvent ? startFrame?.time ?? aegEventStartTime(currentEvent) : null;
    const videoState = videoStore.get();
    if (videoState.src && !videoState.audioOnly && !getAegVideoFrameTimes()) return false;
    const videoReady = aegCommandState("video/play").enabled;
    const followed = followAegActiveLineChange(
      previousEventID,
      currentEventID,
      subtitleSyncEnabled,
      videoReady,
      targetTime,
      { stopVideo: () => { executeAegCommand("video/stop"); }, seek: time => {
        const videoSeekTime = startFrame?.time === time ? startFrame.videoSeekTime : null;
        seek(time, videoSeekTime === null || videoSeekTime === undefined ? {} : { videoSeekTime });
      } },
    );
    return followed;
  };
  useEffect(() => {
    if (active && active.id === grid.activeEventID && modalStore.get().styleManagerOpen) {
      modalStore.set({ styleManagerActiveStyle: active.fields.style, styleManagerActiveEventID: active.id });
    }
  }, [active?.id, active?.fields.style, grid.activeEventID]);
  const activeForVideoJump = active && active.id === grid.activeEventID ? active : null;
  const activeRowIndex = useMemo(() => active ? rows.findIndex(event => event.id === active.id) : -1, [rows, active?.id]);
  const bilingualSegments = allSegments();
  const linkedSegment = aegBilingualSegmentForEvent(bilingualSegments, active?.id ?? null, document);
  const source = aegSourceReferenceForEvent(bilingualSegments, active?.id ?? null, document);
  const originalEvent = linkedSegment?.ass_event_ids?.ja
    ? findUniqueAssEvent(document, linkedSegment.ass_event_ids.ja) : null;
  const translationEvent = linkedSegment?.ass_event_ids?.zh
    ? findUniqueAssEvent(document, linkedSegment.ass_event_ids.zh) : null;
  const activeIsOriginal = !!active && active.id === originalEvent?.id;
  const activeIsTranslation = !!active && active.id === translationEvent?.id;
  const sourceDisplay = activeIsOriginal && active ? { text: active.text, lowConfidence: source?.lowConfidence ?? false } : source;
  const linkedLocation = linkedSegment ? locateSeg(linkedSegment) : null;
  const linkedTranslationStyle = linkedLocation
    ? (linkedLocation.ti < 0 ? docStore.get().trackMeta?.zh.style : docStore.get().tracks[linkedLocation.ti]?.zh.style) ?? null
    : null;
  const canInsertTranslation = useMemo(() => !!activeIsOriginal && !!linkedSegment && !translationEvent
    && canCreateAegGridLinkedTranslation(document, linkedSegment, linkedTranslationStyle),
  [activeIsOriginal, document, documentVersion, linkedSegment, linkedTranslationStyle, translationEvent]);
  const timeSelection = active
    ? [...(grid.selectedEventIDs.has(active.id) ? grid.selectedEventIDs : [active.id])].sort()
    : [];
  const timeSelectionKey = timeSelection.join("\u0000");
  const timeSelectionTargets = aegEventTimeFieldTargets(document, bilingualSegments, timeSelection);
  const timeSelectionTargetsKey = timeSelectionTargets.join("\u0000");
  const [translationInsertionEventID, setTranslationInsertionEventID] = useState<string | null>(null);
  const translationInsertionActive = !!activeIsOriginal && !translationEvent
    && translationInsertionEventID === active?.id;
  const editingLinkedTranslation = activeIsTranslation || translationInsertionActive;
  const usingLinkedTranslationTransaction = translationInsertionActive;
  const activeEditText = activeIsTranslation ? translationEvent?.text ?? ""
    : translationInsertionActive ? "" : active?.text ?? "";
  const [draft, setDraft] = useState(active?.text ?? "");
  const syntaxHighlightEnabled = aegAssTextOptionsStore.use(state => state.syntaxHighlightEnabled);
  const callTipsEnabled = aegAssTextOptionsStore.use(state => state.callTipsEnabled);
  const [sourceOpen, setSourceOpen] = useState(true);
  const aegTextPaneRef = useRef<HTMLElement>(null);
  const [aegTextPaneFlexBasis, setAegTextPaneFlexBasis] = useState<number | null>(null);
  // Measure intrinsic content when the active editor structure changes, never the space flex allocated by video zoom.
  useLayoutEffect(() => {
    const pane = aegTextPaneRef.current;
    if (!pane) return;
    const originalStyle = pane.getAttribute("style");
    pane.style.flex = "0 0 auto";
    pane.style.height = "auto";
    pane.style.minHeight = "max-content";
    pane.style.maxHeight = "none";
    pane.style.width = "max-content";
    const height = pane.getBoundingClientRect().height;
    if (originalStyle === null) pane.removeAttribute("style");
    else pane.setAttribute("style", originalStyle);
    if (height > 0) setAegTextPaneFlexBasis(height);
  }, [active?.id, editingLinkedTranslation, linkedSegment?.id, sourceOpen, translationInsertionActive]);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const initialTextFocusPending = useRef(true);
  const textHistory = useRef(new AegTextHistory());
  const pendingTextInput = useRef<string | null>(null);
  const composingText = useRef(false);
  const textUiSyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetTextHistory = () => {
    pendingTextInput.current = null;
    textHistory.current.reset();
  };
  useEffect(() => {
    const input = textRef.current;
    if (!input) return;
    const captureBeforeInput = (event: InputEvent) => {
      if (composingText.current || event.isComposing) return;
      pendingTextInput.current = event.inputType;
      textHistory.current.beforeInput(event.inputType, input.selectionStart, input.selectionEnd, Date.now(), historyRevision());
    };
    input.addEventListener("beforeinput", captureBeforeInput);
    return () => input.removeEventListener("beforeinput", captureBeforeInput);
  }, []);
  useEffect(() => {
    observeAegTimeSelection(document, timeSelection, active?.id ?? "", documentVersion, timeSelectionTargets);
  }, [document, documentVersion, timeSelectionKey, timeSelectionTargetsKey, active?.id]);
  useLayoutEffect(() => {
    if (!active) return;
    const input = textRef.current;
    if (!initialTextFocusPending.current) return;
    input?.focus();
    initialTextFocusPending.current = false;
  }, [active?.id]);
  const repaint = (dataChanged = false) => {
    setGridRevision(value => value + 1);
    if (dataChanged) setGridDataRevision(value => value + 1);
    redraw();
  };
  const toggleOriginalVisibility = () => {
    commitAndFlushText();
    resetTextHistory();
    const nextVisible = !aegOriginalsAreVisible(document);
    pushHistory();
    document.aeg_show_original = nextVisible;
    const previousActiveID = grid.activeEventID;
    syncAegGridOriginalVisibility(document, grid,
      aegOriginalVisibilityProjection(document, allSegments(), nextVisible));
    if (previousActiveID !== grid.activeEventID) followActiveLine(previousActiveID, grid.activeEventID);
    syncSessionSelection(grid);
    bumpDoc();
    syncSubs();
    markDirty();
    repaint(true);
  };
  const flushTextUi = () => {
    if (textUiSyncTimer.current === null) return;
    clearTimeout(textUiSyncTimer.current);
    textUiSyncTimer.current = null;
    bumpDoc();
    repaint();
  };
  const scheduleTextUi = () => {
    if (textUiSyncTimer.current !== null) clearTimeout(textUiSyncTimer.current);
    textUiSyncTimer.current = setTimeout(flushTextUi, 80);
  };

  const openFindReplaceDialog = (mode: "find" | "replace") => {
    commitAndFlushText();
    resetTextHistory();
    const focused = globalThis.document?.activeElement;
    previousFindReplaceFocusRef.current = focused instanceof HTMLElement ? focused : null;
    setFindReplaceOptions(current => ({
      ...findReplaceWorkflow.getPreferences(),
      find: findReplaceWorkflow.getHistory("find")[0] ?? current.find,
      replace: findReplaceWorkflow.getHistory("replace")[0] ?? current.replace,
    }));
    setFindReplaceMessage("");
    setFindReplaceDialog(mode);
  };

  const closeFindReplaceDialog = () => {
    setFindReplaceDialog(null);
    queueMicrotask(() => {
      const previous = previousFindReplaceFocusRef.current;
      const target = previous?.isConnected ? previous : gridScrollRef.current;
      target?.focus();
    });
  };

  const getFindReplaceContext = (): AegFindReplaceContext => {
    const textSelection = !usingLinkedTranslationTransaction && textRef.current
      ? { start: textRef.current.selectionStart, end: textRef.current.selectionEnd }
      : { start: 0, end: 0 };
    commitAndFlushText();
    return { document, grid, textSelection, beforeEdit: () => {
      pushHistory();
    } };
  };

  const applyFindReplaceResult = (context: AegFindReplaceContext, result: AegFindReplaceResult, announce = false) => {
    const previousActiveID = grid.activeEventID;
    const selected = findReplaceWorkflow.selectResult(context, result);
    if (selected && result.textSelection) {
      pendingFindReplaceSelectionRef.current = result.textSelection;
      resetTextHistory();
      if (editingLinkedTranslation) setTranslationInsertionEventID(null);
    }

    if (result.changed) {
      const textChanges: SharedAssEvent[] = [];
      let forceSharedRowSync = false;
      for (const change of result.changedEvents) {
        const event = document.events.find(candidate => candidate.id === change.eventID);
        if (!event) continue;
        if (change.field === "text") {
          textChanges.push(event);
        } else {
          forceSharedRowSync = true;
        }
      }
      const styleChangedIDs = findReplaceStyleChangedEventIDs(result);
      syncAegTextChangesToSharedRows(textChanges);
      if (forceSharedRowSync || styleChangedIDs.size) syncAegDocumentToSharedRows(document);
      bumpDoc();
      syncSubs();
      markDirty();
    }

    if (selected) {
      syncSessionSelection(grid);
      if (previousActiveID !== grid.activeEventID) followActiveLine(previousActiveID, grid.activeEventID);
    }
    if (result.changed || selected) repaint(result.changed);
    setFindReplaceMessage(result.message);
    if (announce && !findReplaceDialogRef.current) toast(result.message);
  };

  const runFindReplaceAction = (action: AegFindReplaceAction) => {
    const context = getFindReplaceContext();
    resetTextHistory();
    try {
      const result = findReplaceWorkflow.execute(findReplaceDialog ?? "find", findReplaceOptions, context, action);
      applyFindReplaceResult(context, result);
    } catch (error) {
      const feedback = getAegFindReplaceErrorFeedback(error);
      setFindReplaceMessage(feedback.message);
      toast(feedback.message, feedback.sticky);
    }
  };

  const openShiftTimesDialog = () => {
    commitAndFlushText();
    resetTextHistory();
    const focused = globalThis.document?.activeElement;
    previousShiftTimesFocusRef.current = focused instanceof HTMLElement ? focused : null;
    setShiftTimesDialogOpen(true);
  };
  openShiftTimesDialogRef.current = openShiftTimesDialog;

  const applyShiftTimes = (options: AegShiftTimesOptions): AegShiftTimesDialogApplyResult => {
    if (docStore.get().assDocument !== document)
      return { status: "error", message: "字幕文档已变化，无法应用时间平移" };

    let linkedSegments: ReturnType<typeof allSegments>;
    let plan: ReturnType<typeof createAegShiftTimesPlan>;
    try {
      linkedSegments = allSegments();
      plan = createAegShiftTimesPlan(document, linkedSegments, grid.selectedEventIDs, options, getAegVideoFrameTimes());
      if (plan.noOp) return { status: "no-op" };
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : String(error) };
    }

    commitAndFlushText();
    resetTextHistory();
    if (docStore.get().assDocument !== document)
      return { status: "error", message: "字幕文档已变化，无法应用时间平移" };
    try {
      commitAegShiftTimesPlan(document, plan, pushHistory,
        () => setAudioTimingResetRevision(value => value + 1));
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : String(error) };
    }

    try {
      const changedEventIDs = new Set(plan.targetEventIDs);
      for (const eventID of changedEventIDs) {
        const event = document.events.find(candidate => candidate.id === eventID);
        if (event) syncBoundSegment(event, false, false, true);
      }
      syncAegDocumentToSharedRows(document);
      syncSessionSelection(grid);
      bumpDoc();
      syncSubs();
      markDirty();
      repaint(true);
    } catch (error) {
      toast(`字幕已平移，但刷新编辑器视图时出错：${error instanceof Error ? error.message : String(error)}`, true);
    }
    const saved = shiftTimesWorkflow.saveHistory(makeAegShiftHistoryEntry(docStore.get().title, options, plan));
    if (!saved) toast("字幕已平移，但无法保存平移历史", true);
    return { status: "applied" };
  };

  useLayoutEffect(() => {
    const pending = pendingFindReplaceSelectionRef.current;
    if (!pending || pending.eventID !== active?.id || editingLinkedTranslation || active.text !== draft) return;
    const textarea = textRef.current;
    if (!textarea) return;
    pendingFindReplaceSelectionRef.current = null;
    textarea.setSelectionRange(pending.start, pending.end);
  }, [active?.id, active?.text, draft, editingLinkedTranslation, gridRevision]);

  useLayoutEffect(() => {
    const pending = pendingLineEditTextSelectionRef.current;
    if (!pending || pending.eventID !== active?.id || editingLinkedTranslation || active.text !== draft) return;
    const textarea = textRef.current;
    if (!textarea) return;
    pendingLineEditTextSelectionRef.current = null;
    textarea.focus();
    textarea.setSelectionRange(pending.start, pending.end);
  }, [active?.id, active?.text, draft, editingLinkedTranslation, gridRevision]);

  const updateGridPointerDrag = (clientY: number, modifiers: AegGridPointerModifiers) => {
    const drag = gridPointerDragRef.current;
    if (!drag) return;
    drag.clientY = clientY;
    drag.modifiers = {
      ctrlKey: !!modifiers.ctrlKey, metaKey: !!modifiers.metaKey,
      shiftKey: !!modifiers.shiftKey, altKey: !!modifiers.altKey,
    };
    const rows = visibleAegGridRows(document, grid);
    const scrollTopRow = Math.floor(Math.max(0, drag.viewport.scrollTop) / AEG_GRID_ROW_HEIGHT);
    const rowIndex = aegGridDragRowIndex(clientY, drag.viewport.getBoundingClientRect().top, scrollTopRow,
      rows.length, AEG_GRID_ROW_HEIGHT);
    const eventID = rows[rowIndex]?.id ?? null;
    if (!eventID || eventID === drag.selection.lastEventID) return;
    if (extendAegGridDragSelection(document, grid, drag.selection, eventID, drag.modifiers, followActiveLine)) {
      syncSessionSelection(grid);
      repaint();
    }
  };
  updateGridPointerDragRef.current = updateGridPointerDrag;

  const autoScrollGridPointerDrag = () => {
    const drag = gridPointerDragRef.current;
    if (!drag) return;
    const rows = visibleAegGridRows(document, grid);
    const anchorIndex = rows.findIndex(row => row.id === drag.selection.anchorEventID);
    if (anchorIndex < 0 || !rows.length) return;
    const rect = drag.viewport.getBoundingClientRect();
    const scrollTopRow = Math.floor(Math.max(0, drag.viewport.scrollTop) / AEG_GRID_ROW_HEIGHT);
    const rowIndex = aegGridDragRowIndex(drag.clientY, rect.top, scrollTopRow, rows.length, AEG_GRID_ROW_HEIGHT);
    if (rowIndex < 0) return;
    const delta = aegGridDragAutoScrollDelta(rowIndex, anchorIndex, scrollTopRow, drag.viewport.clientHeight,
      AEG_GRID_ROW_HEIGHT);
    if (!delta) return;
    const maxScrollTop = Math.max(0, drag.viewport.scrollHeight - drag.viewport.clientHeight);
    const nextScrollTop = Math.min(maxScrollTop, Math.max(0, drag.viewport.scrollTop + delta));
    if (Math.abs(nextScrollTop - drag.viewport.scrollTop) <= 1) return;
    drag.viewport.scrollTop = nextScrollTop;
    readGridViewport();
    window.requestAnimationFrame(() => {
      if (gridPointerDragRef.current === drag)
        updateGridPointerDragRef.current(drag.clientY, drag.modifiers);
    });
  };
  autoScrollGridPointerDragRef.current = autoScrollGridPointerDrag;

  const finishGridPointerDrag = () => {
    const drag = gridPointerDragRef.current;
    if (!drag) return;
    gridPointerDragRef.current = null;
    if (drag.scrollTimer !== null) window.clearInterval(drag.scrollTimer);
    try {
      if (drag.viewport.hasPointerCapture(drag.selection.pointerID))
        drag.viewport.releasePointerCapture(drag.selection.pointerID);
    } catch {
      // Browsers may release capture before a blur or pointer-cancel handler runs.
    }
    const visibleRows = visibleAegGridRows(document, grid);
    const activeIndex = visibleRows.findIndex(row => row.id === grid.activeEventID);
    if (activeIndex >= 0) makeAegGridRowVisible(drag.viewport, activeIndex, visibleRows.length);
    readGridViewport();
  };
  finishGridPointerDragRef.current = finishGridPointerDrag;

  useEffect(() => {
    const finishOnBlur = () => finishGridPointerDragRef.current();
    window.addEventListener("blur", finishOnBlur);
    return () => {
      window.removeEventListener("blur", finishOnBlur);
      finishGridPointerDragRef.current();
    };
  }, []);

  useEffect(() => () => {
    if (textUiSyncTimer.current === null) return;
    clearTimeout(textUiSyncTimer.current);
    textUiSyncTimer.current = null;
    bumpDoc();
  }, []);

  // 撤销/重做会替换权威文档；即使活动行 ID 不变，也要开启下一笔文字历史。
  useEffect(() => {
    setTranslationInsertionEventID(null);
    setDraft(active?.text ?? "");
    resetTextHistory();
  }, [active?.id, document]);
  useEffect(() => { if (!composingText.current) setDraft(activeEditText); }, [active?.id, activeEditText, editingLinkedTranslation]);
  useLayoutEffect(() => {
    if (translationInsertionActive) textRef.current?.focus();
  }, [translationInsertionActive]);
  useLayoutEffect(() => {
    const viewport = gridScrollRef.current;
    if (!viewport || activeRowIndex < 0 || gridPointerDragRef.current) return;
    if (makeAegGridRowVisible(viewport, activeRowIndex, rows.length)) readGridViewport();
  }, [active?.id, activeRowIndex, rows.length, gridViewport.height]);

  const persist = (event: SharedAssEvent, dataChanged = false) => {
    syncBoundSegment(event);
    bumpDoc();
    syncSubs();
    markDirty();
    repaint(dataChanged);
  };
  const persistAudioTiming = (events: SharedAssEvent[], pairedTimeSyncEventIDs: ReadonlySet<string>) => {
    const timeTargets = new Set([...pairedTimeSyncEventIDs, ...events.map(event => event.id)]);
    const pairedEvents = syncAegBilingualTimePairs(document, bilingualSegments,
      [...timeTargets], active?.id ?? null);
    const changed = [...new Map([...events, ...pairedEvents].map(event => [event.id, event])).values()];
    syncAegAudioTimingToSharedRows(changed);
    bumpDoc();
    syncSubs();
    markDirty();
    repaint();
  };
  const commitKaraokeText = (
    eventID: string,
    text: string,
    options?: { historyAlreadyRecorded?: boolean },
  ): boolean => {
    const result = commitAegKaraokeText(document, eventID, active?.id ?? null,
      !!active && grid.activeEventID === active.id && !translationInsertionActive, text,
      options?.historyAlreadyRecorded ? () => {} : pushHistory);
    if (!result.ok) return false;
    if (!result.changes.length) return true;
    syncAegTextChangesToSharedRows(result.changes, { clearLowConfidence: false, timeChanged: false });
    setDraft(text);
    syncSubsSoon();
    markDirty();
    scheduleTextUi();
    return true;
  };

  const beginGridPointerSelection = (pointer: ReactPointerEvent<HTMLDivElement>) => {
    const eventID = aegGridEventIDFromTarget(pointer.target);
    lastPointerRowID.current = eventID;
    pendingPointerFollowRef.current = null;
    suppressDoubleClickSeekRef.current = null;
    if (!eventID || pointer.button !== 0 || !pointer.isPrimary || gridPointerDragRef.current) return;
    const viewport = pointer.currentTarget;
    commitAndFlushText();
    const selection = beginAegGridDragSelection(document, grid, eventID, pointer.pointerId, pointer, followActiveLine);
    if (!selection) return;
    pendingPointerFollowRef.current = { eventID, followed: selection.activeLineFollowed };
    const drag: AegGridPointerDragSession = {
      selection, viewport, startClientX: pointer.clientX, startClientY: pointer.clientY,
      clientY: pointer.clientY, hasMoved: false,
      modifiers: pointer, scrollTimer: null,
    };
    gridPointerDragRef.current = drag;
    viewport.focus({ preventScroll: true });
    let captured = false;
    try {
      viewport.setPointerCapture(pointer.pointerId);
      captured = true;
    } catch {
      gridPointerDragRef.current = null;
    }
    syncSessionSelection(grid);
    repaint();
    if (captured && gridPointerDragRef.current === drag)
      drag.scrollTimer = window.setInterval(() => autoScrollGridPointerDragRef.current(),
        AEG_GRID_DRAG_AUTO_SCROLL_INTERVAL_MS);
  };

  const finishGridPointerSelection = (pointerID: number) => {
    const drag = gridPointerDragRef.current;
    if (drag?.selection.pointerID === pointerID) finishGridPointerDragRef.current();
  };

  const handleGridClick = (mouse: React.MouseEvent<HTMLDivElement>) => {
    const clickedEventID = aegGridEventIDFromTarget(mouse.target);
    const pending = pendingPointerFollowRef.current;
    pendingPointerFollowRef.current = null;
    const current = pending && (!clickedEventID || pending.eventID === clickedEventID) ? pending : null;
    if (mouse.detail === 1) {
      suppressDoubleClickSeekRef.current = null;
      lastPointerClickFollowRef.current = current;
      return;
    }
    if (mouse.detail >= 2) {
      const eventID = clickedEventID ?? current?.eventID ?? null;
      suppressDoubleClickSeekRef.current = aegDoubleClickSeekSuppressionForClick(
        mouse.detail, lastPointerClickFollowRef.current, current, eventID,
      );
      lastPointerClickFollowRef.current = current;
    }
  };

  const handleGridDoubleClick = (mouse: React.MouseEvent<HTMLDivElement>) => {
    const eventID = aegGridEventIDFromTarget(mouse.target) ?? lastPointerRowID.current;
    const event = eventID ? document.events.find(item => item.id === eventID) : null;
    if (!event) return;
    const suppressVideoSeek = suppressDoubleClickSeekRef.current === event.id;
    suppressDoubleClickSeekRef.current = null;
    handleAegGridRowDoubleClick(document, grid, event.id, mouse, {
      beforeActivate: commitAndFlushText,
      syncSelection: syncSessionSelection,
      scrollAudioToActiveLine: () => setActiveLineFollowRequest(value => value + 1),
      seekVideoToEventStart: selectedEvent => {
        if (!suppressVideoSeek) seekAegEventStart(selectedEvent);
      },
      repaint: () => repaint(),
    });
  };

  const chooseAudioEvent = (event: SharedAssEvent) => {
    commitAndFlushText();
    const previousActiveID = grid.activeEventID;
    selectAegGridRow(document, grid, event.id);
    if (previousActiveID !== grid.activeEventID) followActiveLine(previousActiveID, grid.activeEventID);
    syncSessionSelection(grid);
    repaint();
  };

  const writeText = (next: string, options: { createEmptyTranslation?: boolean } = {}) => {
    if (!active) return;
    if (usingLinkedTranslationTransaction) {
      const segment = linkedSegment;
      if (!segment) { setDraft(next); return; }
      if (translationInsertionActive && !next.trim() && !options.createEmptyTranslation) { setDraft(next); return; }
      const currentTranslation = segment.ass_event_ids?.zh
        ? document.events.find(event => event.id === segment.ass_event_ids?.zh) ?? null
        : null;
      if (!options.createEmptyTranslation
        && segment.zh === next && (next ? currentTranslation?.text === next : !currentTranslation)) {
        setDraft(next);
        return;
      }
      const candidateDocument = structuredClone(document);
      const candidateSegment = { ...segment, ass_event_ids: segment.ass_event_ids ? { ...segment.ass_event_ids } : undefined };
      const candidateResult = writeAegGridLinkedTranslationText(candidateDocument, candidateSegment, next,
        linkedTranslationStyle, options);
      if (candidateResult.error) { toast(candidateResult.error); setDraft(next); return; }
      setDraft(next);
      textHistory.current.recordEdit(pushHistory);
      const result = writeAegGridLinkedTranslationText(document, segment, next, linkedTranslationStyle, options);
      if (result.error) { toast(result.error); return; }
      if (!result.changed) return;
      if (result.eventID) {
        const event = document.events.find(candidate => candidate.id === result.eventID);
        if (event) syncBoundSegment(event);
      }
      if (result.created && result.eventID) {
        selectAegGridRow(document, grid, result.eventID, { forceAnchor: true });
        syncAegDocumentToSharedRows(document);
        syncSessionSelection(grid);
      }
      if (result.created || result.removedEventID) {
        bumpDoc();
        syncSubs();
        markDirty();
        repaint(true);
      } else {
        syncSubsSoon();
        markDirty();
        scheduleTextUi();
      }
      return;
    }
    const ids = grid.selectedEventIDs.has(active.id) ? [...grid.selectedEventIDs] : [active.id];
    if (!document.events.some(event => ids.includes(event.id) && event.text !== next)) return;
    const candidateDocument = structuredClone(document);
    applyAegEventTextEdit(candidateDocument, ids, next);
    setDraft(next);
    textHistory.current.recordEdit(pushHistory);
    const changed = applyAegEventTextEdit(document, ids, next);
    syncAegTextChangesToSharedRows(changed);
    syncSubsSoon();
    markDirty();
    scheduleTextUi();
  };

  const showTextContext = (event: React.MouseEvent<HTMLTextAreaElement>) => {
    event.preventDefault();
    const input = event.currentTarget;
    const range = { start: input.selectionStart, end: input.selectionEnd, text: input.value };
    const point = { clientX: event.clientX, clientY: event.clientY };
    void refreshSystemClipboardTextAvailability().then(() => {
      const focusReturnTarget = input;
      const item = (label: string, onClick: () => void,
        options: { disabled?: boolean; focusOnOpen?: boolean } = {}): CtxItem => ({
        label, onClick, focusReturnTarget, ...options,
      });
      const splitAtContextCaret = (command: AegCommandID) => {
        textSplitCaretRef.current = range.start;
        if (!executeAegCommand(command)) textSplitCaretRef.current = null;
      };
      const items: CtxItem[] = [
        item("撤销", () => { executeAegCommand("edit/undo"); }, {
          focusOnOpen: true, disabled: !aegCommandState("edit/undo").enabled,
        }),
        item("重做", () => { executeAegCommand("edit/redo"); }, { disabled: !aegCommandState("edit/redo").enabled }),
        "-",
        item("剪切", () => {
          const selected = range.text.slice(range.start, range.end);
          if (!selected || !navigator.clipboard?.writeText) return;
          void navigator.clipboard.writeText(selected).then(() => {
            setSystemClipboardTextAvailable(true);
            const latest = textRef.current?.value ?? range.text;
            writeText(latest.slice(0, range.start) + latest.slice(range.end));
            queueMicrotask(() => textRef.current?.setSelectionRange(range.start, range.start));
          }).catch(() => toast("无法写入系统剪贴板；未执行剪切"));
        }, { disabled: range.start === range.end || !canWriteSystemClipboard() }),
        item("复制", () => {
          const selected = range.text.slice(range.start, range.end);
          if (!selected || !navigator.clipboard?.writeText) return;
          void navigator.clipboard.writeText(selected).then(() => setSystemClipboardTextAvailable(true))
            .catch(() => toast("无法写入系统剪贴板"));
        }, { disabled: range.start === range.end || !canWriteSystemClipboard() }),
        item("粘贴", () => {
          const clipboard = navigator.clipboard;
          if (!clipboard?.readText) return;
          void clipboard.readText().then(value => {
            const latest = textRef.current?.value ?? range.text;
            const pasted = normalizeAegTextPaste(value);
            const next = latest.slice(0, range.start) + pasted + latest.slice(range.end);
            setSystemClipboardTextAvailable(pasted.length > 0);
            writeText(next);
            const caret = range.start + pasted.length;
            queueMicrotask(() => textRef.current?.setSelectionRange(caret, caret));
          }).catch(() => toast("无法读取系统剪贴板"));
        }, { disabled: !canReadSystemClipboard() }),
        item("删除", () => {
          const latest = textRef.current?.value ?? range.text;
          writeText(latest.slice(0, range.start) + latest.slice(range.end));
          queueMicrotask(() => textRef.current?.setSelectionRange(range.start, range.start));
        }, { disabled: range.start === range.end }),
        "-",
        item("全选", () => {
          const textarea = textRef.current;
          if (!textarea) return;
          textarea.focus();
          textarea.setSelectionRange(0, textarea.value.length);
        }),
        "-",
        item("在光标处拆分（保留时间）", () => splitAtContextCaret("edit/line/split/preserve"), {
          disabled: usingLinkedTranslationTransaction || !aegCommandState("edit/line/split/preserve").enabled,
        }),
        item("在光标处拆分（估算时间）", () => splitAtContextCaret("edit/line/split/estimate"), {
          disabled: usingLinkedTranslationTransaction || !aegCommandState("edit/line/split/estimate").enabled,
        }),
        item("在光标处拆分（按视频帧）", () => splitAtContextCaret("edit/line/split/video"), {
          disabled: usingLinkedTranslationTransaction || !aegCommandState("edit/line/split/video").enabled,
        }),
      ];
      showCtx({ ...point, preventDefault() {} }, items, null, "start");
    });
  };

  const commit = () => { if (draft !== activeEditText) writeText(draft); };
  const cancelTranslationInsertion = (returnFocus = true) => {
    setTranslationInsertionEventID(null);
    setDraft(active?.text ?? "");
    resetTextHistory();
    repaint();
    if (returnFocus) queueMicrotask(() => textRef.current?.focus());
  };
  const beginTranslationInsertion = () => {
    if (!active || !canInsertTranslation) return;
    commit();
    flushTextUi();
    resetTextHistory();
    setTranslationInsertionEventID(active.id);
    setDraft("");
    repaint();
  };
  commitRef.current = commit;
  flushTextUiRef.current = flushTextUi;

  const advanceNextOrCreate = (returnFocusToText = false, options: {
    afterEventID?: string;
    nextEventID?: string | null;
    historyRecorded?: boolean;
    focusAfterCreate?: boolean;
  } = {}) => {
    const afterEventID = options.afterEventID ?? active?.id;
    const afterEvent = afterEventID ? document.events.find(event => event.id === afterEventID) : null;
    if (!afterEvent) return;
    const visible = visibleAegGridRows(document, grid);
    const next = options.nextEventID !== undefined
      ? options.nextEventID ? visible.find(event => event.id === options.nextEventID) : undefined
      : visible[visible.findIndex(event => event.id === afterEvent.id) + 1];
    if (next) {
      const previousActiveID = grid.activeEventID;
      selectAegGridRow(document, grid, next.id);
      if (previousActiveID !== grid.activeEventID) followActiveLine(previousActiveID, grid.activeEventID);
      syncSessionSelection(grid);
      repaint();
      if (returnFocusToText) queueMicrotask(() => textRef.current?.focus());
      return;
    }
    if (!options.historyRecorded) pushHistory();
    const created = createAegNextEvent(document, afterEvent);
    const previousActiveID = grid.activeEventID;
    selectAegGridRow(document, grid, created.id);
    if (previousActiveID !== grid.activeEventID) followActiveLine(previousActiveID, grid.activeEventID);
    syncAegDocumentToSharedRows(document, [created.id], afterEvent.id);
    syncSessionSelection(grid);
    bumpDoc();
    syncSubs();
    markDirty();
    repaint(true);
    if (options.focusAfterCreate) queueMicrotask(() => textRef.current?.focus());
  };
  const confirmEmptyTranslationInsertion = () => {
    if (!active || !translationInsertionActive || !linkedSegment || !canInsertTranslation) return;
    const rowsBeforeInsertion = visibleAegGridRows(document, grid);
    const activeIndex = rowsBeforeInsertion.findIndex(event => event.id === active.id);
    const nextEventID = rowsBeforeInsertion[activeIndex + 1]?.id ?? null;
    if (!audioTimingCommitRef.current()) return;

    writeText("", { createEmptyTranslation: true });
    const translationEventID = linkedSegment.ass_event_ids?.zh;
    if (!translationEventID) return;
    advanceNextOrCreate(true, {
      afterEventID: translationEventID,
      nextEventID,
      historyRecorded: true,
      focusAfterCreate: true,
    });
  };
  const nextOrCreate = () => {
    if (!active) return;
    if (translationInsertionActive && !draft.trim()) {
      confirmEmptyTranslationInsertion();
      return;
    }
    commit();
    // grid/line/next/create commits timing before navigation, independent of Audio/Next Line on Commit.
    if (!audioTimingCommitRef.current()) return;
    advanceNextOrCreate(true);
  };

  const editEventField = (field: AegEventField, value: string): boolean => {
    if (!active) return false;
    const isTimeField = field === "start" || field === "end" || field === "duration";
    const selectedIDs = aegEventFieldTargets(document, active.id, grid.selectedEventIDs);
    const ids = isTimeField
      ? aegEventTimeFieldTargets(document, bilingualSegments, selectedIDs) : selectedIDs;
    try {
      const timeEdit = isTimeField
        ? prepareAegTimeEdit(document, ids, active.id, field, docStore.get().version, timeSelection)
        : undefined;
      // 文档命令会先检查全部选中行和数值，再产生唯一一次历史快照。
      const probe = structuredClone(document);
      const probeBaseline = timeEdit && new Map([...timeEdit.baseline].map(([id, times]) => [id, { ...times }]));
      applyAegEventFieldEdit(probe, ids, field, value, probeBaseline);
      if (isTimeField) syncAegBilingualTimePairs(probe, bilingualSegments, selectedIDs, active.id, probeBaseline);
      if (!timeEdit || timeEdit.recordHistory) pushHistory();
      const changed = applyAegEventFieldEdit(document, ids, field, value, timeEdit?.baseline);
      if (isTimeField) changed.push(...syncAegBilingualTimePairs(document, bilingualSegments, selectedIDs, active.id, timeEdit?.baseline));
      if (isTimeField) for (const event of new Map(changed.map(event => [event.id, event])).values()) syncBoundSegment(event, false);
      if (["style", "name", "effect", "comment", "start", "end", "duration"].includes(field)) {
        syncAegDocumentToSharedRows(document);
        syncSessionSelection(grid);
      }
      bumpDoc();
      if (timeEdit) completeAegTimeEdit(document, ids, field as "start" | "end" | "duration", docStore.get().version);
      syncSubs();
      markDirty();
      repaint(true);
      return true;
    } catch (error) {
      toast(error instanceof Error ? error.message : "事件字段无效");
      return false;
    }
  };

  const nextOrCreateRef = useRef(nextOrCreate);
  nextOrCreateRef.current = nextOrCreate;

  const toggleStyle = (tag: AegStyleTag) => {
    if (!active || usingLinkedTranslationTransaction) return;
    commit();
    flushTextUi();
    resetTextHistory();
    const input = textRef.current;
    const selection = { start: input?.selectionStart ?? draft.length, end: input?.selectionEnd ?? draft.length };
    const ids = grid.selectedEventIDs.has(active.id) ? [...grid.selectedEventIDs] : [active.id];
    try {
      const { activeSelection } = executeAegStyleToggleCommand(document, ids, active.id, selection, tag);
      syncSessionSelection(grid);
      setDraft(active.text);
      repaint();
      queueMicrotask(() => {
        input?.focus();
        input?.setSelectionRange(activeSelection.start, activeSelection.end);
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : "格式切换失败");
    }
  };
  const toggleStyleRef = useRef(toggleStyle);
  toggleStyleRef.current = toggleStyle;

  const copy = () => {
    const clipboard = captureAegGridClipboard(document, grid);
    if (clipboard.events.length) void writeAegGridClipboard(clipboard);
  };
  const deleteSelectedRows = (requestedEventIDs: ReadonlySet<string> = grid.selectedEventIDs): boolean => {
    const existingEventIDs = new Set([...requestedEventIDs].filter(eventID => document.eventOrder.includes(eventID)));
    if (!existingEventIDs.size) return false;
    const planDelete = () => {
      const current = docStore.get();
      const candidateDocument = structuredClone(document);
      const candidateGrid = structuredClone(grid);
      const projection = structuredClone({ segs: current.segs, tracks: current.tracks });
      const result = runAegGridBilingualDelete(candidateDocument, candidateGrid, existingEventIDs, projection, () => {});
      return result;
    };
    let plan = planDelete();
    if (!plan.changed) return false;
    commitAndFlushText();
    plan = planDelete();
    if (!plan.changed) return false;
    const previousActiveID = grid.activeEventID;
    const result = runAegGridBilingualDelete(document, grid, existingEventIDs, docStore.get(), pushHistory);
    if (!result.changed) return false;
    docStore.set({ segs: result.segs, tracks: result.tracks });
    syncAegDocumentToSharedRows(document, result.insertedEventID ? [result.insertedEventID] : []);
    syncSessionSelection(grid);
    if (previousActiveID !== grid.activeEventID) followActiveLine(previousActiveID, grid.activeEventID);
    bumpDoc();
    syncSubs();
    markDirty();
    repaint(true);
    gridScrollRef.current?.focus();
    return true;
  };
  const hasSelectedRows = () => document.eventOrder.some(eventID => grid.selectedEventIDs.has(eventID));
  const cut = async () => {
    const clipboard = captureAegGridClipboard(document, grid);
    if (!clipboard.events.length) return;
    await runAegGridCut(clipboard, value => writeAegGridClipboard(value, true), deleteSelectedRows);
  };
  const toggleComments = () => {
    if (!grid.selectedEventIDs.size) return;
    const fallback = document.events.find(event => event.id === grid.activeEventID)
      ?? document.events.find(event => event.id === document.eventOrder[0]);
    if (!fallback) return;
    pushHistory();
    toggleAegGridComments(document, grid);
    syncAegDocumentToSharedRows(document);
    persist(fallback);
  };
  const paste = async () => {
    try {
      const clipboard = await readAegGridClipboard();
      if (!grid.activeEventID || !document.eventOrder.includes(grid.activeEventID))
        throw new Error("没有活动字幕行，无法粘贴字幕行");
      const previousActiveID = grid.activeEventID;
      const planPaste = () => {
        const candidateDocument = structuredClone(document);
        const candidateGrid = structuredClone(grid);
        const inserted = pasteAegGridRows(candidateDocument, candidateGrid, clipboard.text, clipboard.richText);
        return { inserted };
      };
      let plan = planPaste();
      if (!plan.inserted.length) return;
      commitAndFlushText();
      plan = planPaste();
      if (!plan.inserted.length) return;
      pushHistory();
      const inserted = pasteAegGridRows(document, grid, clipboard.text, clipboard.richText);
      if (!inserted.length) return;
      syncAegDocumentToSharedRows(document, inserted.map(event => event.id), previousActiveID);
      syncSessionSelection(grid);
      if (previousActiveID !== grid.activeEventID) followActiveLine(previousActiveID, grid.activeEventID);
      bumpDoc();
      syncSubs();
      markDirty();
      repaint(true);
      gridScrollRef.current?.focus();
    } catch (error) {
      toast(error instanceof Error ? error.message : "无法读取系统剪贴板");
    }
  };
  const beginPasteOver = () => {
    setPasteOverDialogOpen(true);
  };
  const confirmPasteOver = async (options: boolean[]) => {
    saveAegPasteOverOptions(options);
    try {
      const clipboard = await readAegGridClipboard();
      const planPasteOver = () => {
        const candidateDocument = structuredClone(document);
        const candidateGrid = structuredClone(grid);
        const result = applyAegGridPasteOver(candidateDocument, candidateGrid, clipboard.text, options,
          clipboard.richText, () => {});
        return result;
      };
      let plan = planPasteOver();
      if (!plan.changed) { setPasteOverDialogOpen(false); return; }
      commitAndFlushText();
      plan = planPasteOver();
      if (!plan.changed) { setPasteOverDialogOpen(false); return; }
      const result = applyAegGridPasteOverToSession(document, grid, clipboard.text, options,
        clipboard.richText, () => {
          pushHistory();
        });
      setPasteOverDialogOpen(false);
      if (!result.changed) return;
      syncSessionSelection(grid);
      bumpDoc();
      syncSubs();
      markDirty();
      repaint(true);
      gridScrollRef.current?.focus();
    } catch (error) {
      setPasteOverDialogOpen(false);
      toast(error instanceof Error ? error.message : "选择性粘贴失败");
    }
  };
  const positionVideo = (point: { x: number; y: number; displayWidth: number; displayHeight: number }) => {
    const activeEventID = grid.activeEventID;
    if (!activeEventID || !active || active.id !== activeEventID || active.kind === "Comment" || !videoSize()) return;
    const frameTimes = getAegVideoFrameTimes();
    if (!frameTimes) return;
    const isVisibleAtCurrentFrame = (event: SharedAssEvent) => aegCrossEventVisibleAtFrame(frameTimes,
      aegEventStartTime(event), parseAegAssTime(event.fields.end),
      getPresentedAegVideoFrameTime());
    if (!isVisibleAtCurrentFrame(active)) return;
    commitAndFlushText();
    const event = document.events.find(candidate => candidate.id === activeEventID);
    if (!event || event.kind === "Comment" || !isVisibleAtCurrentFrame(event)) return;
    const playRes = aegPlayResFromScriptInfo(sharedAssScriptInfoText(document));
    const scriptPoint = aegVideoPointToPlayRes(point, { width: point.displayWidth, height: point.displayHeight }, playRes);
    const updated = setAegVideoPosition(document, event.id, scriptPoint, {
      playRes,
      displayWidth: point.displayWidth,
      beforeCommit: pushHistory,
    });
    if (!updated) return;
    persist(updated);
  };
  const cycleTagDisplay = () => {
    cycleAegGridTagDisplayMode(grid);
    repaint();
  };
  const showColumns = (mouse: { preventDefault(): void; clientX: number; clientY: number }) => {
    const items = AEG_GRID_COLUMNS.filter(column => column.canHide).map(column => ({
      label: `${grid.visibleColumns.has(column.key) ? "✓ " : ""}${column.description}`,
      onClick: () => { setAegGridColumnVisible(grid, column.key, !grid.visibleColumns.has(column.key)); repaint(); },
    }));
    showCtx(mouse, items);
  };
  const showGridContext = (
    mouse: { preventDefault(): void; clientX: number; clientY: number },
    target: EventTarget | null,
    focusReturnTarget?: HTMLElement,
  ) => {
    mouse.preventDefault();
    const point = { clientX: mouse.clientX, clientY: mouse.clientY };
    if (aegGridContextMenuKind(target) === "columns") {
      showColumns({ ...point, preventDefault() {} });
      return;
    }
    const viewport = gridScrollRef.current;
    const gridDocument = viewport?.ownerDocument ?? window.document;
    const activeRow = viewport && grid.activeEventID
      ? [...viewport.querySelectorAll<HTMLElement>("[data-event-id]")]
        .find(row => row.dataset.eventId === grid.activeEventID)
      : undefined;
    const anchor = focusReturnTarget ? activeRow ?? viewport ?? undefined : undefined;
    const returnTarget = focusReturnTarget ?? (gridDocument.activeElement instanceof HTMLElement
      && gridDocument.activeElement !== gridDocument.body ? gridDocument.activeElement : viewport ?? undefined);
    void refreshSystemClipboardTextAvailability().then(() => {
      const items = aegGridContextMenuItems(aegShortcutStore.get().shortcuts);
      const menuItems = returnTarget ? focusAegGridContextMenuItems(items, returnTarget) : items;
      showCtx({ ...point, preventDefault() {} }, menuItems, anchor, focusReturnTarget ? "start" : "end");
    });
  };

  const runAutomationMacro = async (script: AutomationScript, macro: AutomationMacro) => {
    commitAndFlushText();
    const before = docStore.get();
    const sourceDocument = before.assDocument;
    if (!sourceDocument) return;
    const sourceVersion = before.version;
    const macroInput = automationInput(sourceDocument, grid);
    try {
      const result = await automationAPI.runMacro(script.path, macro.name, macroInput);
      const latest = docStore.get();
      if (latest.version !== sourceVersion || latest.assDocument !== sourceDocument) {
        toast("自动化宏运行期间字幕文档已变化；未应用宏结果", false, null, 5000);
        return;
      }
      const outputValue: unknown = JSON.parse(result.outputJson);
      const output = parseAutomationOutput(outputValue);
      const applied = applyAutomationMacroOutput(
        sourceDocument, output, latest, script, automationStore.get().directories.autoload, macroInput.videoSize ?? null,
      );
      const changed = automationOutputChangesDocument(sourceDocument, latest, applied);
      if (changed) {
        pushHistory();
        docStore.set({ assDocument: applied.document, segs: applied.segs, tracks: applied.tracks });
        bumpDoc();
        syncSubs();
        markDirty();
      }
      grid.selectedEventIDs = new Set(applied.selectedIDs);
      const previousActiveID = grid.activeEventID;
      grid.activeEventID = applied.activeID;
      if (previousActiveID !== grid.activeEventID) followActiveLine(previousActiveID, grid.activeEventID, applied.document);
      syncSessionSelection(grid);
      repaint(true);
    } catch (error) {
      const notice = automationMacroFailureNotice(error);
      if (notice.kind === "failure") toast(notice.message, notice.sticky, undefined, notice.durationMs);
    }
  };

  // `grid_context` 的基本编辑命令沿用上游 ID；Comment 是上游编辑框状态的本地批量入口。
  // 工具栏和右键只引用 ID，实际行为在这里随当前共享字幕文档注册并在卸载时撤销。
  useEffect(() => {
    let previousActiveForGridCommand: string | null = null;
    const dispose = [
      registerAegCommandHandler("tool/style/manager", {
        execute: () => {
          const activeStyle = document.events.find(event => event.id === grid.activeEventID)?.fields.style ?? "";
          modalStore.set({ styleManagerOpen: true, styleManagerActiveStyle: activeStyle,
            styleManagerActiveEventID: grid.activeEventID ?? "", styleManagerDirectEdit: false });
        },
        enabled: () => !!docStore.get().assDocument,
      }),
      registerAegGridSelectAllCommand(document, grid, {
        register: (id, handler) => registerAegCommandHandler(id, handler),
        afterSelectionChange: () => { syncSessionSelection(grid); repaint(); },
      }),
      registerAegCommandHandler("edit/line/cut", { execute: () => void cut(), enabled: () => hasSelectedRows() && canWriteSystemClipboard() }),
      registerAegCommandHandler("edit/line/copy", { execute: copy, enabled: () => hasSelectedRows() && canWriteSystemClipboard() }),
      registerAegCommandHandler("edit/line/paste", {
        execute: () => void paste(), enabled: () => !!grid.activeEventID && document.eventOrder.includes(grid.activeEventID) && canReadSystemClipboard(),
      }),
      registerAegCommandHandler("edit/line/paste/over", {
        execute: () => void beginPasteOver(), enabled: () => hasSelectedRows() && canReadSystemClipboard(),
      }),
      registerAegCommandHandler("edit/line/delete", { execute: () => { deleteSelectedRows(); }, enabled: () => hasSelectedRows() }),
      registerAegCommandHandler("grid/comment/toggle", {
        execute: toggleComments,
        enabled: () => grid.selectedEventIDs.size > 0,
        checked: () => [...grid.selectedEventIDs].length > 0 && document.events
          .filter(event => grid.selectedEventIDs.has(event.id)).every(event => event.kind === "Comment"),
      }),
      registerAegCommandHandler("grid/generated/show", {
        execute: () => { grid.showGenerated = !grid.showGenerated; repaint(); },
        checked: () => grid.showGenerated,
      }),
      ...(["show", "simplify", "hide"] as const).map(mode => registerAegCommandHandler(`grid/tags/${mode}`, {
        execute: () => { setAegGridTagDisplayMode(grid, mode); repaint(); },
        checked: () => grid.tagDisplayMode === mode,
      })),
      registerAegCommandHandler("grid/tag/cycle_hiding", { execute: cycleTagDisplay }),
      registerAegCommandHandler("grid/line/next/create", {
        execute: () => nextOrCreateRef.current(), enabled: () => !!grid.activeEventID && !usingLinkedTranslationTransaction,
      }),
      registerAegCommandHandler("video/opt/autoscroll", {
        execute: () => setAegVideoOptions({
          ...aegVideoOptionsStore.get(),
          subtitleSyncEnabled: !aegVideoOptionsStore.get().subtitleSyncEnabled,
        }),
        checked: () => aegVideoOptionsStore.get().subtitleSyncEnabled,
      }),
      ...registerAegFindReplaceCommands(findReplaceWorkflow, {
        register: (id, handler) => registerAegCommandHandler(id, handler),
        open: openFindReplaceDialog,
        getContext: getFindReplaceContext,
        afterAction: result => applyFindReplaceResult(getFindReplaceContext(), result, true),
        stopVideo: () => { executeAegCommand("video/stop"); },
      }),
      registerAegShiftTimesCommand(
        (id, handler) => registerAegCommandHandler(id, handler),
        () => openShiftTimesDialogRef.current(),
        () => !!docStore.get().assDocument,
      ),
      ...registerAegGridDocumentCommands(document, grid, {
        register: (id, handler) => registerAegCommandHandler(id, handler),
        getVideoFrameTime: getPresentedAegVideoFrameTime,
        getVideoFrameBounds: () => {
          if (!aegCommandState("video/play/line").enabled) return null;
          const frameTimes = getAegVideoFrameTimes();
          if (!frameTimes) return null;
          const currentView = viewStore.get();
          return aegCurrentVideoFrameBounds(frameTimes, getPresentedAegVideoFrameTime(), playStore.get().t,
            currentView.duration, { start: currentView.t0, end: currentView.t1 });
        },
        beforeCommit: () => {
          previousActiveForGridCommand = grid.activeEventID;
          commitAndFlushText();
          pushHistory();
        },
        afterCommit: result => {
          syncAegDocumentToSharedRows(document,
            result.insertedEventID ? [result.insertedEventID] : [], previousActiveForGridCommand ?? undefined);
          syncSessionSelection(grid);
          if (previousActiveForGridCommand !== grid.activeEventID)
            followActiveLine(previousActiveForGridCommand, grid.activeEventID);
          previousActiveForGridCommand = null;
          bumpDoc();
          syncSubs();
          markDirty();
          repaint(true);
        },
      }),
      ...registerAegLineEditCommands(document, grid, {
        register: (id, handler) => registerAegCommandHandler(id, handler),
        getSegmentArrays: () => {
          const current = docStore.get();
          return [current.segs, ...current.tracks.map(track => track.segs)];
        },
        getCaret: () => {
          const saved = textSplitCaretRef.current;
          textSplitCaretRef.current = null;
          return saved ?? textRef.current?.selectionStart ?? null;
        },
        getVideo: () => {
          if (!aegCommandState("video/play/line").enabled) return null;
          const frameTimes = getAegVideoFrameTimes();
          if (!frameTimes) return null;
          const currentView = viewStore.get();
          const editingRange = { start: currentView.t0, end: currentView.t1 };
          const current = aegCurrentVideoFrameBounds(frameTimes, getPresentedAegVideoFrameTime(), playStore.get().t,
            currentView.duration, editingRange);
          return current ? { current, frameTimes, mediaDuration: currentView.duration, editingRange } : null;
        },
        prepare: () => {
          previousActiveForGridCommand = grid.activeEventID;
          commitAndFlushText();
        },
        beforeCommit: () => {
          const current = docStore.get();
          if (current.assDocument !== document) return false;
          pushHistory();
          return true;
        },
        afterCommit: (result: AegLineEditResult) => {
          for (const eventID of result.changedEventIDs) {
            const event = document.events.find(candidate => candidate.id === eventID);
            if (event) syncBoundSegment(event, false, false, true);
          }
          if (result.textSelection && grid.activeEventID)
            pendingLineEditTextSelectionRef.current = { eventID: grid.activeEventID, ...result.textSelection };
          syncAegDocumentToSharedRows(document, result.insertedEventIDs,
            previousActiveForGridCommand ?? undefined);
          syncSessionSelection(grid);
          if (previousActiveForGridCommand !== grid.activeEventID)
            followActiveLine(previousActiveForGridCommand, grid.activeEventID);
          previousActiveForGridCommand = null;
          bumpDoc();
          syncSubs();
          markDirty();
          repaint(true);
        },
      }),
      ...registerAegStyleToggleCommands(tag => toggleStyleRef.current(tag), () => !!grid.activeEventID && !usingLinkedTranslationTransaction),
    ];
    return () => dispose.forEach(stop => stop());
  }, [document, grid, usingLinkedTranslationTransaction]);

  useEffect(() => {
    const dispose = registerAutomationMacroCommands(
      automationScripts,
      () => !!docStore.get().assDocument,
      (script, macro) => { void runAutomationMacro(script, macro); },
    );
    return () => dispose.forEach(stop => stop());
  }, [automationScripts, document, grid]);

  // Text 输入会更新本地 draft；字幕表只在合并后的 UI 刷新或选择变化时重算行。
  const gridBody = useMemo(() => {
    const spacer = (key: string, height: number) => height > 0 ? <tr key={key} className="aeg-grid-spacer" aria-hidden="true">
      <td colSpan={gridColumns.length} style={{ height, padding: 0, border: 0 }} />
    </tr> : null;
    return <>
      {spacer("top-spacer", viewportRows.topSpacerHeight)}
      {viewportRows.rows.map((event, offset) => {
        const index = viewportRows.start + offset;
        const values = aegGridRowValues(event, index + 1, grid, characterOptions);
        const rowState = aegGridRowState(document, grid, event, playhead, active, characterOptions);
        return <tr key={event.id} data-event-id={event.id} aria-rowindex={index + 2} aria-selected={rowState.selected}
          className={`row-background-${rowState.background} row-foreground-${rowState.foreground}${rowState.active ? " active" : ""}${rowState.comment ? " comment" : ""}`}>
          {gridColumns.map(column => <td key={column.key} data-column={column.key}
            title={column.key === "number" && rowState.comment ? "注释" : undefined}
            className={(column.key === "text" ? "aeg-grid-text " : "") + (column.key === "cps" ? `cps-${rowState.cpsTone}` : "")}>
            {values[column.key]}
          </td>)}
        </tr>;
      })}
      {spacer("bottom-spacer", viewportRows.bottomSpacerHeight)}
      {spacer("scroll-end-padding", viewportRows.scrollEndPaddingHeight)}
    </>;
  }, [document, grid, gridColumns, gridRevision, playhead, viewportRows, active]);

  const textInput = <AegAssTextInput id="aeg-output" textareaRef={textRef} value={draft} disabled={!active}
    placeholder={translationInsertionActive ? "留空按 Enter 创建空译文，Esc 取消" : undefined}
    aria-label={editingLinkedTranslation ? "译文 ASS 文本" : linkedSegment ? "原文 ASS 文本" : "原始 ASS 文本"}
    templateLine={!usingLinkedTranslationTransaction && active ? isAegKaraokeTemplateLine(active.kind, active.fields.effect ?? "") : false}
    syntaxEnabled={usingLinkedTranslationTransaction ? false : syntaxHighlightEnabled}
    callTipsEnabled={usingLinkedTranslationTransaction ? false : callTipsEnabled}
    spellCheck={false}
    onContextMenu={showTextContext}
    onChange={event => {
      const next = normalizeAegTextPaste(event.target.value);
      if (composingText.current) { setDraft(next); return; }
      const inputType = pendingTextInput.current ?? (event.nativeEvent as InputEvent).inputType ?? "";
      if (pendingTextInput.current === null) textHistory.current.beforeInput(inputType, -1, -1, Date.now(), historyRevision());
      pendingTextInput.current = null;
      const changed = next !== activeEditText;
      writeText(next);
      if (changed) textHistory.current.afterInput(event.currentTarget.selectionStart, event.currentTarget.selectionEnd, Date.now(), historyRevision());
      else resetTextHistory();
    }}
    onCompositionStart={() => { composingText.current = true; resetTextHistory(); }}
    onCompositionEnd={event => {
      composingText.current = false;
      resetTextHistory();
      writeText(normalizeAegTextPaste(event.currentTarget.value));
    }}
    onBlur={event => {
      resetTextHistory();
      if (translationInsertionActive && !event.currentTarget.value.trim()) cancelTranslationInsertion(false);
    }}
    onMouseDown={resetTextHistory}
    onCut={resetTextHistory}
    onPaste={event => {
      resetTextHistory();
      const incoming = event.clipboardData.getData("text/plain");
      if (!/[\r\n]/.test(incoming)) return;
      event.preventDefault();
      const start = event.currentTarget.selectionStart;
      const end = event.currentTarget.selectionEnd;
      const text = normalizeAegTextPaste(incoming);
      writeText(draft.slice(0, start) + text + draft.slice(end));
      queueMicrotask(() => textRef.current?.setSelectionRange(start + text.length, start + text.length));
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composingText.current) {
        // The document-level shortcut listener must not treat an IME confirmation as Enter.
        event.stopPropagation();
        return;
      }
      if (["ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp", "End", "Home", "PageDown", "PageUp"].includes(event.key)) {
        resetTextHistory();
      }
      if (event.key === "Enter") {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.shiftKey) {
          resetTextHistory();
          const start = event.currentTarget.selectionStart;
          const end = event.currentTarget.selectionEnd;
          writeText(draft.slice(0, start) + "\\N" + draft.slice(end));
          queueMicrotask(() => textRef.current?.setSelectionRange(start + 2, start + 2));
        } else nextOrCreate();
      }
      if (event.key === "Escape") {
        if (translationInsertionActive) {
          event.preventDefault();
          event.stopPropagation();
          cancelTranslationInsertion();
        }
        else textRef.current?.blur();
      }
    }} />;
  const formatActions = <AegFormatActions active={!!active && !usingLinkedTranslationTransaction}
    onToggle={tag => executeAegCommand(aegStyleCommandID(tag))} />;
  const originalEditorContent = activeIsOriginal && !translationInsertionActive ? <>
    <div className="aeg-output-head"><label htmlFor="aeg-output">原文</label></div>
    {textInput}
  </> : <AegSourceReferencePanel source={sourceDisplay} open={sourceOpen}
    onToggle={() => setSourceOpen(open => !open)} title="原文" />;
  const translationEditorContent = editingLinkedTranslation ? <>
    {textInput}
  </>
    : translationEvent ? <pre className="aeg-bilingual-readonly-text">{translationEvent.text}</pre> : null;

  return (
    <main className="aeg-editor" aria-label="Aeg 字幕编辑器">
      <AegCommandToolbars />
      <div className="aeg-upper-row">
        <section className="aeg-video-pane" aria-label="视频预览">
          <AegVideoStage onPositionDoubleClick={positionVideo}
            aegPlayRes={aegPlayResFromScriptInfo(sharedAssScriptInfoText(document))}
            onForwardGridKey={forwardGridKey}
            aegEditingRange={{ start: view.t0, end: view.t1 }}
            aegPlaybackRange={active ? { start: aegEventStartTime(active), end: parseAegAssTime(active.fields.end) } : null}
            aegJumpRange={activeForVideoJump
              ? { start: aegEventStartTime(activeForVideoJump), end: parseAegAssTime(activeForVideoJump.fields.end) }
              : null} />
          <SharedEffectStatus />
          <Transport />
        </section>
        <div className="aeg-workspace-pane">
          <AegAudioWorkspace document={document} activeEventID={active?.id ?? null} selectedEventIDs={grid.selectedEventIDs}
            visibleEventIDs={visibleEventIDs}
            activeLineFollowRequest={activeLineFollowRequest}
            timingResetRevision={audioTimingResetRevision}
            onActive={chooseAudioEvent} onBeforeCommit={pushHistory} onCommitted={persistAudioTiming}
            audioTimingCommitRef={audioTimingCommitRef} onNextLine={() => advanceNextOrCreate(false)}
            karaokeText={active?.text ?? ""}
            karaokeWordTimings={activeIsOriginal && active?.id === linkedSegment?.ass_event_ids?.ja
              ? linkedSegment.words : undefined}
            karaokeTargetEditable={!translationInsertionActive}
            onKaraokeCommit={commitKaraokeText} />
          <section className="aeg-text-pane" aria-label="ASS 文本编辑" ref={aegTextPaneRef}
            style={aegTextPaneFlexBasis === null ? undefined : { flexBasis: aegTextPaneFlexBasis }}>
            {!usingLinkedTranslationTransaction && <AegEventForm document={document} active={active} text={draft} onEdit={editEventField}
                canEditStyle={!!activeForVideoJump}
                formatActions={formatActions}
                onEditStyle={() => {
                  if (!activeForVideoJump) return;
                  modalStore.set({ styleManagerOpen: true, styleManagerActiveStyle: activeForVideoJump.fields.style,
                    styleManagerActiveEventID: activeForVideoJump.id, styleManagerDirectEdit: true });
                }} />}
            {linkedSegment ? <AegBilingualTextPair original={originalEditorContent} translation={translationEditorContent}
              translationEditing={editingLinkedTranslation}
              insertionAvailable={canInsertTranslation && !translationInsertionActive}
              insertionActive={translationInsertionActive}
              onInsertTranslation={beginTranslationInsertion}
              onCancelInsertion={() => cancelTranslationInsertion()} /> : <>
              <AegSourceReferencePanel source={source} open={sourceOpen}
                onToggle={() => setSourceOpen(open => !open)} />
              <div className="aeg-output-head"><label htmlFor="aeg-output">原始 ASS 文本</label></div>
              {textInput}
            </>}
          </section>
        </div>
      </div>
      <section className="aeg-grid-pane" aria-label="Aeg 字幕表">
        <div className="aeg-grid-toolbar">
          <div className="aeg-grid-toolbar-left">
            <strong>字幕表</strong>
            <AegOriginalVisibilitySwitch visible={aegOriginalsAreVisible(document)} onToggle={toggleOriginalVisibility} />
            {templaterState === "outdated" && <span role="status" className="aeg-templater-outdated">模板结果可能已过期</span>}
          </div>
        </div>
        <div className="aeg-grid-scroll" ref={gridScrollRef} tabIndex={0} onScroll={readGridViewport}
          onContextMenu={event => showGridContext(event, event.target)}
          onClick={handleGridClick}
          onPointerDown={beginGridPointerSelection}
          onPointerMove={event => {
            const drag = gridPointerDragRef.current;
            if (drag?.selection.pointerID !== event.pointerId) return;
            if (!aegGridPointerHasLeftButton(event.buttons)) {
              finishGridPointerDragRef.current();
              return;
            }
            drag.hasMoved ||= event.clientX !== drag.startClientX || event.clientY !== drag.startClientY;
            updateGridPointerDragRef.current(event.clientY, event);
          }}
          onPointerUp={event => {
            const drag = gridPointerDragRef.current;
            if (drag?.selection.pointerID !== event.pointerId) return;
            const pointerMoved = drag.hasMoved
              || event.clientX !== drag.startClientX || event.clientY !== drag.startClientY;
            if (pointerMoved) {
              const releasedEventID = aegGridEventIDFromTarget(window.document.elementFromPoint(event.clientX, event.clientY));
              if (releasedEventID) {
                if (releasedEventID !== drag.selection.lastEventID
                  && extendAegGridDragSelection(document, grid, drag.selection, releasedEventID, event, followActiveLine)) {
                  syncSessionSelection(grid);
                  repaint();
                }
              } else {
                updateGridPointerDragRef.current(event.clientY, event);
              }
            }
            finishGridPointerDragRef.current();
          }}
          onPointerCancel={event => finishGridPointerSelection(event.pointerId)}
          onLostPointerCapture={event => finishGridPointerSelection(event.pointerId)}
          onMouseUp={event => {
            if (event.button === 0) finishGridPointerDragRef.current();
          }}
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) finishGridPointerDragRef.current();
          }}
          onDoubleClick={handleGridDoubleClick}
          onKeyDown={event => {
            const contextKeyRoute = handleAegGridContextMenuKey(event, executeAegCommand,
              aegShortcutStore.get().shortcuts, aegHotkeyOptionsStore.get().medusaTimingHotkeys);
            if (contextKeyRoute === "shortcut") return;
            if (contextKeyRoute === "menu") {
              event.preventDefault();
              event.stopPropagation();
              showGridContext({ preventDefault() {}, clientX: 0, clientY: 0 }, event.target, event.currentTarget);
              return;
            }
            handleAegGridNavigationKeydown(event, document, grid,
              aegShortcutStore.get().shortcuts, aegHotkeyOptionsStore.get().medusaTimingHotkeys,
              syncSessionSelection, () => repaint(), commitAndFlushText, followActiveLine);
          }}>
          <table className="aeg-grid" aria-rowcount={rows.length + 1} style={{ width: tableWidth, minWidth: tableWidth }}>
            <colgroup>{gridColumns.map(column => <col key={column.key} style={{ width: columnWidths[column.key] }} />)}</colgroup>
            <thead><tr aria-rowindex={1}>{gridColumns.map(column => <th key={column.key} data-column={column.key}>{column.header}</th>)}</tr></thead>
            <tbody>{gridBody}</tbody>
          </table>
        </div>
      </section>
      {pasteOverDialogOpen && <AegPasteOverDialog initial={loadAegPasteOverOptions()} returnFocusRef={gridScrollRef}
        onCancel={() => setPasteOverDialogOpen(false)}
        onConfirm={options => { void confirmPasteOver(options); }} />}
      {findReplaceDialog && <AegFindReplaceDialog mode={findReplaceDialog} options={findReplaceOptions}
        onOptionsChange={setFindReplaceOptions}
        findHistory={findReplaceWorkflow.getHistory("find")}
        replaceHistory={findReplaceWorkflow.getHistory("replace")}
        message={findReplaceMessage} onAction={runFindReplaceAction} onClose={closeFindReplaceDialog} />}
      {shiftTimesDialogOpen && <AegShiftTimesDialog
        preferences={shiftTimesWorkflow.getPreferences()}
        history={shiftTimesWorkflow.getHistory()}
        hasSelection={grid.selectedEventIDs.size > 0}
        frameTimes={shiftFrameTimes}
        filename={docStore.get().title}
        onPreferencesPersist={preferences => {
          if (!shiftTimesWorkflow.savePreferences(preferences)) toast("无法保存时间平移偏好设置", true);
        }}
        onClearHistory={() => shiftTimesWorkflow.clearHistory()}
        onApply={applyShiftTimes}
        onClose={() => {
          setShiftTimesDialogOpen(false);
          queueMicrotask(() => {
            const previous = previousShiftTimesFocusRef.current;
            const target = previous?.isConnected ? previous : gridScrollRef.current;
            target?.focus();
          });
        }}
        onHelp={() => {
          const helpURL = "http://docs.aegisub.org/3.2/Shift_Times/";
          void Browser.OpenURL(helpURL).catch(() => window.open(helpURL, "_blank", "noopener,noreferrer"));
        }} />}
    </main>
  );
}
