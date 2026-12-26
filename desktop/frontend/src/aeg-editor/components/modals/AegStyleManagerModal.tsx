import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Browser } from "@wailsio/runtime";
import { ColorField } from "../ui/ColorField.tsx";
import { useAegStyleDialogDrag } from "./useAegStyleDialogDrag.ts";
import {
  aegStyleRenameHasReferences, aegStyleStorageName, AEG_STYLE_ENCODING_OPTIONS,
  adjustAegStyleNumber, buildAegStylePreviewAss, canAdjustAegStyleNumber, formatAegStyleNumberDisplay, resolveAegStylePreviewViewport,
  copyAegStyleDefinition,
  completeAegStyleEditorFields, createAegStyleDefinition, deleteAegStyleDefinition, newAegStyleFields,
  normalizeAegStyleEditorFields, normalizeAegStyleName,
  parseAegStyleClipboard, renameAegStyleDefinition, reorderAegStyleDefinitions,
  serializeAegStyleClipboard, setAegStyleStorageName,
  updateAegStyleDefinition, type AegStyleMove,
} from "../../aegStyleManager.ts";
import {
  getAegSystemFontBytes, getAegSystemFontFamilyChoiceForName, getAegSystemFontFamilyChoicesFromFaces,
  getGrantedAegSystemFontFaces, hasAegSystemFontName, resolveAegSystemFontActiveName, resolveAegSystemFontName,
  type AegLocalFontAccess, type AegLocalFontFace,
} from "../../aegSystemFonts.ts";
import {
  exportAssDocument, importAssDocument, type SharedAssStyle, type SharedSubtitleDocument,
} from "../../../subtitles/sharedDocument.ts";
import { readAssText } from "../../../subtitles/readAssText.ts";
import { bumpDoc, docStore } from "../../store/docStore.ts";
import { markDirty } from "../../store/saveStore.ts";
import { modalStore, toast } from "../../store/uiStore.ts";
import { pushHistory } from "../../lib/history.ts";
import { editorSession } from "../../session.ts";
import { refreshFontMetrics, registerSubtitleSystemFont, syncSubs } from "../../lib/subtitles.ts";
import { createAegStylePreviewRenderer, type AegStylePreviewRenderer } from "../../lib/aegStylePreview.ts";
import { syncAegDocumentToSharedRows } from "../../document-adapter.ts";
import { aegStyleEditorPreferencesStore, saveAegStyleEditorPreferences } from "../../aegStyleEditorPreferences.ts";
import {
  aegStyleCatalogStore, applyAegStyleCatalogInMemory, loadAegStyleCatalogs, persistAegStyleCatalogSelection,
  reloadAegStyleCatalogFromSaved, saveAegStyleCatalogs, waitForAegStyleCatalogSaves,
} from "../../store/aegStyleCatalogStore.ts";

type PromptChoice = "yes" | "no" | "cancel";
type ManagerPrompt = {
  kind: "text" | "choice";
  title: string;
  message: string;
  value: string;
  choices: { label: string; value: PromptChoice }[];
  resolve(value: string | PromptChoice | null): void;
};
type EditSession = {
  side: "current" | "storage";
  mode: "new" | "edit" | "copy";
  styleID: string | null;
  sourceStyle: SharedAssStyle | null;
  fields: Record<string, string>;
  dismissManagerOnDone: boolean;
};

const HELP_URL = "https://aegisub.org/docs/latest/styles/";
const lower = (value: string) => value.toLowerCase();
const styleNameKey = (value: string) => normalizeAegStyleName(value).toLowerCase();
const styleName = (style: SharedAssStyle) => style.fields.name ?? "";

function uniqueCopyName(name: string, document: SharedSubtitleDocument): string {
  const names = new Set(document.styles.map(style => styleNameKey(styleName(style))));
  if (!names.has(styleNameKey(name))) return name;
  const base = `${name} - Copy`;
  if (!names.has(styleNameKey(base))) return base;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base} (${suffix})`;
    if (!names.has(styleNameKey(candidate))) return candidate;
  }
}

function withStyleName(style: SharedAssStyle, name: string): SharedAssStyle {
  const copy = structuredClone(style);
  copy.fields.name = name;
  const nameIndex = copy.format.findIndex(field => field.trim().toLowerCase() === "name");
  if (nameIndex >= 0) copy.rawValues[nameIndex] = name;
  copy.originalLine = copy.prefix + copy.rawValues.join(",");
  return copy;
}

function selectedAfterClick(
  ids: string[], index: number, all: SharedAssStyle[], event: React.MouseEvent,
  anchor: number | null,
): { ids: string[]; anchor: number } {
  if (event.shiftKey && anchor !== null) {
    const start = Math.min(anchor, index);
    const end = Math.max(anchor, index);
    const range = all.slice(start, end + 1).map(style => style.id);
    return { ids: event.ctrlKey || event.metaKey ? [...new Set([...ids, ...range])] : range, anchor };
  }
  if (event.ctrlKey || event.metaKey) {
    return { ids: ids.includes(all[index].id) ? ids.filter(id => id !== all[index].id) : [...ids, all[index].id], anchor: index };
  }
  return { ids: [all[index].id], anchor: index };
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export function AegStyleManagerModal() {
  const open = modalStore.use(state => state.styleManagerOpen);
  const preferredStyle = modalStore.use(state => state.styleManagerActiveStyle);
  const preferredEventID = modalStore.use(state => state.styleManagerActiveEventID);
  const directEdit = modalStore.use(state => state.styleManagerDirectEdit);
  const catalogState = aegStyleCatalogStore.use(state => state);
  docStore.use(state => state.version);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const managerDrag = useAegStyleDialogDrag(dialogRef);
  const priorFocus = useRef<HTMLElement | null>(null);
  const initializedForOpen = useRef(false);
  const storageAnchor = useRef<number | null>(null);
  const currentAnchor = useRef<number | null>(null);
  const [selectedCatalog, setSelectedCatalog] = useState("");
  const [catalogSwitchPending, setCatalogSwitchPending] = useState(false);
  const [catalogDocument, setCatalogDocument] = useState<SharedSubtitleDocument | null>(null);
  const [storageSelection, setStorageSelection] = useState<string[]>([]);
  const [currentSelection, setCurrentSelection] = useState<string[]>([]);
  const [editSession, setEditSession] = useState<EditSession | null>(null);
  const [prompt, setPrompt] = useState<ManagerPrompt | null>(null);
  const [importStyles, setImportStyles] = useState<SharedAssStyle[] | null>(null);
  const [importSelection, setImportSelection] = useState<string[]>([]);
  const [importInputVersion, setImportInputVersion] = useState(0);
  const managerGeneration = useRef(0);
  const catalogGeneration = useRef(0);
  const selectedCatalogRef = useRef(selectedCatalog);
  selectedCatalogRef.current = selectedCatalog;
  const currentDocument = docStore.get().assDocument;
  const currentStyles = currentDocument?.styles ?? [];
  const storageStyles = catalogDocument?.styles ?? [];
  const catalogs = catalogState.catalogs;
  const catalogNames = Object.keys(catalogs).sort((a, b) => a.localeCompare(b));
  const currentIndex = currentStyles.flatMap((style, index) => currentSelection.includes(style.id) ? [index] : []);
  const storageIndex = storageStyles.flatMap((style, index) => storageSelection.includes(style.id) ? [index] : []);
  const currentContiguous = currentIndex.length > 0 && currentIndex.at(-1)! - currentIndex[0] + 1 === currentIndex.length;
  const storageContiguous = storageIndex.length > 0 && storageIndex.at(-1)! - storageIndex[0] + 1 === storageIndex.length;
  const fonts = useMemo(() => [...new Set([
    ...currentStyles.map(style => style.fields.fontname).filter(Boolean),
    ...storageStyles.map(style => style.fields.fontname).filter(Boolean),
  ])].sort((a, b) => a.localeCompare(b)), [currentStyles, storageStyles]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    managerGeneration.current++;
    priorFocus.current = window.document.activeElement instanceof HTMLElement ? window.document.activeElement : null;
    dialog.show();
    dialog.querySelector<HTMLSelectElement>("select")?.focus();
    return () => {
      managerGeneration.current++;
      setCatalogSwitchPending(false);
      if (dialog.open) dialog.close();
      if (dialog.contains(window.document.activeElement) && priorFocus.current?.isConnected) priorFocus.current.focus();
      initializedForOpen.current = false;
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || catalogState.loaded || !currentDocument) return;
    void loadAegStyleCatalogs().catch(error => toast(`样式仓库加载失败：${errorText(error)}`));
  }, [open, catalogState.loaded, currentDocument]);

  useLayoutEffect(() => {
    if (!open || !catalogState.loaded || initializedForOpen.current || !currentDocument) return;
    const savedName = aegStyleStorageName(currentDocument);
    const initialCatalog = savedName && Object.hasOwn(catalogState.catalogs, savedName)
      ? savedName : catalogState.catalogs[catalogState.selected] !== undefined ? catalogState.selected : catalogNames[0] ?? "";
    initializedForOpen.current = true;
    setSelectedCatalog(initialCatalog);
    setCatalogDocument(importAssDocument(catalogState.catalogs[initialCatalog] ?? ""));
    const active = currentStyles.find(style => style.fields.name === preferredStyle);
    setCurrentSelection([active?.id ?? currentStyles[0]?.id].filter((id): id is string => !!id));
    if (savedName !== initialCatalog) setCurrentStorageName(initialCatalog);
    if (initialCatalog !== catalogState.selected) {
      void persistAegStyleCatalogSelection(initialCatalog).catch(error => toast(`样式仓库选择未能保存：${errorText(error)}`));
    }
  }, [open, catalogState.loaded, catalogState.catalogs, catalogState.selected, currentDocument, currentStyles, preferredStyle, catalogNames]);

  useEffect(() => {
    if (!open || !initializedForOpen.current) return;
    const active = docStore.get().assDocument?.styles.find(style => style.fields.name === preferredStyle);
    setCurrentSelection(active ? [active.id] : []);
  }, [open, preferredEventID, preferredStyle]);

  function setCurrentStorageName(name: string) {
    const current = docStore.get().assDocument;
    if (!current || aegStyleStorageName(current) === name) return;
    const updated = setAegStyleStorageName(current, name);
    docStore.set({ assDocument: updated });
    bumpDoc();
    syncSubs();
    markDirty();
  }

  function askText(title: string, message: string, value = ""): Promise<string | null> {
    return new Promise(resolve => setPrompt({ kind: "text", title, message, value, choices: [], resolve }));
  }
  function askChoice(title: string, message: string, choices: { label: string; value: PromptChoice }[]): Promise<PromptChoice> {
    return new Promise(resolve => setPrompt({ kind: "choice", title, message, value: "", choices,
      resolve: choice => resolve(choice === "yes" || choice === "no" ? choice : "cancel") }));
  }
  function answerPrompt(value: string | PromptChoice | null) {
    const current = prompt;
    setPrompt(null);
    current?.resolve(value);
  }
  function closeManager() {
    managerGeneration.current++;
    setCatalogSwitchPending(false);
    if (prompt) answerPrompt(null);
    setEditSession(null);
    setImportStyles(null);
    modalStore.set({ styleManagerOpen: false, styleManagerActiveStyle: "", styleManagerActiveEventID: "", styleManagerDirectEdit: false });
  }
  function onCancel(event: React.SyntheticEvent<HTMLDialogElement>) {
    event.preventDefault();
    if (prompt) answerPrompt(null);
    else if (importStyles) { setImportStyles(null); setImportSelection([]); }
    else if (editSession) {
      setEditSession(null);
      if (editSession.dismissManagerOnDone) closeManager();
    }
    else closeManager();
  }
  function commitCurrent(updated: SharedSubtitleDocument, changedEventIDs: readonly string[] = []) {
    const current = docStore.get().assDocument;
    if (!current || exportAssDocument(updated) === exportAssDocument(current)) return false;
    pushHistory();
    docStore.set({ assDocument: updated });
    if (changedEventIDs.length) syncAegDocumentToSharedRows(updated);
    bumpDoc();
    syncSubs();
    markDirty();
    void refreshFontMetrics();
    return true;
  }
  async function saveCatalogDocument(
    updated: SharedSubtitleDocument, selectedIDs: string[] = [], isCurrent: () => boolean = () => true,
  ) {
    const operationManagerGeneration = managerGeneration.current;
    const operationCatalogGeneration = catalogGeneration.current;
    const operationCatalog = selectedCatalogRef.current;
    await waitForAegStyleCatalogSaves();
    if (!isCurrent() || managerGeneration.current !== operationManagerGeneration
      || catalogGeneration.current !== operationCatalogGeneration || selectedCatalogRef.current !== operationCatalog) return false;
    const nextCatalogs = { ...aegStyleCatalogStore.get().catalogs, [operationCatalog]: exportAssDocument(updated) };
    await saveAegStyleCatalogs(nextCatalogs, operationCatalog);
    if (!isCurrent() || managerGeneration.current !== operationManagerGeneration
      || catalogGeneration.current !== operationCatalogGeneration || selectedCatalogRef.current !== operationCatalog) return false;
    setCatalogDocument(updated);
    setStorageSelection(selectedIDs);
    return true;
  }
  async function selectCatalog(name: string) {
    if (name === selectedCatalogRef.current || catalogSwitchPending) return;
    const operationGeneration = ++catalogGeneration.current;
    const operationManagerGeneration = managerGeneration.current;
    setCatalogSwitchPending(true);
    storageAnchor.current = null;
    try {
      await waitForAegStyleCatalogSaves();
      if (catalogGeneration.current !== operationGeneration || managerGeneration.current !== operationManagerGeneration) return;
      await persistAegStyleCatalogSelection(name);
      if (catalogGeneration.current !== operationGeneration || managerGeneration.current !== operationManagerGeneration) return;
      const savedCatalogs = reloadAegStyleCatalogFromSaved(name);
      setSelectedCatalog(name);
      setCatalogDocument(importAssDocument(savedCatalogs[name] ?? ""));
      setStorageSelection([]);
      setCurrentStorageName(name);
    }
    catch (error) {
      if (catalogGeneration.current === operationGeneration && managerGeneration.current === operationManagerGeneration
        && Object.hasOwn(aegStyleCatalogStore.get().savedCatalogs, name)) {
        const savedCatalogs = reloadAegStyleCatalogFromSaved(name);
        setSelectedCatalog(name);
        setCatalogDocument(importAssDocument(savedCatalogs[name] ?? ""));
        setStorageSelection([]);
        setCurrentStorageName(name);
      }
      toast(`样式仓库选择未能保存：${errorText(error)}`);
    } finally {
      if (catalogGeneration.current === operationGeneration && managerGeneration.current === operationManagerGeneration) {
        setCatalogSwitchPending(false);
      }
    }
  }

  async function createCatalog() {
    const raw = await askText("新建样式仓库", "输入样式仓库名称：");
    if (raw === null || !raw.trim()) return;
    await waitForAegStyleCatalogSaves();
    const name = raw.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_");
    if (Object.keys(catalogs).some(existing => lower(existing) === lower(name))) {
      toast("同名的样式仓库已经存在");
      return;
    }
    const next = { ...aegStyleCatalogStore.get().savedCatalogs, [name]: "" };
    await saveAegStyleCatalogs(next, name);
    setSelectedCatalog(name);
    setCatalogDocument(importAssDocument(""));
    setStorageSelection([]);
    setCurrentStorageName(name);
  }

  async function deleteCatalog() {
    if (catalogNames.length <= 1 || !selectedCatalog) return;
    const answer = await askChoice("删除样式仓库", `确定删除样式仓库“${selectedCatalog}”吗？`, [
      { label: "删除", value: "yes" }, { label: "取消", value: "no" },
    ]);
    if (answer !== "yes") return;
    await waitForAegStyleCatalogSaves();
    const next = { ...aegStyleCatalogStore.get().savedCatalogs };
    delete next[selectedCatalog];
    const nextName = Object.keys(next).sort((a, b) => a.localeCompare(b))[0];
    await saveAegStyleCatalogs(next, nextName);
    setSelectedCatalog(nextName);
    setCatalogDocument(importAssDocument(next[nextName] ?? ""));
    setStorageSelection([]);
    setCurrentStorageName(nextName);
  }

  function startEditor(side: EditSession["side"], mode: EditSession["mode"], style: SharedAssStyle | null, dismissManagerOnDone = false) {
    const fields = style ? completeAegStyleEditorFields(style.fields) : newAegStyleFields();
    if (mode === "copy" && style) fields.name = uniqueCopyName(styleName(style), side === "current" ? currentDocument! : catalogDocument!);
    setEditSession({ side, mode, styleID: mode === "edit" ? style?.id ?? null : null,
      sourceStyle: mode === "copy" ? (style ? structuredClone(style) : null) : null, fields, dismissManagerOnDone });
  }

  useEffect(() => {
    if (!open || !directEdit || !catalogState.loaded || !currentDocument) return;
    const active = currentStyles.find(style => style.fields.name === preferredStyle);
    modalStore.set({ styleManagerDirectEdit: false });
    if (active) startEditor("current", "edit", active, true);
  }, [open, directEdit, catalogState.loaded, currentDocument, currentStyles, preferredStyle]);

  async function applyEditor(
    session: EditSession, targetID: string | null, name: string, fields: Record<string, string>,
    workingDocument: SharedSubtitleDocument, isCurrent: () => boolean,
  ): Promise<{ styleID: string; document: SharedSubtitleDocument } | null> {
    let base = session.side === "current" ? docStore.get().assDocument : workingDocument;
    if (!base) throw new Error("当前没有可编辑的 ASS 文档");
    const normalizedFields = normalizeAegStyleEditorFields(fields);
    const committedName = normalizedFields.name ?? normalizeAegStyleName(name);
    normalizedFields.name = committedName;
    let changedEventIDs: string[] = [];
    let updated: SharedSubtitleDocument;
    let styleID = targetID;
    if (session.side === "current" && targetID && aegStyleRenameHasReferences(base, targetID, committedName)) {
      const choice = await askChoice("更新样式引用", `样式“${base.styles.find(style => style.id === targetID)?.fields.name}”正在被使用。是否同步更新样式和覆写标签？`, [
        { label: "是", value: "yes" }, { label: "否", value: "no" }, { label: "取消本次应用", value: "cancel" },
      ]);
      if (!isCurrent()) return null;
      if (choice === "cancel") return null;
      const renamed = renameAegStyleDefinition(base, targetID, committedName, choice === "yes" ? "update" : "keep");
      if (!renamed) return null;
      updated = updateAegStyleDefinition(renamed.document, targetID, normalizedFields);
      changedEventIDs = renamed.changedEventIDs;
    } else if (targetID) {
      updated = updateAegStyleDefinition(base, targetID, normalizedFields);
    } else if (session.sourceStyle) {
      updated = copyAegStyleDefinition(withStyleName(session.sourceStyle, committedName), base);
      styleID = updated.styles.find(style => styleNameKey(styleName(style)) === styleNameKey(committedName))?.id ?? null;
      if (!styleID) throw new Error("复制的样式未能加入列表");
      updated = updateAegStyleDefinition(updated, styleID, normalizedFields);
    } else {
      updated = createAegStyleDefinition(base, committedName);
      styleID = updated.styles.find(style => styleNameKey(styleName(style)) === styleNameKey(committedName))?.id ?? null;
      if (!styleID) throw new Error("新样式未能加入列表");
      updated = updateAegStyleDefinition(updated, styleID, normalizedFields);
    }
    if (!styleID) throw new Error("样式编辑器缺少目标样式");
    if (session.side === "current") commitCurrent(updated, changedEventIDs);
    else {
      applyAegStyleCatalogInMemory(selectedCatalog, exportAssDocument(updated));
      setCatalogDocument(updated);
    }
    return { styleID, document: updated };
  }

  async function finishStorageEditor(updated: SharedSubtitleDocument, styleID: string, isCurrent: () => boolean) {
    await saveCatalogDocument(updated, [styleID], isCurrent);
  }

  async function deleteStyles(side: "current" | "storage", ids: string[]) {
    if (!ids.length) return;
    const source = side === "current" ? docStore.get().assDocument : catalogDocument;
    if (!source) return;
    const labels = source.styles.filter(style => ids.includes(style.id)).map(styleName);
    const answer = await askChoice("删除样式", `确定删除${labels.length > 1 ? `这 ${labels.length} 个样式` : `样式“${labels[0]}”`}吗？正在使用的引用会保留。`, [
      { label: "删除", value: "yes" }, { label: "取消", value: "no" },
    ]);
    if (answer !== "yes") return;
    const updated = ids.reduce((next, id) => deleteAegStyleDefinition(next, id), source);
    if (side === "current") commitCurrent(updated);
    else await saveCatalogDocument(updated);
    if (side === "current") setCurrentSelection([]); else setStorageSelection([]);
  }

  async function moveStyles(side: "current" | "storage", ids: string[], move: AegStyleMove) {
    const source = side === "current" ? docStore.get().assDocument : catalogDocument;
    if (!source) return;
    if (side === "storage" && move === "sort") {
      const answer = await askChoice("排列样式", "确定按名称排序吗？此操作不能撤销。", [
        { label: "排序", value: "yes" }, { label: "取消", value: "no" },
      ]);
      if (answer !== "yes") return;
    }
    const updated = reorderAegStyleDefinitions(source, move === "sort" ? [] : ids, move);
    if (side === "current") commitCurrent(updated); else await saveCatalogDocument(updated, move === "sort" ? [] : ids);
    if (move === "sort") {
      const first = updated.styles[0];
      if (side === "current") setCurrentSelection(first ? [first.id] : []);
      else setStorageSelection(first ? [first.id] : []);
    }
  }

  async function copyBetween(from: "current" | "storage") {
    const source = from === "current" ? docStore.get().assDocument : catalogDocument;
    const selectedIDs = from === "current" ? currentSelection : storageSelection;
    let destination = from === "current" ? catalogDocument : docStore.get().assDocument;
    if (!source || !destination || !selectedIDs.length) return;
    const copiedIDs: string[] = [];
    for (const sourceStyle of source.styles.filter(style => selectedIDs.includes(style.id))) {
      const existing = destination.styles.find(style => styleNameKey(styleName(style)) === styleNameKey(styleName(sourceStyle)));
      if (existing) {
        const answer = await askChoice("样式名称冲突", `目标列表已有“${styleName(sourceStyle)}”。要覆盖它吗？`, [
          { label: "覆盖", value: "yes" }, { label: "跳过", value: "no" },
        ]);
        if (answer !== "yes") continue;
      }
      destination = copyAegStyleDefinition(sourceStyle, destination, !!existing);
      const copied = destination.styles.find(style => styleNameKey(styleName(style)) === styleNameKey(styleName(sourceStyle)));
      if (copied) copiedIDs.push(copied.id);
    }
    if (destination === (from === "current" ? catalogDocument : docStore.get().assDocument)) return;
    if (from === "current") await saveCatalogDocument(destination, copiedIDs);
    else { commitCurrent(destination); setCurrentSelection(copiedIDs); }
  }

  async function importStylesText(text: string) {
    const incoming = importAssDocument(text);
    if (!incoming.styles.length) throw new Error("文件中没有可导入的 ASS Style 行");
    setImportStyles(incoming.styles);
    setImportSelection([]);
  }

  async function applyImportedStyles(styles: readonly SharedAssStyle[], selectedIDs: readonly string[]) {
    setImportStyles(null);
    setImportSelection([]);
    let updated = docStore.get().assDocument;
    if (!updated) throw new Error("当前没有可编辑的 ASS 文档");
    const selected: string[] = [];
    for (const style of styles.filter(candidate => selectedIDs.includes(candidate.id))) {
      const existing = updated.styles.find(candidate => styleNameKey(styleName(candidate)) === styleNameKey(styleName(style)));
      if (existing) {
        const answer = await askChoice("导入样式冲突", `当前脚本已有“${styleName(style)}”。要覆盖它吗？`, [
          { label: "覆盖", value: "yes" }, { label: "跳过", value: "no" },
        ]);
        if (answer !== "yes") continue;
      }
      updated = copyAegStyleDefinition(style, updated, !!existing);
      const copied = updated.styles.find(candidate => styleNameKey(styleName(candidate)) === styleNameKey(styleName(style)));
      if (copied) selected.push(copied.id);
    }
    if (updated !== docStore.get().assDocument) {
      commitCurrent(updated);
      setCurrentSelection(selected);
    }
  }

  async function clipboardCopy(side: "current" | "storage") {
    const source = side === "current" ? docStore.get().assDocument : catalogDocument;
    const ids = side === "current" ? currentSelection : storageSelection;
    if (!source || !ids.length) return;
    try {
      await navigator.clipboard.writeText(serializeAegStyleClipboard(source, ids));
      toast("已复制所选样式");
    } catch (error) { toast(`复制样式失败：${errorText(error)}`); }
  }

  async function clipboardPaste(side: "current" | "storage") {
    const operationGeneration = managerGeneration.current;
    const operationCatalogGeneration = catalogGeneration.current;
    const operationCatalog = selectedCatalogRef.current;
    const operationEditorSession = editorSession.get();
    try {
      const incoming = parseAegStyleClipboard(await navigator.clipboard.readText());
      if (!modalStore.get().styleManagerOpen || managerGeneration.current !== operationGeneration) return;
      if (side === "storage" && (catalogGeneration.current !== operationCatalogGeneration
        || selectedCatalogRef.current !== operationCatalog)) return;
      const latestEditorSession = editorSession.get();
      if (side === "current" && (latestEditorSession.documentID !== operationEditorSession.documentID
        || latestEditorSession.documentLoadGeneration !== operationEditorSession.documentLoadGeneration)) return;
      const latestState = docStore.get();
      const destinationSource = side === "current" ? latestState.assDocument
        : importAssDocument(aegStyleCatalogStore.get().catalogs[operationCatalog] ?? "");
      if (!destinationSource) return;
      if (!incoming.styles.length) {
        const rejected = incoming.rejectedLines ? `（已忽略 ${incoming.rejectedLines} 条无效样式行）` : "";
        throw new Error(`剪贴板中没有可解析的 ASS Style 行${rejected}`);
      }
      let destination = destinationSource;
      const added: string[] = [];
      for (const sourceStyle of incoming.styles) {
        const renamed = withStyleName(sourceStyle, uniqueCopyName(styleName(sourceStyle), destination));
        destination = copyAegStyleDefinition(renamed, destination);
        const result = destination.styles.find(style => styleNameKey(styleName(style)) === styleNameKey(styleName(renamed)));
        if (result) added.push(result.id);
      }
      if (side === "current") { commitCurrent(destination); setCurrentSelection(added); }
      else await saveCatalogDocument(destination, added);
      if (incoming.rejectedLines) toast(`已忽略 ${incoming.rejectedLines} 条无法解析的样式行`);
    } catch (error) { toast(`粘贴样式失败：${errorText(error)}`); }
  }

  function onListKeyDown(event: React.KeyboardEvent, side: "current" | "storage") {
    event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
      event.preventDefault(); void clipboardCopy(side); return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") {
      event.preventDefault(); void clipboardPaste(side); return;
    }
    if (event.key === "Delete") {
      event.preventDefault(); void deleteStyles(side, side === "current" ? currentSelection : storageSelection)
        .catch(error => toast(`删除样式失败：${errorText(error)}`));
    }
  }

  function chooseFile(file: File | undefined) {
    if (!file) return;
    void readAssText(file).then(importStylesText).catch(error => toast(`导入样式失败：${errorText(error)}`));
    setImportInputVersion(value => value + 1);
  }

  if (!open) return null;
  return <dialog ref={dialogRef} className="aeg-style-manager-dialog aeg-style-manager-window" aria-label="样式管理器"
    onCancel={onCancel} onKeyDown={event => event.stopPropagation()}>
    {!editSession?.dismissManagerOnDone && <section className="aeg-style-manager-box">
      <header className="aeg-style-manager-header" data-aeg-style-dialog-drag-handle="" {...managerDrag}>
        <span aria-hidden="true" data-aeg-style-dialog-drag-grip="left" className="aeg-style-dialog-drag-grip left" />
        <h3 id="aeg-style-manager-title" data-aeg-style-dialog-drag-title="">样式管理器</h3>
        <span aria-hidden="true" data-aeg-style-dialog-drag-grip="right" className="aeg-style-dialog-drag-grip right" />
        <button type="button" className="x-close" title="关闭" aria-label="关闭样式管理器" onClick={closeManager}>✕</button>
      </header>
      <div className="aeg-style-manager-catalog">
        <label htmlFor="aeg-style-catalog">样式仓库</label>
        <select id="aeg-style-catalog" value={selectedCatalog} disabled={!catalogState.loaded || !catalogNames.length || catalogSwitchPending}
          onChange={event => void selectCatalog(event.target.value)}>
          {catalogNames.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <button type="button" className="btn" disabled={catalogSwitchPending} onClick={() => void createCatalog().catch(error => toast(`新建样式仓库失败：${errorText(error)}`))}>新建</button>
        <button type="button" className="btn" disabled={catalogNames.length <= 1 || catalogSwitchPending} onClick={() => void deleteCatalog().catch(error => toast(`删除样式仓库失败：${errorText(error)}`))}>删除</button>
      </div>
      {!catalogState.loaded || !catalogDocument ? <p className="aeg-style-manager-loading">正在载入样式仓库…</p> : <>
        {catalogSwitchPending && <p className="aeg-style-manager-loading" role="status">正在切换样式仓库…</p>}
        <div className="aeg-style-manager-columns" aria-busy={catalogSwitchPending} inert={catalogSwitchPending}>
          <section className="aeg-style-manager-column storage" aria-label="仓库">
            <div className="aeg-style-manager-list-row">
              <StyleListPanel side="storage" title="仓库样式" styles={storageStyles} selected={storageSelection}
                onSelection={(ids, anchor) => { setStorageSelection(ids); storageAnchor.current = anchor; }}
                anchor={storageAnchor.current} onKeyDown={onListKeyDown} onDoubleClick={style => startEditor("storage", "edit", style)} />
              <div className="aeg-style-manager-moves" aria-label="仓库样式排序">
                <MoveButtons styles={storageStyles} selected={storageSelection} contiguous={storageContiguous}
                  onMove={move => void moveStyles("storage", storageSelection, move).catch(error => toast(`样式排序失败：${errorText(error)}`))} />
              </div>
            </div>
            <ListActions side="storage" count={storageSelection.length}
              onCross={side => void copyBetween(side).catch(error => toast(`复制样式失败：${errorText(error)}`))}
              onNew={() => startEditor("storage", "new", null)}
              onEdit={() => startEditor("storage", "edit", storageStyles.find(style => style.id === storageSelection[0]) ?? null)}
              onCopy={() => startEditor("storage", "copy", storageStyles.find(style => style.id === storageSelection[0]) ?? null)}
              onDelete={() => void deleteStyles("storage", storageSelection).catch(error => toast(`删除样式失败：${errorText(error)}`))} />
          </section>
          <section className="aeg-style-manager-column current" aria-label="当前脚本">
            <div className="aeg-style-manager-list-row">
              <StyleListPanel side="current" title="当前脚本样式" styles={currentStyles} selected={currentSelection}
                onSelection={(ids, anchor) => { setCurrentSelection(ids); currentAnchor.current = anchor; }}
                anchor={currentAnchor.current} onKeyDown={onListKeyDown} onDoubleClick={style => startEditor("current", "edit", style)} />
              <div className="aeg-style-manager-moves" aria-label="当前脚本样式排序">
                <MoveButtons styles={currentStyles} selected={currentSelection} contiguous={currentContiguous}
                  onMove={move => void moveStyles("current", currentSelection, move).catch(error => toast(`样式排序失败：${errorText(error)}`))} />
              </div>
            </div>
            <ListActions side="current" count={currentSelection.length}
              onCross={side => void copyBetween(side).catch(error => toast(`复制样式失败：${errorText(error)}`))}
              onNew={() => startEditor("current", "new", null)}
              onEdit={() => startEditor("current", "edit", currentStyles.find(style => style.id === currentSelection[0]) ?? null)}
              onCopy={() => startEditor("current", "copy", currentStyles.find(style => style.id === currentSelection[0]) ?? null)}
              onDelete={() => void deleteStyles("current", currentSelection).catch(error => toast(`删除样式失败：${errorText(error)}`))}
              onImport={() => window.document.getElementById("aeg-style-import")?.click()} />
          </section>
        </div>
        <input key={importInputVersion} id="aeg-style-import" className="aeg-style-import-input" type="file" accept=".ass,.ssa,.txt"
          aria-label="导入 ASS 样式" onChange={event => chooseFile(event.currentTarget.files?.[0])} />
      </>}
      <footer className="aeg-style-manager-footer">
        <button type="button" className="btn" onClick={() => void Browser.OpenURL(HELP_URL).catch(() => window.open(HELP_URL, "_blank", "noopener,noreferrer"))}>帮助</button>
        <span />
        <button type="button" className="btn primary" onClick={closeManager}>关闭</button>
      </footer>
    </section>}
    {editSession && <AegStyleEditorModal key={`${editSession.side}-${editSession.mode}-${editSession.styleID ?? "new"}`}
      session={editSession}
      workingDocument={editSession.side === "current" ? (docStore.get().assDocument ?? importAssDocument("")) : catalogDocument ?? importAssDocument("")}
      fonts={fonts}
      onCancel={() => {
        setEditSession(null);
        if (editSession.dismissManagerOnDone) closeManager();
      }}
      onApply={applyEditor}
      onFinishStorage={finishStorageEditor}
      onDone={async () => {
        if (editSession.dismissManagerOnDone) closeManager();
        else setEditSession(null);
      }} />}
    {importStyles && <ImportStyleSelection styles={importStyles} selected={importSelection}
      onToggle={id => setImportSelection(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id])}
      onSelectAll={() => setImportSelection(importStyles.map(style => style.id))}
      onSelectNone={() => setImportSelection([])}
      onCancel={() => { setImportStyles(null); setImportSelection([]); }}
      onImport={() => void applyImportedStyles(importStyles, importSelection).catch(error => toast(`导入样式失败：${errorText(error)}`))} />}
    {prompt && <PromptModal prompt={prompt} onAnswer={answerPrompt} />}
  </dialog>;
}

function StyleListPanel({ side, title, styles, selected, anchor, onSelection, onKeyDown, onDoubleClick }: {
  side: "current" | "storage"; title: string; styles: SharedAssStyle[]; selected: string[]; anchor: number | null;
  onSelection(ids: string[], anchor: number): void; onKeyDown(event: React.KeyboardEvent, side: "current" | "storage"): void;
  onDoubleClick(style: SharedAssStyle): void;
}) {
  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key) && styles.length) {
      event.preventDefault();
      event.stopPropagation();
      const current = selected.length ? styles.findIndex(style => style.id === selected.at(-1)) : 0;
      const index = event.key === "Home" ? 0 : event.key === "End" ? styles.length - 1
        : Math.max(0, Math.min(styles.length - 1, current + (event.key === "ArrowUp" ? -1 : 1)));
      if (event.shiftKey) {
        const start = anchor ?? current;
        const range = styles.slice(Math.min(start, index), Math.max(start, index) + 1).map(style => style.id);
        onSelection(event.ctrlKey || event.metaKey ? [...new Set([...selected, ...range])] : range, start);
      } else onSelection([styles[index].id], index);
      return;
    }
    onKeyDown(event, side);
  }
  return <section className={`aeg-style-list-panel ${side}`}>
    <h4>{title}<span>{styles.length}</span></h4>
    <div role="listbox" tabIndex={0} aria-label={title} aria-multiselectable="true"
      aria-activedescendant={selected[0] ? `${side}-style-${selected[0]}` : undefined}
      className="aeg-style-list" onKeyDown={handleKeyDown}>
      {styles.map((style, index) => <div key={style.id} id={`${side}-style-${style.id}`} role="option" aria-selected={selected.includes(style.id)}
        className="aeg-style-list-item" onClick={event => {
          const next = selectedAfterClick(selected, index, styles, event, anchor);
          onSelection(next.ids, next.anchor);
        }} onDoubleClick={() => onDoubleClick(style)}>{styleName(style) || "（未命名）"}</div>)}
      {!styles.length && <p className="aeg-style-list-empty">没有样式</p>}
    </div>
  </section>;
}

function MoveButtons({ styles, selected, contiguous, onMove }: {
  styles: SharedAssStyle[]; selected: string[]; contiguous: boolean; onMove(move: AegStyleMove): void;
}) {
  const positions = styles.flatMap((style, index) => selected.includes(style.id) ? [index] : []);
  const first = positions[0] ?? -1;
  const last = positions.at(-1) ?? -1;
  const canMove = selected.length > 0 && contiguous;
  return <>
    <button type="button" title="上移" aria-label="上移" disabled={!canMove || first <= 0} onClick={() => onMove("up")}><StyleMoveIcon kind="up" /></button>
    <button type="button" title="下移" aria-label="下移" disabled={!canMove || last >= styles.length - 1} onClick={() => onMove("down")}><StyleMoveIcon kind="down" /></button>
    <button type="button" title="移到顶部" aria-label="移到顶部" disabled={!canMove || first <= 0} onClick={() => onMove("top")}><StyleMoveIcon kind="top" /></button>
    <button type="button" title="移到底部" aria-label="移到底部" disabled={!canMove || last >= styles.length - 1} onClick={() => onMove("bottom")}><StyleMoveIcon kind="bottom" /></button>
    <button type="button" title="按名称排序" aria-label="按名称排序" disabled={styles.length < 2} onClick={() => onMove("sort")}><StyleMoveIcon kind="sort" /></button>
  </>;
}

function StyleMoveIcon({ kind }: { kind: "up" | "down" | "top" | "bottom" | "sort" }) {
  const paths: Record<typeof kind, React.ReactNode> = {
    up: <path d="M3 8.5 7 4.5l4 4M7 5v6" />,
    down: <path d="M3 7.5 7 11.5l4-4M7 11V5" />,
    top: <><path d="M2 2.5h10M3.5 9.5 7 6l3.5 3.5M7 6.5v5" /></>,
    bottom: <><path d="M2 13.5h10M3.5 6.5 7 10l3.5-3.5M7 9.5v-5" /></>,
    sort: <><path d="M2 3.5h5M2 6.5h3.5M2 9.5h2M10 3v7m-2.5-2.5L10 10l2.5-2.5" /></>,
  };
  return <svg className="aeg-style-move-icon" width="14" height="14" viewBox="0 0 14 14" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[kind]}</svg>;
}

function ListActions({ side, count, onCross, onNew, onEdit, onCopy, onDelete, onImport }: {
  side: "current" | "storage"; count: number; onCross(side: "current" | "storage"): void; onNew(): void; onEdit(): void; onCopy(): void;
  onDelete(): void; onImport?: () => void;
}) {
  const label = side === "storage" ? "复制到当前脚本 →" : "← 复制到仓库";
  return <>
    <div className="aeg-style-manager-actions">
      <div className="aeg-style-manager-transfer-actions">
        <button type="button" className="btn aeg-style-cross-copy" disabled={!count} onClick={() => onCross(side)}>{label}</button>
        {onImport && <button type="button" className="btn aeg-style-import" onClick={onImport}>导入…</button>}
      </div>
      <div className="aeg-style-list-actions">
        <button type="button" className="btn" onClick={onNew}>新建</button>
        <button type="button" className="btn" disabled={count !== 1} onClick={onEdit}>编辑</button>
        <button type="button" className="btn" disabled={count !== 1} onClick={onCopy}>复制</button>
        <button type="button" className="btn" disabled={!count} onClick={onDelete}>删除</button>
      </div>
    </div>
  </>;
}

function PromptModal({ prompt, onAnswer }: { prompt: ManagerPrompt; onAnswer(value: string | PromptChoice | null): void }) {
  const [value, setValue] = useState(prompt.value);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const safeChoice = prompt.choices.find(choice => choice.value === "no" || choice.value === "cancel")?.value
    ?? prompt.choices[0]?.value;
  const firstSafeChoice = useRef<HTMLButtonElement>(null);
  useEffect(() => setValue(prompt.value), [prompt]);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    if (prompt.kind === "text") input.current?.focus();
    else firstSafeChoice.current?.focus();
    return () => { if (dialog.open) dialog.close(); };
  }, [prompt]);
  return <dialog ref={dialogRef} className="aeg-style-overlay-dialog aeg-style-prompt-dialog"
    aria-labelledby="aeg-style-prompt-title" onCancel={event => { event.preventDefault(); onAnswer(null); }}>
    <form className="aeg-style-prompt"
      onSubmit={event => { event.preventDefault(); onAnswer(value); }}>
      <h4 id="aeg-style-prompt-title">{prompt.title}</h4>
      <p>{prompt.message}</p>
      {prompt.kind === "text" ? <input ref={input} value={value} onChange={event => setValue(event.target.value)} /> : null}
      <footer>
        {prompt.kind === "text" ? <>
          <button type="button" className="btn" onClick={() => onAnswer(null)}>取消</button>
          <button type="submit" className="btn primary">确定</button>
        </> : prompt.choices.map(choice => <button key={choice.value} ref={choice.value === safeChoice ? firstSafeChoice : undefined} type="button"
          className={`btn ${choice.value === "yes" ? "primary" : ""}`} onClick={() => onAnswer(choice.value)}>{choice.label}</button>)}
      </footer>
    </form>
  </dialog>;
}

function ImportStyleSelection({ styles, selected, onToggle, onSelectAll, onSelectNone, onCancel, onImport }: {
  styles: readonly SharedAssStyle[]; selected: readonly string[]; onToggle(id: string): void;
  onSelectAll(): void; onSelectNone(): void; onCancel(): void; onImport(): void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const firstChoice = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    firstChoice.current?.focus();
    return () => { if (dialog.open) dialog.close(); };
  }, []);
  return <dialog ref={dialogRef} className="aeg-style-overlay-dialog aeg-style-prompt-dialog"
    aria-labelledby="aeg-style-import-title" onCancel={event => { event.preventDefault(); onCancel(); }}>
    <section className="aeg-style-prompt aeg-style-import-chooser">
      <h4 id="aeg-style-import-title">选择要导入的样式</h4>
      <div className="aeg-style-import-tools">
        <button type="button" className="btn" onClick={onSelectAll}>全选</button>
        <button type="button" className="btn" onClick={onSelectNone}>全不选</button>
        <span>{selected.length} / {styles.length}</span>
      </div>
      <div className="aeg-style-import-choices" role="group" aria-label="可导入样式">
        {styles.map((style, index) => <label key={style.id}>
          <input ref={index === 0 ? firstChoice : undefined} type="checkbox" checked={selected.includes(style.id)}
            onChange={() => onToggle(style.id)} />
          <span>{styleName(style) || "（未命名）"}</span>
        </label>)}
      </div>
      <footer>
        <button type="button" className="btn primary" disabled={!selected.length} onClick={onImport}>导入所选</button>
        <button type="button" className="btn" onClick={onCancel}>取消</button>
      </footer>
    </section>
  </dialog>;
}

function AegStyleEditorModal({ session, workingDocument, fonts, onCancel, onApply, onFinishStorage, onDone }: {
  session: EditSession; workingDocument: SharedSubtitleDocument; fonts: string[];
  onCancel(): void;
  onApply(session: EditSession, targetID: string | null, name: string, fields: Record<string, string>, workingDocument: SharedSubtitleDocument, isCurrent: () => boolean): Promise<{ styleID: string; document: SharedSubtitleDocument } | null>;
  onFinishStorage(document: SharedSubtitleDocument, styleID: string, isCurrent: () => boolean): Promise<void>;
  onDone(): Promise<void>;
}) {
  const [fields, setFields] = useState(() => normalizeAegStyleEditorFields(session.fields));
  const [installedFontFaces, setInstalledFontFaces] = useState<AegLocalFontFace[]>([]);
  const [fontListError, setFontListError] = useState("");
  const [targetID, setTargetID] = useState(session.styleID);
  const [working, setWorking] = useState(workingDocument);
  const previewPreferences = aegStyleEditorPreferencesStore.use(state => state);
  const [previewText, setPreviewText] = useState(previewPreferences.previewText);
  const [previewBackground, setPreviewBackground] = useState(previewPreferences.previewBackground);
  const [fontMenuOpen, setFontMenuOpen] = useState(false);
  const [fontQuery, setFontQuery] = useState("");
  const [fontActiveName, setFontActiveName] = useState<string | null>(null);
  const [previewViewport, setPreviewViewport] = useState(() => resolveAegStylePreviewViewport(640, 360));
  const [error, setError] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const fontListRequested = useRef(false);
  const fontComboRef = useRef<HTMLDivElement>(null);
  const fontListRef = useRef<HTMLDivElement>(null);
  const fontInput = useRef<HTMLInputElement>(null);
  const previewSurfaceRef = useRef<HTMLDivElement>(null);
  const previewCanvas = useRef<HTMLCanvasElement>(null);
  const previewRenderer = useRef<AegStylePreviewRenderer | null>(null);
  const [previewRendererReady, setPreviewRendererReady] = useState(false);
  const [previewRendererBusy, setPreviewRendererBusy] = useState(true);
  const [applying, setApplying] = useState(false);
  const applyOperation = useRef(0);
  const applyingRef = useRef(false);
  const previewFields = useMemo(() => ({
    ...fields,
    fontname: resolveAegSystemFontName(fields.fontname ?? "", installedFontFaces, fields.bold ?? "0"),
  }), [fields, installedFontFaces]);
  const previewAss = useMemo(() => buildAegStylePreviewAss(previewFields, previewText,
    previewViewport.playResX, previewViewport.playResY), [previewFields, previewText, previewViewport.playResX, previewViewport.playResY]);
  const latestPreviewAss = useRef(previewAss);
  const latestPreviewViewport = useRef(previewViewport);
  const [previewError, setPreviewError] = useState("");
  latestPreviewAss.current = previewAss;
  latestPreviewViewport.current = previewViewport;
  const palette = useMemo(() => [...new Set(working.styles.flatMap(style =>
    ["primarycolour", "secondarycolour", "outlinecolour", "backcolour"].map(key => style.fields[key]).filter(Boolean)))], [working]);
  const installedFontChoices = useMemo(() => getAegSystemFontFamilyChoicesFromFaces(installedFontFaces), [installedFontFaces]);
  const fontChoicesByName = useMemo(() => {
    const choices = new Map<string, (typeof installedFontChoices)[number]>();
    for (const choice of installedFontChoices) {
      for (const alias of [choice.displayName, ...choice.aliases]) {
        const key = alias.trim().toLocaleLowerCase();
        if (key && !choices.has(key)) choices.set(key, choice);
      }
    }
    return choices;
  }, [installedFontChoices]);
  const fontSuggestions = useMemo(() => {
    const suggestions = new Map<string, string>();
    for (const font of fonts) {
      const trimmed = font.trim();
      const key = trimmed.toLocaleLowerCase();
      if (key && !fontChoicesByName.has(key) && !suggestions.has(key)) suggestions.set(key, trimmed);
    }
    for (const choice of installedFontChoices) {
      const key = choice.displayName.toLocaleLowerCase();
      if (key) suggestions.set(key, choice.displayName);
    }
    return [...suggestions.values()].sort((left, right) => left.localeCompare(right));
  }, [fonts, fontChoicesByName, installedFontChoices]);
  const visibleFontSuggestions = useMemo(() => {
    const query = fontQuery.trim().toLocaleLowerCase();
    return query ? fontSuggestions.filter(font => font.toLocaleLowerCase().includes(query)
      || (getAegSystemFontFamilyChoiceForName(font, installedFontChoices, fields.bold)?.aliases ?? [])
        .some(alias => alias.toLocaleLowerCase().includes(query))) : fontSuggestions;
  }, [fields.bold, fontQuery, fontSuggestions, installedFontChoices]);
  const fontActiveIndex = fontActiveName === null ? -1 : visibleFontSuggestions.indexOf(fontActiveName);
  const fontInputValue = fontMenuOpen && fontQuery
    ? fontQuery
    : getAegSystemFontFamilyChoiceForName(fields.fontname ?? "", installedFontChoices, fields.bold)?.displayName
      ?? fields.fontname ?? "";
  const setField = (name: string, value: string) => setFields(current => ({ ...current, [name]: value }));

  function matchingFontSuggestion(font: string, value: string) {
    const optionChoice = getAegSystemFontFamilyChoiceForName(font, installedFontChoices, fields.bold);
    const valueChoice = getAegSystemFontFamilyChoiceForName(value, installedFontChoices, fields.bold);
    return optionChoice || valueChoice
      ? optionChoice?.displayName === valueChoice?.displayName
      : font.trim().toLocaleLowerCase() === value.trim().toLocaleLowerCase();
  }

  function openFontList() {
    setFontQuery("");
    setFontMenuOpen(true);
    const currentChoice = getAegSystemFontFamilyChoiceForName(previewFields.fontname, installedFontChoices, fields.bold);
    const currentFont = currentChoice?.displayName
      ?? fontSuggestions.find(font => font.toLocaleLowerCase() === previewFields.fontname.toLocaleLowerCase());
    setFontActiveName(currentFont ?? fontSuggestions[0] ?? null);
    void browseSystemFonts();
  }

  function selectFont(font: string) {
    setField("fontname", font);
    setFontQuery("");
    setFontMenuOpen(false);
    fontInput.current?.focus();
  }

  function handleFontKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!fontListRequested.current) void browseSystemFonts();
      if (!visibleFontSuggestions.length) {
        setFontMenuOpen(true);
        setFontActiveName(null);
        return;
      }
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = fontMenuOpen && fontActiveIndex >= 0
        ? (fontActiveIndex + delta + visibleFontSuggestions.length) % visibleFontSuggestions.length
        : delta > 0 ? 0 : visibleFontSuggestions.length - 1;
      setFontMenuOpen(true);
      setFontActiveName(visibleFontSuggestions[nextIndex] ?? null);
      return;
    }
    if (event.key === "Enter" && fontMenuOpen) {
      event.preventDefault();
      const font = visibleFontSuggestions[fontActiveIndex];
      if (font) selectFont(font);
      return;
    }
    if (event.key === "Escape" && fontMenuOpen) {
      event.preventDefault();
      setFontMenuOpen(false);
      setFontQuery("");
    }
  }

  useLayoutEffect(() => {
    const surface = previewSurfaceRef.current;
    if (!surface) return;
    const measure = () => {
      const width = surface.clientWidth;
      const height = surface.clientHeight;
      if (width <= 0 || height <= 0) return;
      const next = resolveAegStylePreviewViewport(width, height, window.devicePixelRatio);
      setPreviewViewport(current => current.width === next.width && current.height === next.height ? current : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(surface);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  useEffect(() => {
    if (!fontMenuOpen || fontActiveIndex < 0) return;
    document.getElementById(`aeg-style-font-option-${fontActiveIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [fontActiveIndex, fontMenuOpen, visibleFontSuggestions]);

  useLayoutEffect(() => {
    if (!fontMenuOpen) return;
    const combo = fontComboRef.current;
    const columns = combo?.closest<HTMLElement>(".aeg-style-editor-columns");
    const list = fontListRef.current;
    if (!combo || !columns || !list) return;

    const updateMaxHeight = () => {
      const comboRect = combo.getBoundingClientRect();
      const columnsRect = columns.getBoundingClientRect();
      const availableHeight = columnsRect.bottom - comboRect.bottom - 5;
      list.style.maxHeight = `${Math.min(220, Math.max(0, availableHeight))}px`;
    };
    updateMaxHeight();
    const observer = new ResizeObserver(updateMaxHeight);
    observer.observe(combo);
    observer.observe(columns);
    columns.addEventListener("scroll", updateMaxHeight, { passive: true });
    window.addEventListener("resize", updateMaxHeight);
    return () => {
      observer.disconnect();
      columns.removeEventListener("scroll", updateMaxHeight);
      window.removeEventListener("resize", updateMaxHeight);
    };
  }, [fontMenuOpen]);

  useEffect(() => {
    if (!fontMenuOpen || !visibleFontSuggestions.length) return;
    const activeName = resolveAegSystemFontActiveName(
      fields.fontname, fields.bold, installedFontChoices, visibleFontSuggestions, fontActiveName,
    );
    if (activeName !== fontActiveName) setFontActiveName(activeName);
  }, [fields.bold, fields.fontname, fontActiveName, fontMenuOpen, fontQuery, installedFontChoices, visibleFontSuggestions]);

  useEffect(() => {
    let cancelled = false;
    const access = window as Window & AegLocalFontAccess;
    void getGrantedAegSystemFontFaces(access, async () => {
      if (!navigator.permissions?.query) return "denied";
      const permission = await navigator.permissions.query({ name: "local-fonts" as PermissionName });
      return permission.state;
    }).then(faces => {
      if (!cancelled) setInstalledFontFaces(faces);
    }).catch(() => {
      // Opening the editor never prompts; the explicit font picker can still request access.
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => () => { applyOperation.current++; }, []);

  async function browseSystemFonts() {
    if (fontListRequested.current) return;
    try {
      const faces = [...await (window as Window & AegLocalFontAccess).queryLocalFonts?.() ?? []];
      fontListRequested.current = true;
      setInstalledFontFaces(faces);
      setFontListError(faces.length ? "" : "本机字体列表不可用；仍可直接输入字体名称。");
    } catch {
      setFontListError("未能读取本机字体列表；仍可直接输入字体名称。");
    }
    fontInput.current?.focus();
  }

  const dialogRef = useRef<HTMLDialogElement>(null);
  const editorDrag = useAegStyleDialogDrag(dialogRef);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    nameInput.current?.focus();
    nameInput.current?.select();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  useEffect(() => {
    const canvas = previewCanvas.current;
    if (!canvas) return;
    let cancelled = false;
    let created: AegStylePreviewRenderer | null = null;
    void createAegStylePreviewRenderer(canvas, latestPreviewAss.current).then(renderer => {
      if (cancelled) { void renderer.destroy(); return; }
      created = renderer;
      previewRenderer.current = renderer;
      setPreviewError("");
      const viewport = latestPreviewViewport.current;
      return renderer.setTrack(latestPreviewAss.current, viewport.width, viewport.height)
        .then(() => {
          if (!cancelled) {
            setPreviewRendererReady(true);
            setPreviewRendererBusy(false);
          }
        });
    }).catch(() => { if (!cancelled) setPreviewError("样式预览初始化失败"); });
    return () => {
      cancelled = true;
      if (previewRenderer.current === created) previewRenderer.current = null;
      if (created) void created.destroy();
    };
  }, []);

  useEffect(() => {
    const renderer = previewRenderer.current;
    if (!renderer || !previewRendererReady) return;
    let cancelled = false;
    const family = previewFields.fontname?.trim() ?? "";
    const familyIsInstalled = hasAegSystemFontName(installedFontFaces, family);
    setPreviewRendererBusy(true);
    void (async () => {
      if (familyIsInstalled) {
        try {
          await renderer.loadFontFamily(family, () => getAegSystemFontBytes(installedFontFaces, family));
        } catch {
          // Keep the draft preview current with its existing fallback if font loading fails.
        }
      }
      if (!cancelled) {
        await renderer.setTrack(previewAss, previewViewport.width, previewViewport.height);
        if (!cancelled) setPreviewRendererBusy(false);
      }
    })().catch(() => {
      if (!cancelled) {
        setPreviewError("样式预览更新失败");
        setPreviewRendererBusy(false);
      }
    });
    return () => { cancelled = true; };
  }, [previewFields.fontname, installedFontFaces, previewAss, previewRendererReady, previewViewport.height, previewViewport.width]);

  function validate(): string | null {
    if (!fields.name?.trim()) return "样式名称不能为空";
    const limits: Record<string, [number, number]> = {
      fontsize: [0, 10000], outline: [0, 1000], shadow: [0, 1000], scalex: [0, 10000], scaley: [0, 10000],
      angle: [-360, 360], spacing: [0, 1000], marginl: [-9999, 99999], marginr: [-9999, 99999], marginv: [-9999, 99999],
    };
    for (const [key, [min, max]] of Object.entries(limits)) {
      const value = Number(fields[key]);
      if (!Number.isFinite(value) || value < min || value > max) return `${key} 超出允许范围 ${min}…${max}`;
    }
    const collision = working.styles.find(style => style.id !== targetID && styleNameKey(styleName(style)) === styleNameKey(fields.name));
    if (collision) return `样式“${fields.name}”已经存在`;
    return null;
  }

  async function apply(close: boolean) {
    if (applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    const operation = ++applyOperation.current;
    const isCurrent = () => applyOperation.current === operation;
    setError("");
    const validation = validate();
    if (validation) {
      setError(validation);
      applyingRef.current = false;
      setApplying(false);
      return;
    }
    try {
      const appliedFields = {
        ...fields,
        fontname: resolveAegSystemFontName(fields.fontname ?? "", installedFontFaces, fields.bold ?? "0"),
      };
      let fontBytes: Uint8Array[] = [];
      let fontRegistrationFailed = false;
      if (session.side === "current" && hasAegSystemFontName(installedFontFaces, appliedFields.fontname ?? "")) {
        try { fontBytes = await getAegSystemFontBytes(installedFontFaces, appliedFields.fontname ?? ""); }
        catch { fontRegistrationFailed = true; }
      }
      if (!isCurrent()) return;
      const result = await onApply(session, targetID, fields.name, appliedFields, working, isCurrent);
      if (!isCurrent() || !result) return;
      setTargetID(result.styleID);
      setWorking(result.document);
      if (session.side === "current" && fontBytes.length) {
        try {
          await registerSubtitleSystemFont(appliedFields.fontname ?? "", fontBytes, installedFontFaces);
          if (!isCurrent()) return;
          syncSubs();
        } catch {
          if (!isCurrent()) return;
          fontRegistrationFailed = true;
        }
      } else if (session.side === "current" && hasAegSystemFontName(installedFontFaces, appliedFields.fontname ?? "") && !fontBytes.length) {
        fontRegistrationFailed = true;
      }
      if (!isCurrent()) return;
      if (fontRegistrationFailed) toast("字体数据无法读取或注册；样式已保存，预览将使用可用字体。可继续手动输入字体名称。");
      if (close) {
        if (session.side === "storage") {
          await onFinishStorage(result.document, result.styleID, isCurrent);
          if (!isCurrent()) return;
        }
        saveAegStyleEditorPreferences({ previewText });
        await onDone();
      }
    } catch (cause) { if (isCurrent()) setError(errorText(cause)); }
    finally {
      if (isCurrent()) {
        applyingRef.current = false;
        setApplying(false);
      }
    }
  }

  function cancel() {
    applyOperation.current++;
    applyingRef.current = false;
    saveAegStyleEditorPreferences({ previewText });
    onCancel();
  }
  function flags() {
    return [["bold", "粗体"], ["italic", "斜体"], ["underline", "下划线"], ["strikeout", "删除线"]] as const;
  }
  const colors = [
    ["primarycolour", "主要颜色"], ["secondarycolour", "次要颜色"], ["outlinecolour", "边框"], ["backcolour", "阴影"],
  ] as const;

  return <dialog ref={dialogRef} className="aeg-style-overlay-dialog aeg-style-editor-dialog"
    aria-labelledby="aeg-style-editor-title" onCancel={event => { event.preventDefault(); cancel(); }}>
    <section className="aeg-style-editor">
      <header data-aeg-style-dialog-drag-handle="" {...editorDrag}>
        <span aria-hidden="true" data-aeg-style-dialog-drag-grip="left" className="aeg-style-dialog-drag-grip left" />
        <h3 id="aeg-style-editor-title" data-aeg-style-dialog-drag-title="">{session.mode === "new" ? "新建样式" : session.mode === "copy" ? "复制样式" : "编辑样式"}</h3>
        <span aria-hidden="true" data-aeg-style-dialog-drag-grip="right" className="aeg-style-dialog-drag-grip right" />
        <button type="button" className="x-close" aria-label="关闭样式编辑器" onClick={cancel}>✕</button></header>
      <div className="aeg-style-editor-columns">
        <div className="aeg-style-editor-side">
          <fieldset className="aeg-style-editor-group aeg-style-name-group">
            <legend>样式名称</legend>
            <input ref={nameInput} aria-label="样式名称" value={fields.name ?? ""} onChange={event => setField("name", event.target.value)} />
          </fieldset>
          <fieldset className="aeg-style-editor-group aeg-style-font-group">
            <legend>字体</legend>
            <div className="aeg-style-font-size-row">
              <div className="aeg-style-font-combo-row">
                <div ref={fontComboRef} className="aeg-style-font-combo-wrap" onBlur={event => {
                  if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                    setFontMenuOpen(false);
                    setFontQuery("");
                  }
                }}>
                  <div className="aeg-style-font-combo-control">
                    <input ref={fontInput} role="combobox" aria-label="字体" aria-autocomplete="list"
                      aria-expanded={fontMenuOpen} aria-controls="aeg-style-font-listbox"
                      aria-activedescendant={fontMenuOpen && fontActiveIndex >= 0 ? `aeg-style-font-option-${fontActiveIndex}` : undefined}
                      autoComplete="off" value={fontInputValue}
                      onChange={event => {
                        const query = event.target.value;
                        if (!fontMenuOpen && !fontListRequested.current) void browseSystemFonts();
                        setField("fontname", query);
                        setFontQuery(query);
                        setFontActiveName(null);
                        setFontMenuOpen(true);
                      }} onKeyDown={handleFontKeyDown} />
                    <button type="button" className="aeg-style-font-toggle" aria-label="展开字体列表"
                      title="展开当前文档、样式仓库和已读取的本机字体" aria-expanded={fontMenuOpen}
                      onClick={() => fontMenuOpen ? setFontMenuOpen(false) : openFontList()}>
                      <span aria-hidden="true">▾</span>
                    </button>
                    {fontMenuOpen && <div ref={fontListRef} id="aeg-style-font-listbox" className="aeg-style-font-listbox" role="listbox" aria-label="字体列表">
                      {visibleFontSuggestions.length ? visibleFontSuggestions.map((font, index) => <div key={font}
                        id={`aeg-style-font-option-${index}`} role="option" aria-selected={matchingFontSuggestion(font, previewFields.fontname)}
                        className={index === fontActiveIndex ? "active" : ""}
                        onPointerDown={event => event.preventDefault()} onClick={() => selectFont(font)}>
                        {font}
                      </div>)
                        : <p className="aeg-style-font-empty">没有匹配字体；仍可直接输入字体名称。</p>}
                    </div>}
                  </div>
                </div>
              </div>
              <NumberEdit field="fontsize" label="字号" value={fields.fontsize} min={0} max={10000} minimumFractionDigits={0} showSpinButtons onChange={value => setField("fontsize", value)} />
            </div>
            {fontListError && <small className="aeg-style-font-error" role="status">{fontListError}</small>}
            <div className="aeg-style-flags">{flags().map(([key, label]) => <label key={key}>
              <input type="checkbox" checked={fields[key] !== "0"} onChange={event => setField(key, event.target.checked ? "-1" : "0")} />{label}
          </label>)}</div>
          </fieldset>
          <fieldset className="aeg-style-editor-group aeg-style-color-group">
            <legend>颜色</legend>
            <div className="aeg-style-colors">{colors.map(([key, label]) => <div key={key}>
              <ColorField label={label} value={fields[key] || "&H00000000"} palette={palette} aegDialog onInput={value => setField(key, value)} />
            </div>)}</div>
          </fieldset>
          <div className="aeg-style-editor-bottom">
            <fieldset className="aeg-style-editor-group aeg-style-margin-group">
              <legend>边距</legend>
              <div className="aeg-style-margins">
                <NumberEdit field="marginl" label="左边距" value={fields.marginl} min={-9999} max={99999} minimumFractionDigits={0} showSpinButtons onChange={value => setField("marginl", value)} />
                <NumberEdit field="marginr" label="右边距" value={fields.marginr} min={-9999} max={99999} minimumFractionDigits={0} showSpinButtons onChange={value => setField("marginr", value)} />
                <NumberEdit field="marginv" label="垂直边距" value={fields.marginv} min={-9999} max={99999} minimumFractionDigits={0} showSpinButtons onChange={value => setField("marginv", value)} />
              </div>
            </fieldset>
            <fieldset className="aeg-style-editor-group aeg-style-alignment-group">
              <legend>对齐方式</legend>
              <AlignmentGrid value={Number(fields.alignment || 2)} onChange={value => setField("alignment", String(value))} />
            </fieldset>
          </div>
        </div>
        <div className="aeg-style-editor-side aeg-style-editor-side-right">
          <fieldset className="aeg-style-editor-group aeg-style-outline-group">
            <legend>边框</legend>
            <div className="aeg-style-outline-controls">
              <NumberEdit field="outline" label="边框" value={fields.outline} min={0} max={1000} step="0.1" minimumFractionDigits={1} showSpinButtons onChange={value => setField("outline", value)} />
              <NumberEdit field="shadow" label="阴影" value={fields.shadow} min={0} max={1000} step="0.1" minimumFractionDigits={1} showSpinButtons onChange={value => setField("shadow", value)} />
              <label className="aeg-style-checkbox" title="使用不透明方框代替文字描边">
                <input type="checkbox" aria-label="不透明背景" checked={fields.borderstyle === "3"}
                  onChange={event => setField("borderstyle", event.target.checked ? "3" : "1")} />
                不透明背景
              </label>
            </div>
          </fieldset>
          <fieldset className="aeg-style-editor-group aeg-style-misc-group">
            <legend>杂项</legend>
            <div className="aeg-style-misc-row">
              <NumberEdit field="scalex" label="水平缩放%:" value={fields.scalex} min={0} max={10000} minimumFractionDigits={0} showSpinButtons onChange={value => setField("scalex", value)} />
              <NumberEdit field="scaley" label="垂直缩放%:" value={fields.scaley} min={0} max={10000} minimumFractionDigits={0} showSpinButtons onChange={value => setField("scaley", value)} />
            </div>
            <div className="aeg-style-misc-row">
              <NumberEdit field="angle" label="旋转:" value={fields.angle} min={-360} max={360} minimumFractionDigits={0} showSpinButtons onChange={value => setField("angle", value)} />
              <NumberEdit field="spacing" label="间距:" value={fields.spacing} min={0} max={1000} step="0.1" minimumFractionDigits={1} showSpinButtons onChange={value => setField("spacing", value)} />
            </div>
            <label className="aeg-style-encoding-row"><span>编码:</span><select value={fields.encoding} onChange={event => setField("encoding", event.target.value)}>
              {AEG_STYLE_ENCODING_OPTIONS.map(([value, label]) => <option key={value} value={value}>{value} - {label}</option>)}
            </select></label>
          </fieldset>
          <fieldset className="aeg-style-editor-group aeg-style-preview">
            <legend>预览</legend>
            <div className="aeg-style-preview-viewport" ref={previewSurfaceRef} aria-busy={previewRendererBusy || !previewRendererReady ? true : undefined}
              style={{ backgroundColor: previewBackground }}>
              <canvas ref={previewCanvas} width={640} height={360} aria-label="libass 样式预览" />
            </div>
            <div className="aeg-style-preview-controls">
              <label className="aeg-style-preview-text">预览文字<input value={previewText} onChange={event => setPreviewText(event.target.value)} /></label>
              <label className="aeg-style-preview-background"><span>背景</span><input type="color" value={previewBackground} onChange={event => {
                setPreviewBackground(event.target.value);
                saveAegStyleEditorPreferences({ previewBackground: event.target.value });
              }} /></label>
            </div>
            {previewError && <small role="alert">{previewError}</small>}
          </fieldset>
        </div>
      </div>
      {error && <p className="aeg-style-editor-error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="btn" onClick={() => void Browser.OpenURL(HELP_URL).catch(() => window.open(HELP_URL, "_blank", "noopener,noreferrer"))}>帮助</button>
        <span />
        <button type="button" className="btn primary" disabled={applying} onClick={() => void apply(true)}>确定</button>
        <button type="button" className="btn" onClick={cancel}>取消</button>
        <button type="button" className="btn" disabled={applying} onClick={() => void apply(false)}>应用</button>
      </footer>
    </section>
  </dialog>;
}

export function NumberEdit({ field, label, value, min, max, step = "1", minimumFractionDigits = 0, showSpinButtons = false, onChange }: {
  field: string; label: string; value: string | undefined; min: number; max: number; step?: string; minimumFractionDigits?: number;
  showSpinButtons?: boolean; onChange(value: string): void;
}) {
  const [editing, setEditing] = useState(false);
  const [edited, setEdited] = useState(false);
  const displayValue = (editing && edited) || value?.trim() === ""
    ? value ?? "0"
    : formatAegStyleNumberDisplay(value, minimumFractionDigits);
  const adjust = (direction: -1 | 1) => {
    onChange(adjustAegStyleNumber(value, direction, step, min, max, minimumFractionDigits));
  };
  return <div className="aeg-style-number" data-field={field}>
    <label htmlFor={`aeg-style-number-${field}`}>{label}</label>
    <div className="aeg-style-number-control">
      <input id={`aeg-style-number-${field}`} type="number" value={displayValue} min={min} max={max} step={step}
        data-minimum-fraction-digits={minimumFractionDigits}
        onFocus={() => { setEditing(true); setEdited(false); }} onBlur={() => { setEditing(false); setEdited(false); }}
        onChange={event => { setEdited(true); onChange(event.target.value); }} />
      {showSpinButtons && <span className="aeg-style-number-spinbuttons">
        <button type="button" aria-label={`${label.replace(/[:：]$/, "")}增加`} title="增加"
          disabled={!canAdjustAegStyleNumber(value, 1, min, max)} onClick={() => adjust(1)}><span aria-hidden="true">▲</span></button>
        <button type="button" aria-label={`${label.replace(/[:：]$/, "")}减少`} title="减少"
          disabled={!canAdjustAegStyleNumber(value, -1, min, max)} onClick={() => adjust(-1)}><span aria-hidden="true">▼</span></button>
      </span>}
    </div>
  </div>;
}

function AlignmentGrid({ value, onChange }: { value: number; onChange(value: number): void }) {
  return <div className="aeg-style-alignment" role="radiogroup" aria-label="对齐方式">
    {[7, 8, 9, 4, 5, 6, 1, 2, 3].map(number => <label key={number} title={`对齐 ${number}`}>
      <input type="radio" name="aeg-style-alignment" value={number} checked={value === number}
        onChange={() => onChange(number)} />
      <span>{number}</span>
    </label>)}
  </div>;
}
