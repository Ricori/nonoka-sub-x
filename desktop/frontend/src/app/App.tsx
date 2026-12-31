import type { AssOpenPlan } from "../subtitles/ass/opened.ts";
import { addSubtitles, assTracks, rowTracks } from "../subtitles/addTracks.ts";
import { styleSheetText } from "../subtitles/document.ts";
import { reportStartFailure } from "../bridge/wails.ts";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Events } from "@wailsio/runtime";
import type { Snapshot as SidecarSnapshot } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/sidecar/models.js";
import { mediaLibrary } from "../bridge/library.ts";
import type { CacheStatus, ImportResult, MediaEntry } from "../bridge/library.ts";
import type { RelocationProgress, StorageDestination, StorageStatus, StorageTarget } from "../bridge/storage.ts";
import { storageLocations } from "../bridge/storage.ts";
import { cloudAccount, cloudErrorText, cloudLibraryOf, hasCloudSubtitles } from "../bridge/cloud.ts";
import type { CloudEntry, CloudSession } from "../bridge/cloud.ts";
import { fineSubSettings } from "../bridge/settings.ts";
import type { FineSubSettingsState } from "../bridge/settings.ts";
import { fineSubRuntime } from "../bridge/runtime.ts";
import type { OptionalLayerId, PythonBootstrapState, RuntimeCleanupPlan, RuntimeInstallTarget, RuntimeLayerId, RuntimeProvisionState } from "../bridge/runtime.ts";
import { desktopPreferences } from "../bridge/preferences.ts";
import { desktopTaskHistory } from "../bridge/taskHistory.ts";
import { desktopPlugins, mountedTools } from "../bridge/plugins.ts";
import type { InstalledPlugin, MountedPluginTool } from "../bridge/plugins.ts";
import { desktopWindows } from "../bridge/windows.ts";
import { localProviderBridge, sidecarStatus } from "../bridge/wails.ts";
import { desktopBatchQueue } from "../bridge/batchQueue.ts";
import { BatchQueue, batchRemaining, type BatchHost } from "../home/batchQueue.ts";
import { planRemoval, removalBlocked, runRemoval } from "../home/libraryRemoval.ts";
import { executionModeFor } from "../home/defaultRequest.ts";
import { prepareWorkbenchTask, startTranscriptionTask } from "./startTranscriptionTask.ts";
import { importWorkbenchAxis } from "./importWorkbenchAxis.ts";
import { CloudExecutionProvider, isRelayTaskId } from "../providers/cloudProvider.ts";
import { LocalExecutionProvider } from "../providers/localProvider.ts";
import type { Capabilities, TaskAxis, TaskRequest, TaskSnapshot } from "../providers/types.ts";
import { assStyles } from "../bridge/assStyles.ts";
import { documents } from "../bridge/documents.ts";
import { CloseDialog } from "../components/CloseDialog.tsx";
import { MediaDialog } from "../components/MediaDialog.tsx";
import type { NoticeTone } from "../components/Notice.tsx";
import { TranscriptionDialog } from "../components/TranscriptionDialog.tsx";
import { AXIS_FILE_ACCEPT, AssImportDialog, pickFile, readAxisSource, sourceAxis, type AssImportMode, type AxisSource } from "../components/AssImportDialog.tsx";
import { UpdateButton, UpdateOverlay, useSelfUpdate } from "../components/UpdateCenter.tsx";
import { WindowDropOverlay } from "../components/WindowDropOverlay.tsx";
import type { DroppedFiles } from "./droppedFiles.ts";
import { AccountPage } from "../pages/AccountPage.tsx";
import { AboutPage } from "../pages/AboutPage.tsx";
import { AdminUsersPage } from "../pages/AdminUsersPage.tsx";
import { SettingsPage, type SettingsAnchor } from "../pages/SettingsPage.tsx";
import type { EditorMode } from "../editor/mode.ts";
import { shouldAutoCompleteExistingUser } from "../components/onboarding.ts";
import { BOOST_ENGINE, engineChoices } from "../components/engineChoices.ts";
import { DEFAULT_TRANSCRIPTION_ENGINE } from "../providers/types.ts";
import { KnowledgePage } from "../pages/KnowledgePage.tsx";
import { TasksPage } from "../pages/TasksPage.tsx";
import { LibraryPage } from "../pages/LibraryPage.tsx";
import { BatchPage } from "../pages/BatchPage.tsx";
import { PluginManagerPage } from "../plugins/PluginManagerPage.tsx";
import { PluginPageHost } from "../plugins/PluginPageHost.tsx";
import { formatSize, parseTaskHistory, taskStateLabel } from "./format.ts";
import { activeTasksByMedia, applyActiveTaskSnapshots, countActiveTasks, reconcileTaskHistory, tasksToKeep } from "./taskHistory.ts";
import { createEditorOpenQueue, openEditorAndWaitForReady } from "./editorOpenQueue.ts";
import { applyTheme, initialTheme } from "./theme.ts";
import type { CloudSyncState, DialogState, ExecutionMode, LibraryFilter, LibraryItem, LoadState, NavigationSection, Section, SortMode, TaskHistoryEntry, Theme, ViewMode } from "./types.ts";
import { activeStates, recoverableStates, taskHistoryLimit } from "./types.ts";

const taskPollIntervalMs = 10_000;
const batchTickIntervalMs = 3_000;
// The batch settings are laid out before any video is picked.
const noMedia = { id: "", title: "", sourcePath: "", fingerprint: "", duration: 0 } as MediaEntry;
// Reconnect attempts while the local sidecar is not answering.
const sidecarRetryIntervalMs = 4_000;
// Cloud library revalidation: a quiet background listing while the window is
// visible, sooner while the account has work running or the backend is
// unreachable, and on focus once the last attempt is this old.
const cloudPollIntervalMs = 60_000;
const cloudBusyPollIntervalMs = 20_000;
const cloudOfflinePollIntervalMs = 15_000;
const focusRevalidateMs = 10_000;
const syncRetryBackoffMs = [60_000, 300_000, 900_000, 3_600_000];
const isPermanentSyncFailure = (detail: string) =>
  /cloud HTTP (400|411|413|422)\b/.test(detail)
  || detail.includes("这个任务是旧版本生成的，无法同步")
  || detail.includes("exceed the sync limit");
// Attempts per cloud cover before it is left blank for the session.
const cloudCoverAttemptLimit = 3;

function openEditorWindowAndWaitForReady(mediaID: string, editorMode: EditorMode): Promise<void> {
  return openEditorAndWaitForReady(
    () => desktopWindows.openEditor(mediaID),
    (ready, closed) => {
      const offReady = Events.On("editor:document-ready", event => {
        const data = event.data;
        if (!data || typeof data !== "object") return;
        const readyDocument = data as { media_id?: unknown; document_id?: unknown; editor_mode?: unknown };
        if (readyDocument.media_id === mediaID && readyDocument.document_id === mediaID
          && readyDocument.editor_mode === editorMode) ready();
      });
      const offClosed = Events.On("editor:closed", event => {
        if (event.data === mediaID) closed();
      });
      return () => {
        offReady();
        offClosed();
      };
    },
  );
}

/** Form-style pages read better as one left-aligned column than stretched across a wide window. */
const narrowSections = new Set<Section>(["keys", "plugins", "account", "adminUsers"]);

const errorText = (value: unknown) => value instanceof Error ? value.message : String(value ?? "");
// What a local cover was cut from: a relink or a re-import changes it, and only
// then is the cached data URL out of date.
const coverVersion = (entry: MediaEntry) => `${entry.sourcePath}|${entry.size}`;

/** Page notices carry their own tone so a completed action does not read as a
    warning. The helpers are module level, keeping setState callers dependency free. */
type PageNotice = { text: string; tone: NoticeTone };
const noNotice: PageNotice = { text: "", tone: "warn" };
const warnNotice = (text: string): PageNotice => ({ text, tone: "warn" });
const okNotice = (text: string): PageNotice => ({ text, tone: "success" });

const samePath = (left: string, right: string) =>
  left.replace(/[\\/]+$/, "").toLowerCase() === right.replace(/[\\/]+$/, "").toLowerCase();

function withRelocatedDirectory(status: StorageStatus | null, progress: RelocationProgress): StorageStatus | null {
  if (!status?.locations || !progress.destination) return status;
  return {
    ...status,
    locations: status.locations.map((location) =>
      location.target === progress.target
        ? { ...location, directory: progress.destination, custom: !samePath(progress.destination, location.default), missing: false }
        : location,
    ),
  };
}

function NavIcon({ kind }: { kind: NavigationSection }) {
  const paths = {
    knowledge: "M12 5v15M3 4h5a4 4 0 0 1 4 2 4 4 0 0 1 4-2h5v15h-5a4 4 0 0 0-4 2 4 4 0 0 0-4-2H3Z",
    library: "M4 6.5h16M6 3h12a2 2 0 0 1 2 2v14H4V5a2 2 0 0 1 2-2Zm3 7h6m-6 4h4",
    tasks: "M5 4h14v16H5zM8 8h8m-8 4h8m-8 4h5",
    batch: "M4 6h2m3 0h11M4 12h2m3 0h11M4 18h2m3 0h11",
    plugins: "M8 3v4m8-4v4M6 7h12v4a6 6 0 0 1-5 5.9V21h-2v-4.1A6 6 0 0 1 6 11V7Z",
    adminUsers: "M9 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm-6 8a6 6 0 0 1 12 0M16 5a3.5 3.5 0 0 1 0 6.5M18 14a6 6 0 0 1 3 5.5",
    settings:
      "M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Zm0-5v2m0 13v2m8.5-8.5h-2m-13 0h-2m15-6.5-1.4 1.4M6.9 17.1l-1.4 1.4m13 0-1.4-1.4M6.9 6.9 5.5 5.5",
    about: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-10v6m0-10v.01",
  } as const;
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={paths[kind]} />
    </svg>
  );
}

function PluginToolIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h10v5l3 3-3 3v5H7v-5l-3-3 3-3V4Zm3 4h4m-4 4h4m-4 4h4" /></svg>;
}

export default function App() {
  const localProvider = useMemo(() => new LocalExecutionProvider(localProviderBridge), []);
  const cloudProvider = useMemo(() => new CloudExecutionProvider(cloudAccount), []);
  const [section, setSection] = useState<Section>("library");
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]);
  const [activePluginTool, setActivePluginTool] = useState<{ pluginId: string; toolId: string } | null>(null);
  const [pluginBusy, setPluginBusy] = useState("");
  const [pluginMessage, setPluginMessage] = useState("");
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>("all");
  const [sortMode, setSortMode] = useState<SortMode>("recent");
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [query, setQuery] = useState("");
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [sidecar, setSidecar] = useState<SidecarSnapshot | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [message, setMessage] = useState("");
  const [media, setMedia] = useState<MediaEntry[]>([]);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const [cloudThumbnails, setCloudThumbnails] = useState<Record<string, string>>({});
  const [adoptFailed, setAdoptFailed] = useState<ReadonlySet<string>>(() => new Set());
  const [manualAdoptingMedia, setManualAdoptingMedia] = useState<ReadonlySet<string>>(() => new Set());
  const [adoptingCloud, setAdoptingCloud] = useState<ReadonlySet<string>>(() => new Set());
  const [reclaimingMedia, setReclaimingMedia] = useState<ReadonlySet<string>>(() => new Set());
  const [libraryBusy, setLibraryBusy] = useState(false);
  const [libraryMessage, setLibraryMessage] = useState<PageNotice>(noNotice);
  const [cacheStatus, setCacheStatus] = useState<CacheStatus | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [cacheMessage, setCacheMessage] = useState("");
  const [storageStatus, setStorageStatus] = useState<StorageStatus | null>(null);
  const [storageProgress, setStorageProgress] = useState<RelocationProgress | null>(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageMessage, setStorageMessage] = useState("");
  // 迁移进度以 storage:progress 事件为准；这两个序号用来丢弃晚到的旧结果。
  const storageEventSeq = useRef(0);
  const storageStatusSeq = useRef(0);
  const [taskHistory, setTaskHistory] = useState<TaskHistoryEntry[]>([]);
  const [taskHistoryMessage, setTaskHistoryMessage] = useState<PageNotice>(noNotice);
  const activeTaskByMedia = useMemo(() => activeTasksByMedia(taskHistory), [taskHistory]);
  const [settings, setSettings] = useState<FineSubSettingsState | null>(null);
  const [runtimeProvision, setRuntimeProvision] = useState<RuntimeProvisionState | null>(null);
  // 「清理未使用的」现在会删什么，以当前转写引擎为准（WP-UI）；服务未连接时为 null。
  const [cleanupPlan, setCleanupPlan] = useState<RuntimeCleanupPlan | null>(null);
  // Failures of the install/cancel/remove actions used to land in `message`,
  // which the runtime page only renders while capabilities are missing — so a
  // refused removal looked like a page that simply did not react.
  const [provisionMessage, setProvisionMessage] = useState("");
  const [dismissedProvisionJobKey, setDismissedProvisionJobKey] = useState("");
  const provisionJobKey = runtimeProvision?.job && runtimeProvision.job.state !== "running" && runtimeProvision.job.message
    ? `${runtimeProvision.job.state}|${runtimeProvision.job.target}|${runtimeProvision.job.resource}|${runtimeProvision.job.stage}|${runtimeProvision.job.message}`
    : "";
  const provisionJobDismissed = Boolean(provisionJobKey && dismissedProvisionJobKey === provisionJobKey);
  const provisionJobKeyRef = useRef(provisionJobKey);
  provisionJobKeyRef.current = provisionJobKey;
  // The engine new tasks run on, chosen on the settings page (desktop preferences, WP6).
  const [transcriptionEngine, setTranscriptionEngine] = useState(DEFAULT_TRANSCRIPTION_ENGINE);
  const [editorMode, setEditorMode] = useState<EditorMode>("nnk");
  // Where the settings page should scroll when another page sends the user there.
  const [settingsAnchor, setSettingsAnchor] = useState<{ target: SettingsAnchor; seq: number } | null>(null);
  const openSettings = useCallback((target: SettingsAnchor) => {
    setSection("keys");
    setSettingsAnchor((current) => ({ target, seq: (current?.seq ?? 0) + 1 }));
  }, []);
  const [pythonBootstrap, setPythonBootstrap] = useState<PythonBootstrapState | null>(null);
  const [onboardingCompletedPref, setOnboardingCompletedPref] = useState<boolean | null>(null);
  const [initialRefreshDone, setInitialRefreshDone] = useState(false);
  const [initialLibraryDone, setInitialLibraryDone] = useState(false);
  const onboardingEvaluated = useRef(false);
  const [keyDraft, setKeyDraft] = useState<Record<string, string>>({});
  const [keysBusy, setKeysBusy] = useState(false);
  const [keysMessage, setKeysMessage] = useState("");
  const [cloudSession, setCloudSession] = useState<CloudSession | null>(null);
  const [cloudMedia, setCloudMedia] = useState<CloudEntry[]>([]);
  const [cloudCapabilities, setCloudCapabilities] = useState<Capabilities | null>(null);
  const [cloudLoading, setCloudLoading] = useState(true);
  const [cloudSync, setCloudSync] = useState<CloudSyncState>({ linked: false, phase: "idle", syncedAt: 0, error: "" });
  const [syncDisabled, setSyncDisabled] = useState<ReadonlySet<string>>(() => new Set());
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountMessage, setAccountMessage] = useState("");
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [librarySelection, setLibrarySelection] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => { if (section !== "library") setLibrarySelection(null); }, [section]);
  const [transcriptionMedia, setTranscriptionMedia] = useState<MediaEntry | null>(null);
  const [transcriptionBusy, setTranscriptionBusy] = useState(false);
  const [transcriptionError, setTranscriptionError] = useState("");
  // Home-screen subtitle import, and the axis it hands to the transcription dialog
  const [assImport, setAssImport] = useState<AxisSource | null>(null);
  const [assImportBusy, setAssImportBusy] = useState(false);
  const [assImportError, setAssImportError] = useState("");
  // Bumped per opened file, so one dropped over the open dialog starts it afresh
  const assImportKey = useRef(0);
  const assImportOpen = useRef(false);
  assImportOpen.current = assImport !== null;
  // Another dialog, or an import being written, would hide or lose a dropped subtitle
  const subtitleDropBlocked = useRef(false);
  subtitleDropBlocked.current = transcriptionMedia !== null || dialog !== null || assImportBusy;
  const [transcriptionAxis, setTranscriptionAxis] = useState<AxisSource | null>(null);
  const [batchSelected, setBatchSelected] = useState<ReadonlySet<string>>(() => new Set());
  // Mounted on the first visit and kept, so the batch settings survive a trip to another page.
  const [batchVisited, setBatchVisited] = useState(false);
  // The settings take their defaults from these two, so they wait for the first answer.
  const [batchSettingsReady, setBatchSettingsReady] = useState(false);
  const sectionRef = useRef(section);
  sectionRef.current = section;
  useEffect(() => { if (section === "batch") setBatchVisited(true); }, [section]);
  useEffect(() => { if (capabilities && settings) setBatchSettingsReady(true); }, [capabilities, settings]);
  const selfUpdate = useSelfUpdate();
  const cloudCoverAttempts = useRef(new Map<string, number>());
  const cloudCoversInFlight = useRef(new Set<string>());
  const thumbnailVersions = useRef(new Map<string, string>());
  // Bumped by every list() and every library:changed snapshot, so a list() that
  // was overtaken while in flight drops its older answer.
  const libraryVersion = useRef(0);
  const libraryRevalidatedAt = useRef(0);
  // Cloud listing: one in flight at a time, at most one more queued behind it.
  // Login and logout bump the sequence so a listing they overtook is dropped.
  const cloudSyncFlight = useRef<Promise<void> | null>(null);
  const cloudSyncQueued = useRef(false);
  const cloudSyncSeq = useRef(0);
  const cloudSyncStartedAt = useRef(0);
  const cloudListed = useRef(false);
  const cloudCapabilitiesKnown = useRef(false);
  const adoptedCloudEntries = useRef(new Set<string>());
  const syncedTasks = useRef(new Set<string>());
  const failedSyncTasks = useRef(new Map<string, { retryAt: number; permanent: boolean; attempts: number }>());
  const reconciledLocalTasks = useRef(new Set<string>());
  const reconciledCloudTasks = useRef(new Set<string>());
  const observedActiveLocalTasks = useRef(new Set<string>());
  const observedActiveCloudTasks = useRef(new Set<string>());
  const activeTaskPollInFlight = useRef(false);
  const taskHistoryHydrated = useRef(false);
  const preferencesHydrated = useRef(false);
  // History persists to its own file, so it needs a hydration gate of its own:
  // saving before the stored history has loaded would overwrite it with [].
  const taskHistoryStored = useRef(false);
  const taskHistoryRef = useRef(taskHistory);
  taskHistoryRef.current = taskHistory;
  const pythonBootstrapStarted = useRef(false);
  const activeEditorMediaID = useRef("");

  const refreshPlugins = useCallback(async () => {
    setPlugins(await desktopPlugins.list());
  }, []);

  useEffect(() => {
    void refreshPlugins().catch(() => undefined);
    return Events.On("plugins:changed", () => { void refreshPlugins().catch(() => undefined); });
  }, [refreshPlugins]);

  const pluginTools = useMemo(() => mountedTools(plugins), [plugins]);
  const activeMountedPlugin = useMemo<MountedPluginTool | null>(() => {
    if (!activePluginTool) return null;
    return pluginTools.find((item) => item.pluginId === activePluginTool.pluginId && item.tool.id === activePluginTool.toolId) ?? null;
  }, [activePluginTool, pluginTools]);

  useEffect(() => {
    if (section === "plugin" && !activeMountedPlugin) {
      setActivePluginTool(null);
      setSection("plugins");
    }
  }, [activeMountedPlugin, section]);

  const openPluginTool = useCallback((pluginId: string, toolId: string) => {
    setActivePluginTool({ pluginId, toolId });
    setSection("plugin");
  }, []);

  const installPlugin = useCallback(async () => {
    setPluginBusy("install");
    setPluginMessage("");
    try {
      const installed = await desktopPlugins.install();
      await refreshPlugins();
      if (installed.id) setPluginMessage(`已安装插件“${installed.name}”`);
    } catch (value) {
      setPluginMessage(`安装失败：${value instanceof Error ? value.message : String(value)}`);
    } finally {
      setPluginBusy("");
    }
  }, [refreshPlugins]);

  const togglePlugin = useCallback(async (plugin: InstalledPlugin) => {
    setPluginBusy(plugin.id);
    setPluginMessage("");
    try {
      await desktopPlugins.setEnabled(plugin.id, !plugin.enabled);
      await refreshPlugins();
      setPluginMessage(`${plugin.enabled ? "已停用" : "已启用"}插件“${plugin.name}”`);
    } catch (value) {
      setPluginMessage(`操作失败：${value instanceof Error ? value.message : String(value)}`);
    } finally {
      setPluginBusy("");
    }
  }, [refreshPlugins]);

  const uninstallPlugin = useCallback(async (plugin: InstalledPlugin, removeData: boolean) => {
    setPluginBusy(plugin.id);
    setPluginMessage("");
    try {
      await desktopPlugins.uninstall(plugin.id, removeData);
      await refreshPlugins();
      setPluginMessage(`已卸载插件“${plugin.name}”${removeData ? "并删除其数据" : "，插件数据已保留"}`);
    } catch (value) {
      setPluginMessage(`卸载失败：${value instanceof Error ? value.message : String(value)}`);
    } finally {
      setPluginBusy("");
    }
  }, [refreshPlugins]);

  useEffect(() => {
    taskHistoryRef.current = taskHistory;
    if (taskHistoryStored.current) void desktopTaskHistory.save(taskHistory.slice(0, taskHistoryLimit)).catch(() => undefined);
  }, [taskHistory]);

  useEffect(() => {
    void desktopPreferences.get().then((value) => {
      setTheme(value.homeTheme === "dark" ? "dark" : "light");
      setViewMode(value.libraryView === "list" ? "list" : "grid");
      if (value.transcriptionEngine) setTranscriptionEngine(value.transcriptionEngine);
      setEditorMode(value.editorMode === "aeg" ? "aeg" : "nnk");
      setOnboardingCompletedPref(Boolean(value.onboardingCompleted));
    }).catch(() => {
      setOnboardingCompletedPref(false);
    }).finally(() => {
      preferencesHydrated.current = true;
    });
  }, []);

  useEffect(() => {
    void desktopTaskHistory.get().then((value) => {
      setTaskHistory(parseTaskHistory(value));
    }).catch(() => undefined).finally(() => {
      taskHistoryStored.current = true;
    });
  }, []);

  useEffect(() => {
    applyTheme(theme);
    if (preferencesHydrated.current) void desktopPreferences.save({ homeTheme: theme }).catch(() => undefined);
  }, [theme]);

  useEffect(() => {
    if (preferencesHydrated.current) void desktopPreferences.save({ libraryView: viewMode }).catch(() => undefined);
  }, [viewMode]);

  // `silent` keeps the automatic reconnect polling from flashing the loading
  // state on every tick; explicit user refreshes still show their progress.
  const refresh = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    if (!silent) {
      setLoadState("loading");
      setMessage("");
    }
    try {
      const [status, bootstrap] = await Promise.all([sidecarStatus(), fineSubRuntime.pythonStatus()]);
      setSidecar(status);
      setPythonBootstrap(bootstrap);
      if (!status.running) {
        setCapabilities(null);
        // Without this the panel keeps offering install buttons against a
        // sidecar that is no longer answering.
        setRuntimeProvision(null);
        setMessage(bootstrap.state === "running" ? bootstrap.message : status.error || bootstrap.message || "本地执行服务尚未启动");
        setLoadState("error");
        return;
      }
      const [nextCapabilities, nextSettings, nextRuntimeProvision] = await Promise.all([
        localProvider.capabilities(),
        fineSubSettings.read(),
        fineSubRuntime.status(),
      ]);
      setCapabilities(nextCapabilities);
      setSettings(nextSettings);
      setRuntimeProvision(nextRuntimeProvision);
      setLoadState("ready");
    } catch (value) {
      setLoadState("error");
      const detail = value instanceof Error ? value.message : String(value ?? "");
      setMessage(detail || "无法连接 Wails 桌面桥接");
    }
  }, [localProvider]);

  // Incremental: every library:changed snapshot passes through here, and
  // reading every cover back across the bridge for each of them is what made
  // a large library stutter on each change. Only covers that are new or were
  // cut from a different file are fetched; one that fails keeps the image it
  // had and is tried again on the next snapshot.
  const hydrateThumbnails = useCallback(async (entries: MediaEntry[]) => {
    const versions = thumbnailVersions.current;
    const wanted = new Map(entries.filter((entry) => entry.thumbnailAvailable).map((entry) => [entry.id, coverVersion(entry)]));
    const removed = [...versions.keys()].filter((id) => !wanted.has(id));
    removed.forEach((id) => versions.delete(id));
    const changed = [...wanted].filter(([id, version]) => versions.get(id) !== version);
    // Marked before the fetch so an overlapping snapshot does not ask again.
    changed.forEach(([id, version]) => versions.set(id, version));
    const pairs = await Promise.all(changed.map(async ([id]) => {
      try {
        return [id, await mediaLibrary.thumbnail(id)] as const;
      } catch {
        versions.delete(id);
        return null;
      }
    }));
    const resolved = pairs.filter((pair) => pair !== null);
    if (removed.length === 0 && resolved.length === 0) return;
    setThumbnails((current) => {
      const next = { ...current, ...Object.fromEntries(resolved) };
      removed.forEach((id) => delete next[id]);
      return next;
    });
  }, []);

  // Cloud-only entries have no local file to draw a frame from, so their cover
  // comes from the bucket the task uploaded it to. A failed fetch is tried
  // again on later listings, a few times at most: an entry started by a desktop
  // that had no cover to send never grows one. An entry that gains one later
  // flips thumbnailAvailable on a background listing and is picked up then.
  useEffect(() => {
    const attempts = cloudCoverAttempts.current;
    const inFlight = cloudCoversInFlight.current;
    const pending = cloudMedia.filter((entry) => entry.thumbnailAvailable
      && !inFlight.has(entry.id)
      && (attempts.get(entry.id) ?? 0) < cloudCoverAttemptLimit);
    if (pending.length === 0) return;
    pending.forEach((entry) => {
      inFlight.add(entry.id);
      attempts.set(entry.id, (attempts.get(entry.id) ?? 0) + 1);
    });
    // Not cancelled on re-run either: the in-flight set already holds these
    // ids, so a teardown mid-fetch would strand them.
    void Promise.all(pending.map(async (entry) => {
      try {
        const cover = await cloudAccount.thumbnail(entry.id);
        attempts.set(entry.id, cloudCoverAttemptLimit);
        return [entry.id, cover] as const;
      } catch {
        return null;
      } finally {
        inFlight.delete(entry.id);
      }
    })).then((pairs) => {
      const resolved = pairs.filter((pair) => pair !== null);
      if (resolved.length === 0) return;
      setCloudThumbnails((current) => ({ ...current, ...Object.fromEntries(resolved) }));
    });
  }, [cloudMedia, cloudSync.syncedAt]);

  const loadLibrary = useCallback(async () => {
    const version = ++libraryVersion.current;
    libraryRevalidatedAt.current = Date.now();
    try {
      const entries = await mediaLibrary.list();
      if (version !== libraryVersion.current) return;
      setMedia(entries);
      await hydrateThumbnails(entries);
    } catch (value) {
      const detail = value instanceof Error ? value.message : String(value ?? "");
      setLibraryMessage(warnNotice(detail || "无法连接本地媒体库"));
    }
  }, [hydrateThumbnails]);

  // A cloud entry only merges into a local card by fingerprint, which makes it
  // look synced while the subtitles still live entirely in the cloud: the card
  // says 字幕已同步 and the button still offers to transcribe the media again.
  // This is the set of media that answers to a finished cloud entry and has no
  // local document yet -- derived during render rather than recorded when the
  // download starts, because a card that renders before the effect has run
  // would offer 开始任务 for that frame and spend a cloud task if clicked.
  const pendingAdoptions = useMemo(() => {
    if (!cloudSession?.authenticated) return [];
    return media
      // Any media this app is transcribing right now is excluded: its own
      // task projects the result the moment the task finishes, and both
      // paths would otherwise download the same artifacts at once.
      .filter((entry) => entry.available && !entry.documentAvailable && !entry.documentRemoved && entry.fingerprint && !activeTaskByMedia.has(entry.id))
      // Switched off: the cloud copy stays where it is until asked for by hand.
      .filter((entry) => !syncDisabled.has(entry.fingerprint))
      .flatMap((entry) => {
        const remote = cloudMedia.find((item) => hasCloudSubtitles(item) && item.fingerprint === entry.fingerprint);
        return remote ? [{ key: `${remote.id}:${entry.id}`, localID: entry.id, videoID: remote.id }] : [];
      })
      .filter((pair) => !adoptFailed.has(pair.key));
  }, [activeTaskByMedia, adoptFailed, cloudMedia, cloudSession?.authenticated, media, syncDisabled]);
  const adoptingMedia = useMemo(() => new Set([
    ...pendingAdoptions.map((pair) => pair.localID),
    ...manualAdoptingMedia,
    ...reclaimingMedia,
  ]), [manualAdoptingMedia, pendingAdoptions, reclaimingMedia]);

  // Pull the finished text down, once per pair, whether the media arrived
  // through 关联本地视频, a plain import or a relink. Deliberately not
  // cancelled on re-run: the adoption changes the very library the set above
  // is derived from, so this re-runs while the download is still in flight,
  // and tearing the run down there dropped the refresh that makes the new
  // document visible. The tried-set is what keeps the work from repeating.
  useEffect(() => {
    const fresh = pendingAdoptions.filter((pair) => !adoptedCloudEntries.current.has(pair.key));
    if (fresh.length === 0) return;
    fresh.forEach((pair) => adoptedCloudEntries.current.add(pair.key));
    void (async () => {
      const adopted = new Set<string>();
      const failed = new Set<string>();
      for (const pair of fresh) {
        // Sequential on purpose: each projection round-trips through the local
        // provider.
        try {
          await cloudAccount.adoptLibraryEntry(pair.videoID, pair.localID);
          adopted.add(pair.localID);
        } catch {
          // Left for the user to transcribe locally: recording the failure is
          // what puts 开始任务 back on the card.
          failed.add(pair.key);
        }
      }
      if (failed.size > 0) setAdoptFailed((current) => new Set([...current, ...failed]));
      if (adopted.size === 0) return;
      setLibraryMessage(okNotice(`已从云端取回 ${adopted.size} 个视频的字幕，可以直接编辑。`));
      await loadLibrary();
      // The document exists -- this code is what wrote it. Asserting that on
      // top of the refresh keeps a library:changed snapshot taken before the
      // projection from putting these cards back to 取回字幕中.
      setMedia((current) => current.map((entry) => adopted.has(entry.id) ? { ...entry, documentAvailable: true } : entry));
    })();
  }, [loadLibrary, pendingAdoptions]);

  // Editing a cloud entry whose video never reached this machine. The
  // subtitles are what the user came for; the library keeps a placeholder for
  // the fingerprint so the document has an owner, and 关联视频 later fills that
  // same entry in.
  const editorOpenQueue = useRef<((mediaID: string) => Promise<void>) | null>(null);
  if (!editorOpenQueue.current) {
    editorOpenQueue.current = createEditorOpenQueue(async (mediaID) => {
      const activeMediaID = activeEditorMediaID.current;
      if (activeMediaID && activeMediaID !== mediaID) {
        throw new Error("请先关闭当前字幕编辑器，再打开其他稿件。");
      }
      if (activeMediaID === mediaID) {
        await desktopWindows.openEditor(mediaID);
        return;
      }
      const preferences = await desktopPreferences.get();
      const editorMode: EditorMode = preferences.editorMode === "aeg" ? "aeg" : "nnk";
      if (editorMode === "aeg") await desktopWindows.prepareAeg();
      await openEditorWindowAndWaitForReady(mediaID, editorMode);
    });
  }
  const openEditorForMedia = editorOpenQueue.current;

  const editCloudEntry = useCallback(async (entry: CloudEntry) => {
    setLibraryMessage(noNotice);
    setAdoptingCloud((current) => new Set([...current, entry.id]));
    try {
      const localID = await cloudAccount.adoptCloudEntry(entry.id);
      await loadLibrary();
      await openEditorForMedia(localID);
    } catch (value) {
      const detail = value instanceof Error ? value.message : String(value ?? "");
      setLibraryMessage(warnNotice(detail || "无法取回云端字幕"));
      await loadLibrary();
    } finally {
      setAdoptingCloud((current) => new Set([...current].filter((id) => id !== entry.id)));
    }
  }, [loadLibrary, openEditorForMedia]);

  const adoptLocalSubtitles = useCallback(async (entry: MediaEntry, remote: CloudEntry) => {
    const key = `${remote.id}:${entry.id}`;
    adoptedCloudEntries.current.add(key);
    setManualAdoptingMedia((current) => new Set([...current, entry.id]));
    setLibraryMessage(noNotice);
    try {
      await cloudAccount.adoptLibraryEntry(remote.id, entry.id);
      setAdoptFailed((current) => new Set([...current].filter((item) => item !== key)));
      await loadLibrary();
      setMedia((current) => current.map((item) => item.id === entry.id ? { ...item, documentAvailable: true } : item));
      setLibraryMessage(okNotice(`已从云端取回“${entry.title}”的字幕。`));
    } catch (value) {
      setAdoptFailed((current) => new Set([...current, key]));
      setLibraryMessage(warnNotice(value instanceof Error ? value.message : String(value)));
    } finally {
      setManualAdoptingMedia((current) => new Set([...current].filter((id) => id !== entry.id)));
    }
  }, [loadLibrary]);

  const openEditor = useCallback(async (entry: MediaEntry) => {
    setLibraryMessage(noNotice);
    try {
      await openEditorForMedia(entry.id);
    } catch (value) {
      setLibraryMessage(warnNotice(value instanceof Error ? value.message : String(value)));
    }
  }, [openEditorForMedia]);

  const loadCacheStatus = useCallback(async () => {
    try {
      setCacheStatus(await mediaLibrary.cacheStatus());
    } catch {
      setCacheStatus(null);
    }
  }, []);

  const loadStorageStatus = useCallback(async (remeasure = false) => {
    const request = ++storageStatusSeq.current;
    try {
      const status = remeasure ? await storageLocations.refresh() : await storageLocations.status();
      // 重新测量要把整棵目录走一遍，可能几秒以上；迁移前发出的请求晚回来时，
      // 不能用旧路径把迁移后的结果盖回去。
      if (request !== storageStatusSeq.current) return;
      setStorageStatus(status);
      setStorageProgress(status.progress);
    } catch {
      if (request === storageStatusSeq.current) setStorageStatus(null);
    }
  }, []);

  const refreshStorageSizes = useCallback(() => void loadStorageStatus(true), [loadStorageStatus]);

  /** 动作的返回值只是发起那一刻的快照；期间已经收到事件就以事件为准，免得把「已完成」退回「准备中」。 */
  const applyStorageAction = useCallback(async (action: () => Promise<RelocationProgress>) => {
    const seen = storageEventSeq.current;
    const progress = await action();
    if (storageEventSeq.current === seen) setStorageProgress(progress);
  }, []);

  const chooseStorage = useCallback(async (target: StorageTarget): Promise<StorageDestination | null> => {
    setStorageMessage("");
    try {
      return await storageLocations.choose(target);
    } catch (value) {
      setStorageMessage(value instanceof Error ? value.message : String(value));
      return null;
    }
  }, []);

  const relocateStorage = useCallback(async (target: StorageTarget, destination: string) => {
    setStorageBusy(true);
    setStorageMessage("");
    try {
      await applyStorageAction(() => storageLocations.relocate(target, destination));
    } catch (value) {
      setStorageMessage(value instanceof Error ? value.message : String(value));
    } finally {
      setStorageBusy(false);
    }
  }, [applyStorageAction]);

  const resetStorage = useCallback(async (target: StorageTarget) => {
    setStorageBusy(true);
    setStorageMessage("");
    try {
      await applyStorageAction(() => storageLocations.reset(target));
    } catch (value) {
      setStorageMessage(value instanceof Error ? value.message : String(value));
    } finally {
      setStorageBusy(false);
    }
  }, [applyStorageAction]);

  const cancelStorage = useCallback(async () => {
    try {
      await applyStorageAction(() => storageLocations.cancel());
    } catch (value) {
      setStorageMessage(value instanceof Error ? value.message : String(value));
    }
  }, [applyStorageAction]);

  const openStorage = useCallback(async (target: StorageTarget) => {
    try {
      await storageLocations.open(target);
    } catch (value) {
      setStorageMessage(value instanceof Error ? value.message : String(value));
    }
  }, []);

  // One listing of the cloud library. A background run is stale-while-
  // revalidate: the cards on screen stay put and only change if the answer
  // differs. A failure that is not the backend refusing the key keeps the last
  // listing and reports offline; it used to sign the account out on screen and
  // wipe every cloud card over a single dropped request.
  const syncCloudOnce = useCallback(async (background: boolean) => {
    const seq = cloudSyncSeq.current;
    const stale = () => seq !== cloudSyncSeq.current;
    cloudSyncStartedAt.current = Date.now();
    if (!background) setCloudLoading(true);
    setCloudSync((current) => ({ ...current, phase: "syncing" }));
    let linked = false;
    try {
      const cached = await cloudAccount.session();
      linked = cached.authenticated;
      const session = linked ? await cloudAccount.refreshSession() : cached;
      const videos = session.authenticated ? await cloudLibraryOf(session) : [];
      if (stale()) return;
      const changed = (current: unknown, next: unknown) => JSON.stringify(current) !== JSON.stringify(next);
      setCloudSession((current) => changed(current, session) ? session : current);
      setCloudMedia((current) => changed(current, videos) ? videos : current);
      cloudListed.current = session.authenticated;
      setCloudSync({ linked: session.authenticated, phase: "idle", syncedAt: Date.now(), error: "" });
      if (!session.authenticated) {
        cloudCapabilitiesKnown.current = false;
        setCloudCapabilities(null);
        return;
      }
      if (!cloudCapabilitiesKnown.current) {
        const nextCapabilities = await cloudProvider.capabilities().catch(() => null);
        if (stale()) return;
        cloudCapabilitiesKnown.current = nextCapabilities !== null;
        setCloudCapabilities(nextCapabilities);
      }
      // A background pass reports only what it actually did: a document that
      // fails to upload fails again on every poll, and repeating that notice
      // each minute would bring it back however often it is dismissed.
      if (session.synced || (!background && (session.syncFailed || session.syncError))) {
        setAccountMessage(
          session.syncError
            ? `已登录，但自动同步检查失败：${session.syncError}`
            : `已补同步 ${session.synced ?? 0} 个本地字幕${session.syncFailed ? `，${session.syncFailed} 个失败` : ""}。`,
        );
      }
    } catch (value) {
      if (stale()) return;
      const detail = errorText(value);
      const refused = /cloud HTTP (401|403)\b/.test(detail);
      if (refused || !cloudListed.current) {
        // Nothing trustworthy to keep showing: a refused key, or a first
        // listing that never arrived. Polling carries on in the latter case
        // (the key is still stored), so the library fills in once it answers.
        cloudListed.current = false;
        cloudCapabilitiesKnown.current = false;
        setCloudSession({ authenticated: false, running: 0, videos: [] });
        setCloudMedia([]);
        setCloudCapabilities(null);
        if (detail && !detail.includes("Wails") && (refused || !background)) setAccountMessage(detail);
      }
      setCloudSync((current) => ({
        linked: linked && !refused,
        phase: refused ? "idle" : "offline",
        syncedAt: current.syncedAt,
        error: detail,
      }));
    } finally {
      if (!background && !stale()) setCloudLoading(false);
    }
  }, [cloudProvider]);

  // Single flight: a refresh asked for while one is running runs once more
  // after it instead of racing it, and every caller awaits that rerun too, so
  // "await loadCloud()" after a mutation still sees the mutation.
  const loadCloud = useCallback(({ background = false }: { background?: boolean } = {}): Promise<void> => {
    if (cloudSyncFlight.current) {
      cloudSyncQueued.current = true;
      return cloudSyncFlight.current;
    }
    const flight = (async () => {
      do {
        cloudSyncQueued.current = false;
        await syncCloudOnce(background);
      } while (cloudSyncQueued.current);
    })().finally(() => {
      cloudSyncFlight.current = null;
    });
    cloudSyncFlight.current = flight;
    return flight;
  }, [syncCloudOnce]);

  const acceptImport = useCallback(async (result: ImportResult) => {
    const failures = result.failed ?? [];
    if (failures.length > 0) {
      setLibraryMessage(warnNotice(failures.map((failure) => `${failure.name}: ${failure.message}`).join("；")));
    }
    await loadLibrary();
  }, [loadLibrary]);

  const mediaDependencyMissing = capabilities?.runtime?.stages
    ?.find((stage) => stage.id === "media")
    ?.issues.some((issue) => issue.code === "missing_ffmpeg") === true;

  /** Returns the ids the import added, so a page can pick them up. */
  const importMedia = useCallback(async (paths?: string[]): Promise<string[]> => {
    if (mediaDependencyMissing) {
      openSettings("runtime");
      setMessage("导入视频需要工具层（FFmpeg 与 FFprobe），请先在「设置 → 运行环境」安装基础环境。");
      return [];
    }
    setLibraryBusy(true);
    setLibraryMessage(noNotice);
    try {
      const result = paths ? await mediaLibrary.importPaths(paths) : await mediaLibrary.pickAndImport();
      await acceptImport(result);
      return (result.added ?? []).map((entry) => entry.id);
    } catch (value) {
      const detail = value instanceof Error ? value.message : String(value ?? "");
      setLibraryMessage(warnNotice(detail || "媒体导入失败"));
      return [];
    } finally {
      setLibraryBusy(false);
    }
  }, [acceptImport, mediaDependencyMissing, openSettings, runtimeProvision]);

  useEffect(() => {
    void refresh().finally(() => setInitialRefreshDone(true));
    void loadLibrary().finally(() => setInitialLibraryDone(true));
    void Promise.all([loadCloud(), loadCacheStatus(), loadStorageStatus()]);
  }, [loadCacheStatus, loadCloud, loadLibrary, loadStorageStatus, refresh]);

  // Keep the cloud library current the way a streaming app's library does:
  // a quiet listing on an interval while the window is visible, none while it
  // is hidden, and one as soon as the user comes back or the network does.
  const cloudLinked = cloudSync.linked;
  const cloudPollMs = cloudSync.phase === "offline"
    ? cloudOfflinePollIntervalMs
    : (cloudSession?.running ?? 0) > 0 ? cloudBusyPollIntervalMs : cloudPollIntervalMs;
  useEffect(() => {
    if (!cloudLinked) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadCloud({ background: true });
    }, cloudPollMs);
    return () => window.clearInterval(timer);
  }, [cloudLinked, cloudPollMs, loadCloud]);

  // Focus also rereads the local library: List() re-checks every source file,
  // so media moved or deleted in Explorer shows as 文件丢失 without a restart.
  // Focus and visibilitychange usually fire together; the age check makes
  // that one refresh, not two.
  useEffect(() => {
    const revalidate = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - libraryRevalidatedAt.current >= focusRevalidateMs) void loadLibrary();
      if (cloudLinked && now - cloudSyncStartedAt.current >= focusRevalidateMs) void loadCloud({ background: true });
    };
    const reconnect = () => {
      if (cloudLinked) void loadCloud({ background: true });
    };
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    window.addEventListener("online", reconnect);
    return () => {
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
      window.removeEventListener("online", reconnect);
    };
  }, [cloudLinked, loadCloud, loadLibrary]);

  const syncLibraryNow = useCallback(() => {
    void loadLibrary();
    void loadCloud({ background: true });
  }, [loadCloud, loadLibrary]);

  useEffect(() => {
    if (runtimeProvision?.job.state === "running") {
      setDismissedProvisionJobKey("");
    }
  }, [runtimeProvision?.job.state]);

  const prevSectionRef = useRef<Section>(section);
  useEffect(() => {
    const prev = prevSectionRef.current;
    prevSectionRef.current = section;
    if (prev === "keys" && section !== "keys") {
      setKeysMessage("");
      setCacheMessage("");
      setStorageMessage("");
      setProvisionMessage("");
      if (provisionJobKeyRef.current) setDismissedProvisionJobKey(provisionJobKeyRef.current);
    }
  }, [section]);

  useEffect(() => {
    if (runtimeProvision?.job.state !== "running") return;
    const timer = window.setInterval(() => {
      void fineSubRuntime.status().then((status) => {
        setRuntimeProvision(status);
        if (status.job.state !== "running") void refresh();
      }).catch(() => undefined);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [refresh, runtimeProvision?.job.state]);

  useEffect(() => {
    if (runtimeProvision?.job.state !== "completed") return;
    void loadStorageStatus(true);
  }, [loadStorageStatus, runtimeProvision?.job.state]);

  useEffect(() => {
    // 迁移的进度和结束都从 Go 侧推过来。结束时重新拉一次状态，让路径、
    // 占用和剩余空间跟着换盘一起更新。
    return Events.On("storage:progress", (event) => {
      const progress = event.data as RelocationProgress | undefined;
      if (!progress) return;
      storageEventSeq.current += 1;
      setStorageProgress(progress);
      // 位置记录在 completed 之前已经写好。路径先按事件换掉，占用和剩余空间等
      // 下面的重新测量回来再更新——那一步要遍历十几 GB，不能让路径跟着干等。
      if (progress.stage === "completed") setStorageStatus((current) => withRelocatedDirectory(current, progress));
      if (!progress.active) {
        void loadStorageStatus(true);
        void loadCacheStatus();
        if (progress.stage === "completed" && progress.target === "runtime") {
          void refresh({ silent: true });
        }
      }
    });
  }, [loadCacheStatus, loadStorageStatus, refresh]);

  useEffect(() => {
    const offChanged = Events.On("library:changed", (event) => {
      const entries = Array.isArray(event.data) ? (event.data as MediaEntry[]) : [];
      libraryVersion.current += 1;
      setMedia(entries);
      void hydrateThumbnails(entries);
    });
    return () => {
      offChanged();
    };
  }, [hydrateThumbnails]);

  useEffect(() => Events.On("home:refresh", () => {
    void loadLibrary();
    void refresh({ silent: true });
    void loadCloud({ background: true });
    void loadStorageStatus();
    void desktopPreferences.get().then((value) => {
      setTheme(value.homeTheme === "dark" ? "dark" : "light");
      if (value.transcriptionEngine) setTranscriptionEngine(value.transcriptionEngine);
      setEditorMode(value.editorMode === "aeg" ? "aeg" : "nnk");
      setOnboardingCompletedPref(Boolean(value.onboardingCompleted));
    }).catch(() => undefined);
  }), [loadCloud, loadLibrary, loadStorageStatus, refresh]);

  useEffect(() => {
    const offReady = Events.On("editor:ready", event => {
      if (typeof event.data === "string") activeEditorMediaID.current = event.data;
    });
    const offClosed = Events.On("editor:closed", event => {
      if (event.data === activeEditorMediaID.current) activeEditorMediaID.current = "";
    });
    return () => {
      offReady();
      offClosed();
    };
  }, []);

  useEffect(() => Events.On("home:open-settings", (event) => {
    const target = typeof event.data === "string" && event.data ? event.data : "runtime";
    openSettings(target as SettingsAnchor);
  }), [openSettings]);

  useEffect(() => Events.On("document:changed", (event) => {
    const payload = event.data as { reason?: string } | undefined;
    if (payload?.reason !== "screen-text") return;
    setLibraryMessage(okNotice("文字识别已加入"));
    void loadLibrary();
  }), [loadLibrary]);

  const screenTextLayerState = runtimeProvision?.screen_text?.state;
  const lastScreenTextLayerState = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (lastScreenTextLayerState.current !== undefined && lastScreenTextLayerState.current !== screenTextLayerState) {
      void Events.Emit("runtime:changed", true);
    }
    lastScreenTextLayerState.current = screenTextLayerState;
  }, [screenTextLayerState]);

  const addBatchFiles = useCallback(async (paths?: string[]) => {
    const added = await importMedia(paths);
    // A dropped file that was already in the library is not "added", but it was asked for.
    const dropped = paths?.length ? (await mediaLibrary.list()).filter((entry) => paths.some((path) => samePath(path, entry.sourcePath))) : [];
    // Media that already has subtitles is left for the user to tick.
    setBatchSelected((current) => new Set([...current, ...added, ...dropped.filter((entry) => !entry.documentAvailable).map((entry) => entry.id)]));
  }, [importMedia]);

  const addLibraryWarning = useCallback((text: string) => {
    setLibraryMessage((current) => warnNotice(current.text ? `${current.text}；${text}` : text));
  }, []);

  const openSubtitle = useCallback(async (read: () => Promise<AxisSource>) => {
    try {
      const source = await read();
      assImportKey.current += 1;
      setAssImportError("");
      setAssImport(source);
    } catch (value) {
      const issue = `读取失败：${value instanceof Error ? value.message : String(value)}`;
      if (assImportOpen.current) setAssImportError(issue);
      else addLibraryWarning(issue);
    }
  }, [addLibraryWarning]);

  const handleDroppedFiles = useCallback(async ({ media: paths, subtitles, ignored }: DroppedFiles) => {
    const onBatchPage = sectionRef.current === "batch";
    if (!onBatchPage) setSection("library");
    if (paths.length > 0) await (onBatchPage ? addBatchFiles(paths) : importMedia(paths));
    else setLibraryMessage(noNotice);
    if (ignored > 0) {
      addLibraryWarning(`已忽略 ${ignored} 个不支持的文件；支持视频 MP4 / M4V / MOV / MKV / WebM 与音频 MP3 / M4A / AAC / FLAC / WAV / OGG / Opus${onBatchPage ? "" : "，以及字幕 ASS / SSA / SRT"}`);
    }
    // Without FFmpeg importMedia has moved on to the settings page
    if (subtitles.length === 0 || (paths.length > 0 && mediaDependencyMissing)) return;
    if (onBatchPage) addLibraryWarning("字幕文件请拖到媒体库页导入");
    else if (subtitles.length > 1) addLibraryWarning("一次只能导入一份字幕，请单独拖进来");
    else if (subtitleDropBlocked.current) addLibraryWarning("请先关掉打开的窗口，再拖入字幕");
    // The media is in the library by now, so the dialog can match the subtitle to it
    else await openSubtitle(async () => readAxisSource(await mediaLibrary.readSubtitle(subtitles[0]!), editorMode));
  }, [addBatchFiles, addLibraryWarning, editorMode, importMedia, mediaDependencyMissing, openSubtitle]);

  const rememberTask = useCallback((snapshot: TaskSnapshot, entry: MediaEntry) => {
    setTaskHistory((current) => [{
      taskId: snapshot.task_id,
      provider: snapshot.provider,
      mediaId: entry.id,
      title: entry.title,
      snapshot,
    }, ...current.filter((item) => item.taskId !== snapshot.task_id)].slice(0, taskHistoryLimit));
  }, []);

  // The queue outlives renders, so it reads the app's current state through this ref.
  const batchHost = useRef<BatchHost>(null!);
  batchHost.current = {
    provider: (id) => id === "local" ? localProvider : cloudProvider,
    media: (id) => media.find((entry) => entry.id === id),
    blocked: (item) => taskHistoryRef.current.some((task) =>
      activeStates.has(task.snapshot.state) && task.taskId !== item.taskId
      && (task.mediaId === item.mediaId || (item.request.provider === "local" && task.provider === "local"))),
    start: async (request, entry, submittedEditorMode) => {
      if (request.provider === "cloud" && !cloudSession?.authenticated) throw new Error("请先登录云端账户");
      // An axis left by an earlier import must not shape this run.
      const provider = request.provider === "local" ? localProvider : cloudProvider;
      return startTranscriptionTask(provider, request, entry.id, null, reportStartFailure, submittedEditorMode);
    },
    started: (snapshot, entry) => {
      rememberTask(snapshot, entry);
      void mediaLibrary.cacheMedia(entry.id).then(() => Promise.all([loadLibrary(), loadCacheStatus()])).catch(() => undefined);
    },
    observed: (snapshot) => setTaskHistory((current) => applyActiveTaskSnapshots(current, new Map([[snapshot.task_id, snapshot]]))),
    load: () => desktopBatchQueue.get(),
    save: (state) => desktopBatchQueue.save({ ...state }),
  };
  const batchQueue = useMemo(() => new BatchQueue({
    provider: (id) => batchHost.current.provider(id),
    media: (id) => batchHost.current.media(id),
    blocked: (item) => batchHost.current.blocked(item),
    start: (request, entry, mode) => batchHost.current.start(request, entry, mode),
    started: (snapshot, entry) => batchHost.current.started(snapshot, entry),
    observed: (snapshot) => batchHost.current.observed(snapshot),
    load: () => batchHost.current.load(),
    save: (state) => batchHost.current.save(state),
  }), []);
  const batchState = useSyncExternalStore(batchQueue.subscribe, batchQueue.current);
  const batchLeft = batchRemaining(batchState);
  useEffect(() => { void batchQueue.load(); }, [batchQueue]);
  const batchMoving = batchState.active || batchState.items.some((item) => item.status === "running");
  useEffect(() => {
    if (!batchMoving) return;
    void batchQueue.tick();
    const timer = window.setInterval(() => void batchQueue.tick(), batchTickIntervalMs);
    return () => window.clearInterval(timer);
  }, [batchMoving, batchQueue]);

  const refreshTaskHistory = useCallback(async () => {
    setTaskHistoryMessage(noNotice);
    try {
      const current = taskHistoryRef.current;
      const refreshed = await Promise.all(current.map(async (item) => {
        if (item.provider === "cloud" && !cloudSession?.authenticated) return item;
        try {
          const taskProvider = item.provider === "local" ? localProvider : cloudProvider;
          const snap = await taskProvider.status(item.taskId);
          return { ...item, snapshot: { ...snap, started_at: snap.started_at || item.snapshot.started_at } };
        } catch {
          return item;
        }
      }));
      // History is local-only. Providers may update snapshots for rows already
      // saved here, but their task listings must never repopulate cleared rows.
      // Use commit-time state so an in-flight refresh cannot undo "clear".
      setTaskHistory((currentHistory) => reconcileTaskHistory(currentHistory, refreshed));
    } catch (value) {
      setTaskHistoryMessage(warnNotice(value instanceof Error ? value.message : String(value)));
    }
  }, [cloudProvider, cloudSession?.authenticated, localProvider]);

  const refreshActiveTaskHistory = useCallback(async () => {
    if (activeTaskPollInFlight.current) return;
    const active = taskHistoryRef.current.filter((item) => activeStates.has(item.snapshot.state));
    if (active.length === 0) return;
    activeTaskPollInFlight.current = true;
    try {
      const updates = await Promise.all(active.map(async (item) => {
        if (item.provider === "cloud" && !cloudSession?.authenticated) return null;
        try {
          const taskProvider = item.provider === "local" ? localProvider : cloudProvider;
          return await taskProvider.status(item.taskId);
        } catch {
          return null;
        }
      }));
      const byTask = new Map<string, TaskSnapshot>();
      active.forEach((item, index) => {
        const snapshot = updates[index];
        if (snapshot !== null) byTask.set(item.taskId, snapshot);
      });
      if (byTask.size === 0) return;
      setTaskHistory((current) => applyActiveTaskSnapshots(current, byTask));
    } finally {
      activeTaskPollInFlight.current = false;
    }
  }, [cloudProvider, cloudSession?.authenticated, localProvider]);

  useEffect(() => {
    if (taskHistoryHydrated.current || loadState === "loading" || taskHistory.length === 0) return;
    taskHistoryHydrated.current = true;
    void refreshTaskHistory();
  }, [loadState, refreshTaskHistory, taskHistory.length]);

  const hasActiveHistory = taskHistory.some((item) => activeStates.has(item.snapshot.state));
  useEffect(() => {
    if (!hasActiveHistory) return;
    void refreshActiveTaskHistory();
    const timer = window.setInterval(
      () => void refreshActiveTaskHistory(),
      taskPollIntervalMs,
    );
    return () => window.clearInterval(timer);
  }, [hasActiveHistory, refreshActiveTaskHistory]);

  // The account can report running cloud tasks this history never recorded
  // (started on another device, or before the local history file existed).
  // Active rows are never cleared, so adopting them cannot resurrect rows the
  // user removed; once adopted they are polled like any other active row.
  const cloudRunning = cloudSession?.authenticated ? cloudSession.running : 0;
  const rememberedCloudActive = taskHistory.filter((item) =>
    item.provider === "cloud" && activeStates.has(item.snapshot.state)).length;
  const adoptingCloudTasks = useRef(false);
  useEffect(() => {
    if (cloudRunning <= rememberedCloudActive || adoptingCloudTasks.current) return;
    adoptingCloudTasks.current = true;
    void cloudProvider.listTasks().then((listed) => {
      const titles = new Map(cloudMedia.map((entry) => [entry.id, entry.title]));
      setTaskHistory((current) => {
        const known = new Set(current.map((item) => item.taskId));
        const adopted: TaskHistoryEntry[] = listed
          .filter((item) => activeStates.has(item.snapshot.state) && !known.has(item.snapshot.task_id))
          .map((item) => ({
            taskId: item.snapshot.task_id,
            provider: "cloud",
            mediaId: item.media_id,
            title: item.title || titles.get(item.snapshot.task_id) || titles.get(item.media_id) || item.snapshot.task_id.slice(0, 12),
            snapshot: item.snapshot,
          }));
        if (adopted.length === 0) return current;
        return [...adopted, ...current]
          .sort((left, right) => Date.parse(right.snapshot.updated_at) - Date.parse(left.snapshot.updated_at))
          .slice(0, taskHistoryLimit);
      });
    }).catch(() => undefined).finally(() => {
      adoptingCloudTasks.current = false;
    });
  }, [cloudMedia, cloudProvider, cloudRunning, rememberedCloudActive]);

  // Session.running and cloud library entries are snapshots loaded at login;
  // task polling does not mutate either. Reconcile them as soon as one of this
  // desktop's cloud tasks leaves its active state, otherwise the global badge
  // stays "running" and the stale library row keeps cloud deletion disabled.
  useEffect(() => {
    for (const item of taskHistory) {
      if (item.provider === "cloud" && activeStates.has(item.snapshot.state)) {
        observedActiveCloudTasks.current.add(item.taskId);
      }
    }
    const settled = taskHistory.filter((item) =>
      item.provider === "cloud"
      && !activeStates.has(item.snapshot.state)
      && observedActiveCloudTasks.current.has(item.taskId));
    if (settled.length === 0) return;
    settled.forEach((item) => observedActiveCloudTasks.current.delete(item.taskId));

    // Apply the authoritative task snapshots immediately so the UI unlocks
    // without another network round trip, then refresh both cloud summaries to
    // pick up exact account counts, artifact flags, and timestamps.
    const states = new Map(settled.map((item) => [item.taskId, item.snapshot.state]));
    setCloudSession((current) => current
      ? { ...current, running: Math.max(0, current.running - settled.length) }
      : current);
    setCloudMedia((current) => current.map((entry) => {
      const state = states.get(entry.id);
      return state ? { ...entry, status: state } : entry;
    }));
    if (settled.some((item) => item.snapshot.state === "completed")) {
      void Promise.all([loadLibrary(), loadCacheStatus()]);
    }
    if (!cloudSession?.authenticated) return;
    void loadCloud({ background: true });
  }, [cloudSession?.authenticated, loadCacheStatus, loadCloud, loadLibrary, taskHistory]);

  // Nonoka Cloud is a model provider only while signed in. The account reaches
  // the sidecar inside the login, logout and session calls, so once the
  // sign-in state settles the settings snapshot is read again for the
  // provider list to follow it.
  const cloudAuthenticated = cloudSession?.authenticated;
  // Out of LLM requests, the provider goes away as if signed out.
  const cloudLlmSpent = cloudSession?.llmRemaining === 0;
  useEffect(() => {
    if (cloudAuthenticated === undefined) return;
    void fineSubSettings.read().then(setSettings).catch(() => undefined);
  }, [cloudAuthenticated, cloudLlmSpent]);

  const actOnHistoryTask = useCallback(async (item: TaskHistoryEntry, action: "cancel" | "resume" | "accept-flawed") => {
    const taskProvider = item.provider === "local" ? localProvider : cloudProvider;
    setTaskHistoryMessage(noNotice);
    try {
      // "继续" covers three states, and the local provider accepts only one of
      // them through resume: a shutdown leaves a task interrupted, while a
      // cancelled or failed one has to be retried. Both reuse the engine's
      // checkpoints, so the button means the same thing to the user either way.
      const restart = item.snapshot.state === "interrupted" ? "resume" : "retry";
      const nowIso = new Date().toISOString();
      if (action !== "cancel") {
        setTaskHistory((current) => current.map((record) =>
          record.taskId === item.taskId
            ? {
              ...record,
              snapshot: {
                ...record.snapshot,
                state: "queued",
                stage: "queued",
                started_at: nowIso,
                error: null,
                progress: null,
              },
            }
            : record,
        ));
      }
      const rawSnapshot = action === "cancel"
        ? await taskProvider.cancel(item.taskId)
        : restart === "resume" ? await taskProvider.resume(item.taskId)
          : await taskProvider.retry(item.taskId, { acceptFlawed: action === "accept-flawed" });
      if (!rawSnapshot) return;
      const snapshot: TaskSnapshot = action !== "cancel"
        ? { ...rawSnapshot, started_at: rawSnapshot.started_at || nowIso }
        : rawSnapshot;
      setTaskHistory((current) => current.map((record) => record.taskId === item.taskId ? { ...record, snapshot } : record));
    } catch (value) {
      const detail = value instanceof Error ? value.message : String(value);
      if (action === "cancel") {
        setTaskHistoryMessage(warnNotice(detail));
        return;
      }
      // A row stops polling once it ends, so the provider may have moved on
      // since -- restarted elsewhere, or completed by a local result synced
      // over it -- and refused the restart for that reason. Show the state it
      // is actually in instead of the stale failure or the optimistic "queued".
      const fresh = await taskProvider.status(item.taskId).catch(() => null);
      const snapshot = fresh
        ? { ...fresh, started_at: fresh.started_at || item.snapshot.started_at }
        : item.snapshot;
      setTaskHistory((current) => current.map((record) => record.taskId === item.taskId ? { ...record, snapshot } : record));
      setTaskHistoryMessage(warnNotice(fresh && !recoverableStates.has(fresh.state)
        ? `该任务当前已是「${taskStateLabel(fresh.state)}」，无需继续；列表已按最新状态刷新。`
        : detail));
    }
  }, [cloudProvider, localProvider]);

  /** Cancel the running task(s) for a specific media card directly from the library. */
  const cancelMediaTask = useCallback(async (entry: MediaEntry) => {
    const running = taskHistoryRef.current.filter(
      (item) => item.mediaId === entry.id && activeStates.has(item.snapshot.state),
    );
    if (running.length === 0) return;
    setLibraryMessage(noNotice);
    try {
      const results = await Promise.all(running.map(async (item) => {
        const taskProvider = item.provider === "local" ? localProvider : cloudProvider;
        const snapshot = await taskProvider.cancel(item.taskId);
        return [item.taskId, snapshot] as const;
      }));
      const updated = new Map(results);
      setTaskHistory((current) => current.map((record) => {
        const snapshot = updated.get(record.taskId);
        return snapshot ? { ...record, snapshot } : record;
      }));
      setLibraryMessage(okNotice("已取消处理。已完成的环节会保留，可在处理任务中继续。"));
    } catch (value) {
      setLibraryMessage(warnNotice(value instanceof Error ? value.message : String(value)));
    }
  }, [cloudProvider, localProvider]);

  // History can contain local and cloud tasks at the same time. Keep both
  // readers available so every log panel follows the provider that owns it.
  const taskLogSources = useMemo(() => ({
    local: (taskId: string, afterCursor: number) => localProvider.events(taskId, afterCursor),
    cloud: (taskId: string, afterCursor: number) => cloudProvider.events(taskId, afterCursor),
  }), [cloudProvider, localProvider]);

  const clearTaskHistory = useCallback(async () => {
    const active = taskHistoryRef.current.filter((item) => activeStates.has(item.snapshot.state));
    const clearedCount = taskHistoryRef.current.length - active.length;
    if (clearedCount === 0) return;
    // Update the ref before awaiting disk I/O so any refresh already in flight
    // sees the cleared local history when it commits.
    taskHistoryRef.current = active;
    setTaskHistory(active);
    try {
      await desktopTaskHistory.save(active.slice(0, taskHistoryLimit));
    } catch (value) {
      setTaskHistoryMessage(warnNotice(`清空本地任务历史失败：${value instanceof Error ? value.message : String(value)}`));
      return;
    }
    const cleared = active.length > 0 ? `已清除 ${clearedCount} 条历史记录，进行中的任务已保留` : "任务历史已清空";
    try {
      const { freed, failed } = await desktopTaskHistory.clearFiles(tasksToKeep(active, batchQueue.current().items));
      const size = freed >= 100 * 1024 ? `${cleared}，释放 ${formatSize(freed)}` : cleared;
      setTaskHistoryMessage(failed > 0
        ? warnNotice(`${size}。有 ${failed} 个任务的文件正被占用，下次清空时会再清理。`)
        : okNotice(`${size}。`));
    } catch (value) {
      setTaskHistoryMessage(warnNotice(`${cleared}，但任务文件没有清理：${value instanceof Error ? value.message : String(value)}`));
    }
  }, [batchQueue]);

  const navigateLibrary = useCallback(() => {
    setSection("library");
    setLibraryFilter("all");
    setQuery("");
    // A task may have finished through history polling instead of the active
    // pipeline (for example after an app restart). Refresh on entry as a final
    // guard against rendering the pre-completion library snapshot.
    void loadLibrary();
  }, [loadLibrary]);

  const startMedia = useCallback(async (entry: MediaEntry) => {
    if (activeTaskByMedia.has(entry.id)) return;
    setLibraryMessage(noNotice);
    setTranscriptionError("");
    setTranscriptionAxis(null);
    setTranscriptionMedia(entry);
  }, [activeTaskByMedia]);

  const openAssImport = useCallback(async () => {
    const file = await pickFile(AXIS_FILE_ACCEPT);
    if (!file) return;
    setLibraryMessage(noNotice);
    await openSubtitle(() => readAxisSource(file, editorMode));
  }, [editorMode, openSubtitle]);

  // Adds media from inside the import dialog and hands back the new entry
  const addMediaForImport = useCallback(async (): Promise<MediaEntry | null> => {
    if (mediaDependencyMissing) throw new Error("添加媒体需要工具层（FFmpeg 与 FFprobe），请先在「设置 → 运行环境」安装基础环境。");
    const result = await mediaLibrary.pickAndImport();
    const failures = result.failed ?? [];
    await loadLibrary();
    if (failures.length > 0) throw new Error(failures.map((failure) => `${failure.name}: ${failure.message}`).join("；"));
    return (result.added?.[0] as MediaEntry | undefined) ?? null;
  }, [loadLibrary, mediaDependencyMissing]);

  const transcribeImport = useCallback((entry: MediaEntry, source: AxisSource) => {
    setTranscriptionError("");
    setTranscriptionAxis(source);
    setTranscriptionMedia(entry);
  }, []);

  const closeTranscription = useCallback(() => {
    setTranscriptionMedia(null);
    setTranscriptionAxis(null);
    setAssImport(null);
  }, []);

  // 中文轴 / 双语轴：文字已经齐了，什么都不用算，直接落成可编辑文档。
  // ASS 文件走「打开 ASS」的完整导入：标签、样式和原文件都留着，导出时没改过的行原样写回。
  const importAxis = useCallback(async (media: MediaEntry, source: AxisSource, mode: AssImportMode, opened?: AssOpenPlan) => {
    setAssImportBusy(true);
    setAssImportError("");
    try {
      const axis = sourceAxis(source);
      let count: number;
      if (mode === "add") {
        const [current, fallback] = await Promise.all([documents.read(media.id), assStyles.get().catch(() => "")]);
        const added = opened ? assTracks(opened.imported) : rowTracks(axis.rows);
        await documents.saveImported(media.id,
          addSubtitles(current, styleSheetText(current.styles, fallback), added, axis.filename ?? ""));
        count = opened ? opened.imported.stats.editable : axis.rows.length;
      } else {
        ({ count } = await importWorkbenchAxis(media, source, editorMode, opened));
      }
      setAssImport(null);
      void Events.Emit("document:replaced", media.id);
      setMedia((entries) => entries.map((item) => item.id === media.id
        ? { ...item, documentAvailable: true, documentRemoved: false }
        : item));
      setLibraryMessage(okNotice(mode === "add" ? `已把 ${count} 条字幕加为新轨道，原来的字幕没有动。` : `已导入 ${count} 条字幕，可以直接编辑。`));
      void mediaLibrary.cacheMedia(media.id).then(() => Promise.all([loadLibrary(), loadCacheStatus()])).catch(() => {
        void loadLibrary();
      });
    } catch (value) {
      setAssImportError(value instanceof Error ? value.message : String(value));
    } finally {
      setAssImportBusy(false);
    }
  }, [editorMode, loadCacheStatus, loadLibrary]);

  const confirmTranscription = useCallback(async (
    engine: ExecutionMode, request: TaskRequest, axis: TaskAxis | null,
  ) => {
    if (!transcriptionMedia) return;
    const targetMedia = transcriptionMedia;
    const submittedEditorMode = editorMode;
    setTranscriptionBusy(true);
    setTranscriptionError("");
    try {
      if (engine === "cloud" && !cloudSession?.authenticated) {
        throw new Error("请先登录云端账户");
      }
      const aeg = submittedEditorMode === "aeg" ? transcriptionAxis?.aeg : undefined;
      const task = prepareWorkbenchTask(request, axis, aeg);
      const taskProvider = engine === "local" ? localProvider : cloudProvider;
      const snapshot = await startTranscriptionTask(
        taskProvider, task.request, targetMedia.id, task.axis, reportStartFailure, submittedEditorMode,
      );
      rememberTask(snapshot, targetMedia);
      closeTranscription();
      setSection("tasks");
      void mediaLibrary.cacheMedia(targetMedia.id).then(() => Promise.all([loadLibrary(), loadCacheStatus()])).catch((value) => {
        setLibraryMessage(warnNotice(`任务已启动，但视频缓存创建失败：${value instanceof Error ? value.message : String(value)}`));
      });
    } catch (value) {
      setTranscriptionError(value instanceof Error ? value.message : String(value));
    } finally {
      setTranscriptionBusy(false);
    }
  }, [closeTranscription, cloudProvider, cloudSession?.authenticated, editorMode, loadCacheStatus, loadLibrary, localProvider, rememberTask, transcriptionAxis, transcriptionMedia]);

  const saveCacheLimit = useCallback(async (limit: number) => {
    setCacheBusy(true);
    setCacheMessage("");
    try {
      setCacheStatus(await mediaLibrary.setCacheLimitGB(limit));
      await loadLibrary();
      setCacheMessage("缓存上限已保存，超出部分已按最近使用时间回收。");
    } catch (value) {
      setCacheMessage(value instanceof Error ? value.message : String(value));
    } finally {
      setCacheBusy(false);
    }
  }, [loadLibrary]);

  const clearCache = useCallback(async () => {
    setCacheBusy(true);
    setCacheMessage("");
    try {
      const status = await mediaLibrary.clearVideoCache();
      setCacheStatus(status);
      await loadLibrary();
      setCacheMessage(status.files > 0 ? "已清理缓存；正在编辑的视频副本暂时保留。" : "视频缓存已清理。");
    } catch (value) {
      setCacheMessage(value instanceof Error ? value.message : String(value));
    } finally {
      setCacheBusy(false);
    }
  }, [loadLibrary]);

  // Reconcile every newly completed local task from the durable history so
  // concurrent runs and tasks discovered after an app restart all flip their
  // cards to editable and trigger cloud sync uniformly.
  useEffect(() => {
    for (const item of taskHistory) {
      if (item.provider !== "local") continue;
      if (activeStates.has(item.snapshot.state)) {
        observedActiveLocalTasks.current.add(item.taskId);
      } else if (item.snapshot.state !== "completed") {
        observedActiveLocalTasks.current.delete(item.taskId);
      }
    }
    const completed = taskHistory.filter((item) =>
      item.provider === "local"
      && item.snapshot.state === "completed"
      && item.mediaId
      && !reconciledLocalTasks.current.has(item.taskId));
    if (completed.length === 0) return;
    completed.forEach((item) => reconciledLocalTasks.current.add(item.taskId));
    const newlyFinished = completed.filter((item) => observedActiveLocalTasks.current.delete(item.taskId));
    if (newlyFinished.length > 0) {
      // The local provider writes the document before publishing "completed".
      // Reflect that fact immediately instead of making the cards wait for the
      // library refresh or the cloud-sync effect that follows it.
      const finishedMediaIds = new Set(newlyFinished.map((item) => item.mediaId));
      setMedia((entries) => entries.map((entry) => finishedMediaIds.has(entry.id)
        ? { ...entry, documentAvailable: true, documentRemoved: false }
        : entry));
      setLibraryMessage(okNotice(newlyFinished.length === 1
        ? `"${newlyFinished[0].title}" 字幕处理完成，可以直接编辑。`
        : `${newlyFinished.length} 个任务的字幕处理已完成，可以直接编辑。`));
    }
    void Promise.all([loadLibrary(), loadCacheStatus()]);
  }, [loadCacheStatus, loadLibrary, taskHistory]);

  // Fetch cloud artifacts as a durable completion side effect, independent of
  // how many tasks are running or whether the app restarted mid-run.
  useEffect(() => {
    if (!cloudSession?.authenticated) return;
    const latestByMedia = new Map<string, TaskHistoryEntry>();
    for (const item of taskHistory) {
      if (item.provider !== "cloud" || item.snapshot.state !== "completed" || !item.mediaId) continue;
      const entry = media.find((candidate) => candidate.id === item.mediaId);
      if (!entry || entry.documentAvailable || entry.documentRemoved) continue;
      const existing = latestByMedia.get(item.mediaId);
      if (!existing || Date.parse(item.snapshot.updated_at) > Date.parse(existing.snapshot.updated_at)) {
        latestByMedia.set(item.mediaId, item);
      }
    }
    // Only the newest completed run for a media item may write its document;
    // replaying older history afterward would silently replace fresh subtitles.
    const completed = [...latestByMedia.values()].filter((item) =>
      !reconciledCloudTasks.current.has(item.taskId));
    if (completed.length === 0) return;
    completed.forEach((item) => reconciledCloudTasks.current.add(item.taskId));
    // Hold the cards in 取回字幕中 for the whole download, not just for the frame
    // the snapshot flips on. Released only after the projection has marked the
    // documents available, so the card never falls back to 等待处理 in between.
    const reclaiming = completed.map((item) => item.mediaId);
    setReclaimingMedia((current) => new Set([...current, ...reclaiming]));
    const release = () => setReclaimingMedia((current) => {
      const next = new Set(current);
      reclaiming.forEach((id) => next.delete(id));
      return next;
    });
    void (async () => {
      const adopted = new Set<string>();
      const failed: Array<{ item: TaskHistoryEntry; error: unknown }> = [];
      for (const item of completed) {
        try {
          // A completed snapshot can briefly precede artifact availability.
          // Retry a few times here because active-task polling stops at the
          // terminal state and would otherwise never attempt the download again.
          let lastError: unknown;
          for (let attempt = 0; attempt < 4; attempt += 1) {
            try {
              await cloudProvider.artifacts(item.taskId);
              lastError = undefined;
              break;
            } catch (value) {
              lastError = value;
              if (attempt < 3) await new Promise<void>((resolve) => window.setTimeout(resolve, 1500));
            }
          }
          if (lastError !== undefined) throw lastError;
          adopted.add(item.mediaId);
        } catch (error) {
          reconciledCloudTasks.current.delete(item.taskId);
          failed.push({ item, error });
        }
      }
      if (adopted.size > 0) {
        await Promise.all([loadLibrary(), loadCacheStatus()]);
        setMedia((entries) => entries.map((entry) => adopted.has(entry.id)
          ? { ...entry, documentAvailable: true, documentRemoved: false }
          : entry));
        setTaskHistoryMessage(okNotice(adopted.size === 1
          ? "云端任务已完成，字幕已自动取回，可以直接编辑。"
          : `${adopted.size} 个云端任务的字幕已自动取回，可以直接编辑。`));
      }
      if (failed.length > 0) {
        const first = failed[0];
        const detail = first.error instanceof Error ? first.error.message : String(first.error);
        setTaskHistoryMessage(warnNotice(`“${first.item.title}”已完成，但自动取回字幕失败：${detail}`));
      }
    })().finally(release);
  }, [cloudProvider, cloudSession?.authenticated, loadCacheStatus, loadLibrary, media, taskHistory]);

  // Sync from the reconciled media document, not from activeMedia. This also
  // repairs a completed run discovered after restart. A remote local-sync entry
  // newer than the task is treated as its acknowledgement so reopening the app
  // does not upload the same historical result over and over.
  // Only against a listing that actually arrived and is current: judged
  // against an empty or offline one, every finished task looks unacknowledged.
  const syncBlocked = cloudSession?.syncBlocked ?? "";
  const cloudReachable = cloudSync.syncedAt > 0 && cloudSync.phase !== "offline";
  useEffect(() => {
    if (!cloudSession?.authenticated || cloudLoading || !cloudReachable || syncBlocked === "sync_disabled") return;
    const now = Date.now();
    const latestByFingerprint = new Map<string, { item: TaskHistoryEntry; entry: MediaEntry }>();
    for (const item of taskHistory) {
      // 云端任务的字幕也是本机续跑出来的（relay），同样要同步；Go 侧按 relay 找到本地那一段。
      const syncable = item.provider === "local" || isRelayTaskId(item.taskId);
      if (!syncable || item.snapshot.state !== "completed" || syncedTasks.current.has(item.taskId)) continue;
      const failed = failedSyncTasks.current.get(item.taskId);
      if (failed && (failed.permanent || now < failed.retryAt)) continue;
      const entry = media.find((candidate) => candidate.id === item.mediaId);
      if (!entry?.documentAvailable || !entry.fingerprint || syncDisabled.has(entry.fingerprint)) continue;
      const existing = latestByFingerprint.get(entry.fingerprint);
      if (!existing || Date.parse(item.snapshot.updated_at) > Date.parse(existing.item.snapshot.updated_at)) {
        latestByFingerprint.set(entry.fingerprint, { item, entry });
      }
    }
    const candidates = [...latestByFingerprint.values()].filter(({ item, entry }) => {
      const acknowledged = cloudMedia.some((remote) =>
        remote.fingerprint === entry.fingerprint
        && remote.status === "completed"
        && remote.source === "local_sync"
        && Date.parse(remote.updatedAt) >= Date.parse(item.snapshot.updated_at));
      // 空间满了只收已有条目的更新，新字幕等腾出空间再传。
      const refused = syncBlocked === "sync_full" && !cloudMedia.some((remote) => remote.fingerprint === entry.fingerprint);
      return !acknowledged && !refused;
    });
    if (candidates.length === 0) return;
    candidates.forEach(({ item }) => syncedTasks.current.add(item.taskId));
    setAccountMessage("正在把本机字幕同步到云端…");
    void (async () => {
      let suppressed = 0;
      let uploaded = 0;
      let firstError = "";
      for (const { item, entry } of candidates) {
        try {
          const result = await cloudAccount.syncLocalTask(item.taskId, entry.id, entry.fingerprint, entry.title, entry.duration);
          failedSyncTasks.current.delete(item.taskId);
          if (result.status === "suppressed") suppressed += 1;
          else uploaded += 1;
        } catch (value) {
          syncedTasks.current.delete(item.taskId);
          const detail = errorText(value);
          if (!firstError) firstError = detail;
          const prev = failedSyncTasks.current.get(item.taskId);
          const attempts = (prev?.attempts ?? 0) + 1;
          const permanent = isPermanentSyncFailure(detail);
          const wait = syncRetryBackoffMs[Math.min(attempts - 1, syncRetryBackoffMs.length - 1)]!;
          failedSyncTasks.current.set(item.taskId, { permanent, attempts, retryAt: Date.now() + wait });
        }
      }
      if (uploaded > 0) void loadCloud({ background: true });
      if (firstError) {
        setAccountMessage(`自动同步失败：${cloudErrorText(firstError)}`);
        return;
      }
      setAccountMessage(uploaded === 0
        ? "已保留云端删除设置，本机字幕不会自动重新上传。"
        : suppressed > 0
          ? `已自动同步 ${uploaded} 个本机字幕；另有 ${suppressed} 个按云端删除设置保留在本机。`
          : uploaded === 1 ? "本机字幕已自动同步到云端。" : `已自动同步 ${uploaded} 个本机字幕到云端。`);
    })();
  }, [cloudLoading, cloudMedia, cloudReachable, cloudSession?.authenticated, loadCloud, media, syncBlocked, syncDisabled, taskHistory]);

  const renameMedia = useCallback((entry: MediaEntry) => {
    setDialog({ kind: "rename", entry, value: entry.title });
  }, []);

  const removeMedia = useCallback((entry: MediaEntry) => {
    setDialog({ kind: "remove", entry });
  }, []);

  const deleteSubtitles = useCallback((entry: MediaEntry, cloudEntry?: CloudEntry) => {
    setDialog({ kind: "delete-subtitles", entry, cloudEntry, scope: entry.documentAvailable ? "local" : "cloud" });
  }, []);

  // The switch is a local setting, read from disk, so it needs no network and
  // holds whichever key is signed in.
  useEffect(() => {
    void cloudAccount.syncDisabled().then((listed) => setSyncDisabled(new Set(listed))).catch(() => undefined);
  }, []);

  const toggleCloudSync = useCallback(async (entry: MediaEntry) => {
    if (!entry.fingerprint) return;
    const enable = syncDisabled.has(entry.fingerprint);
    try {
      await cloudAccount.setSyncEnabled(entry.fingerprint, enable);
      setSyncDisabled((current) => {
        const next = new Set(current);
        if (enable) next.delete(entry.fingerprint);
        else next.add(entry.fingerprint);
        return next;
      });
      setLibraryMessage(okNotice(enable
        ? `已恢复“${entry.title}”的云端同步。`
        : `“${entry.title}”不再与云端同步，云端已有的字幕保持不动。`));
      // Back on: the refresh is what uploads what the cloud is missing.
      if (enable) {
        failedSyncTasks.current.clear();
        void loadCloud({ background: true });
      }
    } catch (value) {
      setLibraryMessage(warnNotice(value instanceof Error ? value.message : String(value)));
    }
  }, [loadCloud, syncDisabled]);

  const deleteCloudMedia = useCallback((entry: CloudEntry) => {
    setDialog({ kind: "cloud-remove", entry });
  }, []);

  const mediaBusy = (id: string) => activeTaskByMedia.has(id) || adoptingMedia.has(id)
    || batchQueue.current().items.some((item) => item.mediaId === id && item.status === "running");
  const mediaBusyRef = useRef(mediaBusy);
  mediaBusyRef.current = mediaBusy;

  const removeSelected = useCallback((items: LibraryItem[]) => {
    setDialog({ kind: "remove-many", plan: planRemoval(items, cloudMedia), deleteCloud: false });
  }, [cloudMedia]);

  const submitDialog = useCallback(async () => {
    if (!dialog) return;
    setDialogBusy(true);
    try {
      if (dialog.kind === "remove-many") {
        const { removedMedia, deletedCloud, failed } = await runRemoval(dialog.plan, dialog.deleteCloud, {
          busy: (id) => mediaBusyRef.current(id),
          removeMedia: async (id) => {
            await mediaLibrary.remove(id, false);
            batchQueue.remove(id);
          },
          deleteCloud: (id) => cloudAccount.deleteLibraryEntry(id),
        });
        const gone = new Set(deletedCloud);
        setCloudMedia((current) => current.filter((entry) => !gone.has(entry.id)));
        setTaskHistory((current) => current.filter((item) => !gone.has(item.taskId)));
        // What could not go stays ticked, so it can be tried again.
        setLibrarySelection(failed.length > 0 ? new Set(failed.map((item) => item.key)) : null);
        const done = [
          removedMedia.length > 0 ? `已移除 ${removedMedia.length} 个视频` : "",
          deletedCloud.length > 0 ? `已删除 ${deletedCloud.length} 份云端字幕` : "",
        ].filter(Boolean).join("，");
        setLibraryMessage(failed.length === 0
          ? okNotice(`${done}。`)
          : warnNotice(`${done ? `${done}，` : ""}${failed.length} 个没有成功：${failed.map((item) => `${item.title}（${item.message}）`).join("；")}`));
        setDialog(null);
        await Promise.all([loadLibrary(), deletedCloud.length > 0 ? loadCloud({ background: true }) : null]);
        return;
      }
      if (dialog.kind === "rename") {
        const title = dialog.value.trim();
        if (!title || title === dialog.entry.title) {
          setDialog(null);
          return;
        }
        await mediaLibrary.rename(dialog.entry.id, title);
      } else if (dialog.kind === "remove") {
        await mediaLibrary.remove(dialog.entry.id, false);
        batchQueue.remove(dialog.entry.id);
      } else if (dialog.kind === "delete-subtitles") {
        const { entry, cloudEntry, scope } = dialog;
        // The cloud copy first: if that refusal comes back, the local one the
        // user can still see is untouched.
        if (scope !== "local" && cloudEntry) {
          await cloudAccount.deleteLibraryEntry(cloudEntry.id);
          setCloudMedia((current) => current.filter((item) => item.id !== cloudEntry.id));
          setTaskHistory((current) => current.filter((item) => item.taskId !== cloudEntry.id));
        }
        if (scope !== "cloud" && entry.documentAvailable) {
          // Same predicate the auto-adoption loop above matches on: suppressing
          // an entry it would not have picked up leaves the deleted subtitles
          // being pulled straight back down.
          const remote = cloudMedia.find((item) => hasCloudSubtitles(item) && item.fingerprint === entry.fingerprint);
          if (remote) {
            const key = `${remote.id}:${entry.id}`;
            adoptedCloudEntries.current.add(key);
            setAdoptFailed((current) => new Set([...current, key]));
          }
          await mediaLibrary.deleteDocument(entry.id);
        }
      } else {
        await cloudAccount.deleteLibraryEntry(dialog.entry.id);
        // Gone at once rather than after the listing below comes back.
        setCloudMedia((current) => current.filter((entry) => entry.id !== dialog.entry.id));
        setTaskHistory((current) => current.filter((item) => item.taskId !== dialog.entry.id));
      }
      setDialog(null);
      const touchedCloud = dialog.kind === "cloud-remove" || (dialog.kind === "delete-subtitles" && dialog.scope !== "local");
      await Promise.all([
        dialog.kind !== "cloud-remove" ? loadLibrary() : null,
        touchedCloud ? loadCloud({ background: true }) : null,
      ]);
    } catch (value) {
      setLibraryMessage(warnNotice(value instanceof Error ? value.message : String(value)));
      setDialog(null);
    } finally {
      setDialogBusy(false);
    }
  }, [batchQueue, cloudMedia, dialog, loadCloud, loadLibrary]);

  const relinkMedia = useCallback(async (entry: MediaEntry) => {
    try {
      await mediaLibrary.relink(entry.id);
      await loadLibrary();
    } catch (value) {
      setLibraryMessage(warnNotice(value instanceof Error ? value.message : String(value)));
    }
  }, [loadLibrary]);

  const associateCloudMedia = useCallback(async (entry: CloudEntry) => {
    setLibraryMessage(noNotice);
    setAdoptingCloud((current) => new Set([...current, entry.id]));
    try {
      // Create or reuse the subtitle placeholder first, then attach the chosen
      // file to that same local id. Going through the generic import flow here
      // creates a second media entry beside the downloaded subtitles.
      const localID = await cloudAccount.adoptCloudEntry(entry.id);
      const relinked = await mediaLibrary.relink(localID);
      await loadLibrary();
      if (relinked?.id) setLibraryMessage(okNotice(`已为“${entry.title}”关联本地视频。`));
    } catch (value) {
      setLibraryMessage(warnNotice(value instanceof Error ? value.message : String(value)));
      await loadLibrary();
    } finally {
      setAdoptingCloud((current) => new Set([...current].filter((id) => id !== entry.id)));
    }
  }, [loadLibrary]);

  const signedIn = useCallback(async (session: CloudSession) => {
    setAccountBusy(true);
    setCloudLoading(true);
    setAccountMessage("");
    cloudSyncSeq.current += 1;
    try {
      setCloudSession(session);
      setCloudMedia(await cloudLibraryOf(session));
      cloudListed.current = true;
      setCloudSync({ linked: true, phase: "idle", syncedAt: Date.now(), error: "" });
      const nextCapabilities = await cloudProvider.capabilities().catch(() => null);
      cloudCapabilitiesKnown.current = nextCapabilities !== null;
      setCloudCapabilities(nextCapabilities);
      setAccountMessage(
        session.syncError
          ? `登录成功，但自动同步检查失败：${session.syncError}`
          : `登录成功，已合并视频库并补同步 ${session.synced ?? 0} 个本地字幕${session.syncFailed ? `，${session.syncFailed} 个失败` : ""}。`,
      );
      setSection("library");
    } catch (value) {
      setAccountMessage(cloudErrorText(value));
    } finally {
      setAccountBusy(false);
      setCloudLoading(false);
    }
  }, [cloudProvider]);

  const logout = useCallback(async () => {
    await cloudAccount.logout();
    cloudSyncSeq.current += 1;
    cloudListed.current = false;
    cloudCapabilitiesKnown.current = false;
    setCloudSync({ linked: false, phase: "idle", syncedAt: 0, error: "" });
    setCloudSession({ authenticated: false, running: 0, videos: [] });
    setCloudMedia([]);
    setCloudCapabilities(null);
    setAccountMessage("已退出；本地媒体库保持不变。");
  }, []);

  const saveKeys = useCallback(async (updates: Record<string, string | null>, keyName: string) => {
    const payload = Object.fromEntries(Object.entries(updates).map(([name, value]) => [name, typeof value === "string" ? value.trim() : value]));
    if (!Object.keys(payload).length) {
      setKeysMessage("请输入 Key 后再保存。");
      return;
    }
    setKeysBusy(true);
    setKeysMessage("");
    try {
      setSettings(await fineSubSettings.saveKeys(payload));
      setKeyDraft((current) => Object.fromEntries(Object.entries(current).filter(([name]) => !Object.hasOwn(payload, name))));
      setKeysMessage(`${keyName} 已保存。`);
      await refresh();
    } catch (value) {
      setKeysMessage(value instanceof Error ? value.message : String(value));
    } finally {
      setKeysBusy(false);
    }
  }, [refresh]);

  const saveEngineOption = useCallback(async (engine: string, options: Record<string, boolean | string | null>, name: string) => {
    setKeysBusy(true);
    setKeysMessage("");
    try {
      setSettings(await fineSubSettings.saveEngineOptions(engine, options));
      setKeysMessage(`${name} 已保存。`);
      await refresh();
    } catch (value) {
      setKeysMessage(value instanceof Error ? value.message : String(value));
    } finally {
      setKeysBusy(false);
    }
  }, [refresh]);

  const installRuntime = useCallback(async (target: RuntimeInstallTarget) => {
    setProvisionMessage("");
    setDismissedProvisionJobKey("");
    try {
      setRuntimeProvision(await fineSubRuntime.install(target));
    } catch (value) {
      setProvisionMessage(value instanceof Error ? value.message : String(value));
      await refresh({ silent: true });
    }
  }, [refresh]);

  const installLayerOffline = useCallback(async (layer: RuntimeLayerId) => {
    setProvisionMessage("");
    try {
      const picked = await fineSubRuntime.chooseOfflineArchive(layer);
      if (picked.cancelled || !picked.path) return;
      setDismissedProvisionJobKey("");
      let latest = await fineSubRuntime.status();
      if (latest.job.state === "running") {
        setRuntimeProvision(await fineSubRuntime.cancel());
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => window.setTimeout(resolve, 150));
          latest = await fineSubRuntime.status();
          setRuntimeProvision(latest);
          if (latest.job.state !== "running") break;
        }
        if (latest.job.state === "running") {
          setProvisionMessage("正在停止当前的在线下载，请稍后再选择离线包安装。");
          return;
        }
      }
      setRuntimeProvision(await fineSubRuntime.installLayerOffline(layer, picked.path));
    } catch (value) {
      setProvisionMessage(value instanceof Error ? value.message : String(value));
      await refresh({ silent: true });
    }
  }, [refresh]);

  const removeModels = useCallback(async () => {
    setProvisionMessage("");
    setDismissedProvisionJobKey("");
    try {
      setRuntimeProvision(await fineSubRuntime.removeModels());
      await refresh();
    } catch (value) {
      setProvisionMessage(value instanceof Error ? value.message : String(value));
      await refresh({ silent: true });
    }
  }, [refresh]);

  const removeModelsMoss = useCallback(async () => {
    setProvisionMessage("");
    setDismissedProvisionJobKey("");
    try {
      setRuntimeProvision(await fineSubRuntime.removeModelsMoss());
      await refresh();
    } catch (value) {
      setProvisionMessage(value instanceof Error ? value.message : String(value));
      await refresh({ silent: true });
    }
  }, [refresh]);

  const removeScreenText = useCallback(async () => {
    setProvisionMessage("");
    setDismissedProvisionJobKey("");
    try {
      setRuntimeProvision(await fineSubRuntime.removeScreenText());
      await refresh();
    } catch (value) {
      setProvisionMessage(value instanceof Error ? value.message : String(value));
      await refresh({ silent: true });
    }
  }, [refresh]);

  const removeOptionalLayer = useCallback(async (layer: OptionalLayerId) => {
    setProvisionMessage("");
    setDismissedProvisionJobKey("");
    try {
      setRuntimeProvision(await fineSubRuntime.removeOptionalLayer(layer));
      await refresh();
    } catch (value) {
      setProvisionMessage(value instanceof Error ? value.message : String(value));
      await refresh({ silent: true });
    }
  }, [refresh]);

  const removeUnusedRuntime = useCallback(async (layers: string[]) => {
    setProvisionMessage("");
    try {
      const result = await fineSubRuntime.removeUnused(transcriptionEngine, layers);
      if (result.kept.length > 0) {
        setProvisionMessage(`有 ${result.kept.length} 项未能删除：${result.kept.map((item) => `${item.name}（${item.reason}）`).join("、")}`);
      }
      setRuntimeProvision(await fineSubRuntime.status());
      await refresh({ silent: true });
    } catch (value) {
      setProvisionMessage(value instanceof Error ? value.message : String(value));
      await refresh({ silent: true });
    }
  }, [refresh, transcriptionEngine]);

  // 层状态变了（装完、删掉、换了引擎）就重新问一次清理计划；装的时候不问，装完会再刷新。
  useEffect(() => {
    if (!runtimeProvision || runtimeProvision.job.state === "running") return;
    let current = true;
    fineSubRuntime.cleanupPlan(transcriptionEngine)
      .then((plan) => { if (current) setCleanupPlan(plan); })
      .catch(() => { if (current) setCleanupPlan(null); });
    return () => { current = false; };
  }, [runtimeProvision, transcriptionEngine]);

  const selectTranscriptionEngine = useCallback((engine: string) => {
    setTranscriptionEngine(engine);
    void desktopPreferences.save({ transcriptionEngine: engine }).catch((value) => {
      setKeysMessage(`转写引擎未能保存：${value instanceof Error ? value.message : String(value)}`);
    });
  }, []);

  // 先记下台词由谁转写，再换过去：没存成就不打开。
  const boostTranscriptionEngine = useCallback(async (engine: string) => {
    setKeysBusy(true);
    setKeysMessage("");
    try {
      setSettings(await fineSubSettings.saveEngineOptions(BOOST_ENGINE, { rows: engine }));
      selectTranscriptionEngine(BOOST_ENGINE);
      await refresh({ silent: true });
    } catch (value) {
      setKeysMessage(`引擎增强未能打开：${value instanceof Error ? value.message : String(value)}`);
    } finally {
      setKeysBusy(false);
    }
  }, [refresh, selectTranscriptionEngine]);

  const [checkingEditor, setCheckingEditor] = useState(false);
  const [editorModeMessage, setEditorModeMessage] = useState("");
  const selectingEditorRef = useRef(false);
  const selectEditorMode = useCallback(async (mode: EditorMode) => {
    if (selectingEditorRef.current) return;
    if (mode === editorMode) {
      setEditorModeMessage("");
      return;
    }
    selectingEditorRef.current = true;
    setEditorModeMessage("");
    setCheckingEditor(mode === "aeg");
    try {
      if (mode === "aeg") await desktopWindows.prepareAeg();
      await desktopPreferences.save({ editorMode: mode });
      setEditorMode(mode);
    } catch (error) {
      setEditorModeMessage(`默认编辑器未更改。${errorText(error)}`);
    } finally {
      selectingEditorRef.current = false;
      setCheckingEditor(false);
    }
  }, [editorMode]);

  const cancelRuntimeInstall = useCallback(async () => {
    setProvisionMessage("");
    setDismissedProvisionJobKey("");
    try {
      setRuntimeProvision(await fineSubRuntime.cancel());
    } catch (value) {
      setProvisionMessage(value instanceof Error ? value.message : String(value));
      await refresh({ silent: true });
    }
  }, [refresh]);

  const installPython = useCallback(async () => {
    setMessage("正在准备 Python，以启用本地服务。");
    try {
      setPythonBootstrap(await fineSubRuntime.installPython());
    } catch (value) {
      setMessage(value instanceof Error ? value.message : String(value));
      setPythonBootstrap(await fineSubRuntime.pythonStatus().catch(() => null));
    }
  }, []);

  useEffect(() => {
    if (onboardingCompletedPref !== true) return;
    if (sidecar?.running || pythonBootstrap?.state !== "missing" || !pythonBootstrap.supported || pythonBootstrapStarted.current) return;
    pythonBootstrapStarted.current = true;
    void installPython();
  }, [installPython, onboardingCompletedPref, pythonBootstrap, sidecar?.running]);

  // 首次启动判定：老用户（已有媒体/已登录云端/基础环境已就绪/已标记完成）直接显示主窗口；
  // 真正的新用户则拉起独立的原生引导窗口，避免出现双层套娃窗口。
  useEffect(() => {
    if (onboardingEvaluated.current || onboardingCompletedPref === null || !initialRefreshDone || !initialLibraryDone) return;
    onboardingEvaluated.current = true;
    if (onboardingCompletedPref) return;
    if (shouldAutoCompleteExistingUser({
      onboardingCompleted: false,
      mediaCount: media.length,
      cloudAuthenticated: cloudSession?.authenticated === true,
      provision: runtimeProvision,
    })) {
      setOnboardingCompletedPref(true);
      void desktopPreferences.save({ onboardingCompleted: true }).catch(() => undefined);
      void desktopWindows.showHome().catch(() => undefined);
      return;
    }
    void desktopWindows.openOnboarding(false).catch(() => void desktopWindows.showHome().catch(() => undefined));
  }, [
    cloudSession?.authenticated,
    initialLibraryDone,
    initialRefreshDone,
    media.length,
    onboardingCompletedPref,
    runtimeProvision,
  ]);

  const openOnboardingWizard = useCallback(() => {
    void desktopWindows.openOnboarding(true).catch(() => undefined);
  }, []);

  const runtimeProvisionMissing = runtimeProvision === null;

  // The sidecar is started before the window opens, so the first refresh can
  // land while it is still handshaking, and a start that failed outright never
  // recovers on its own. A transient failure on the follow-up reads leaves the
  // same hole with the sidecar up but the provision state unknown. All of them
  // used to strand the runtime page on permanently disabled buttons until the
  // user found 「重新检查」. Python installation drives its own polling.
  useEffect(() => {
    if (pythonBootstrap?.state === "running") return;
    if (sidecar?.running && !runtimeProvisionMissing) return;
    const timer = window.setInterval(() => void refresh({ silent: true }), sidecarRetryIntervalMs);
    return () => window.clearInterval(timer);
  }, [pythonBootstrap?.state, refresh, runtimeProvisionMissing, sidecar?.running]);

  useEffect(() => {
    if (pythonBootstrap?.state !== "running") return;
    const timer = window.setInterval(() => {
      void fineSubRuntime.pythonStatus().then((status) => {
        setPythonBootstrap(status);
        setMessage(status.message);
        if (status.state === "ready") void refresh();
      }).catch(() => undefined);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [pythonBootstrap?.state, refresh]);

  const runtimeReady = capabilities?.runtime?.ready === true;
  const issues = capabilities?.runtime?.issues ?? [];
  const engines = useMemo(
    () => engineChoices(capabilities, { authenticated: cloudSession?.authenticated === true, remaining: cloudSession?.remaining ?? undefined }),
    [capabilities, cloudSession?.authenticated, cloudSession?.remaining],
  );
  const title = section === "knowledge" ? "知识库" : section === "library"
    ? "媒体库"
    : section === "tasks"
      ? "处理任务"
      : section === "batch"
        ? "批量处理"
      : section === "plugins"
          ? "插件管理"
          : section === "plugin"
            ? activeMountedPlugin?.tool.title ?? "插件工具"
            : section === "account"
              ? "云端账户"
              : section === "adminUsers"
                ? "用户管理"
                : section === "about"
                  ? "关于"
                  : "设置";
  const remoteByFingerprint = useMemo(() => new Map(cloudMedia.filter((entry) => entry.fingerprint).map((entry) => [entry.fingerprint, entry])), [cloudMedia]);
  const cloudOnly = useMemo(() => {
    const localFingerprints = new Set(media.map((entry) => entry.fingerprint));
    return cloudMedia.filter((entry) => !entry.fingerprint || !localFingerprints.has(entry.fingerprint));
  }, [cloudMedia, media]);
  const activeTaskCount = countActiveTasks(taskHistory, cloudSession?.running ?? 0);
  const libraryItems = useMemo<LibraryItem[]>(() => [
    ...media.map((entry): LibraryItem => ({ kind: "local", entry })),
    ...cloudOnly.map((entry): LibraryItem => ({ kind: "cloud", entry })),
  ], [cloudOnly, media]);
  const visibleItems = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return libraryItems.filter((item) => {
      const entry = item.entry;
      const matchesQuery = !needle || entry.title.toLocaleLowerCase().includes(needle)
        || (item.kind === "local" && item.entry.sourcePath.toLocaleLowerCase().includes(needle));
      if (!matchesQuery) return false;
      if (libraryFilter === "all") return true;
      if (libraryFilter === "cloud") return item.kind === "cloud";
      if (libraryFilter === "running") {
        return item.kind === "local"
          ? activeTaskByMedia.has(item.entry.id)
          : activeStates.has(item.entry.status);
      }
      if (item.kind === "cloud") return false;
      if (libraryFilter === "ready") return item.entry.documentAvailable;
      return !item.entry.available;
    }).sort((left, right) => {
      if (sortMode === "name") return left.entry.title.localeCompare(right.entry.title, "zh-CN");
      if (sortMode === "duration") return right.entry.duration - left.entry.duration;
      const leftTime = left.kind === "local" ? left.entry.lastAccess || left.entry.addedAt : Date.parse(left.entry.updatedAt);
      const rightTime = right.kind === "local" ? right.entry.lastAccess || right.entry.addedAt : Date.parse(right.entry.updatedAt);
      return rightTime - leftTime;
    });
  }, [activeTaskByMedia, libraryFilter, libraryItems, query, sortMode]);
  const filterCounts: Record<LibraryFilter, number> = {
    all: libraryItems.length,
    ready: media.filter((entry) => entry.documentAvailable).length,
    running: media.filter((entry) => activeTaskByMedia.has(entry.id)).length + cloudOnly.filter((entry) => activeStates.has(entry.status)).length,
    cloud: cloudOnly.length,
    missing: media.filter((entry) => !entry.available).length,
  };
  return (
    <div className="app-shell" data-file-drop-target>
      <WindowDropOverlay subtitles={section !== "batch"} onFilesDropped={handleDroppedFiles} />
      <UpdateOverlay update={selfUpdate} />
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-wordmark">Nonoka Sub</span>
        </div>
        <span className="nav-label">工作区</span>
        <nav aria-label="主导航">
          {(["library", "tasks"] as const satisfies readonly NavigationSection[]).map((item) => (
            <button className={section === item ? "active" : ""} key={item} title={item === "library" ? "媒体库" : "处理任务"} onClick={() => setSection(item)}>
              <NavIcon kind={item} />
              <span className="nav-text">{item === "library" ? "媒体库" : "处理任务"}</span>
              {item === "library" && libraryItems.length > 0 && <small className="nav-count">{libraryItems.length}</small>}
              {item === "tasks" && activeTaskCount > 0 && <small className="nav-count active-count">{activeTaskCount}</small>}
            </button>
          ))}
          <button className={section === "knowledge" ? "active" : ""} title="知识库" onClick={() => setSection("knowledge")}>
            <NavIcon kind="knowledge" /><span className="nav-text">知识库</span>
          </button>
        </nav>
        <span className="nav-label tools-label">工具</span>
        <nav className="plugin-tools-nav" aria-label="工具">
          <button className={section === "batch" ? "active" : ""} title="批量处理" onClick={() => setSection("batch")}>
            <NavIcon kind="batch" />
            <span className="nav-text">批量处理</span>
            {batchLeft > 0 && <small className={`nav-count${batchState.active ? " active-count" : ""}`}>{batchLeft}</small>}
          </button>
          {pluginTools.map((item) => (
            <button
              className={section === "plugin" && activePluginTool?.pluginId === item.pluginId && activePluginTool.toolId === item.tool.id ? "active" : ""}
              key={`${item.pluginId}:${item.tool.id}`}
              title={`${item.pluginName} · ${item.tool.title}`}
              onClick={() => openPluginTool(item.pluginId, item.tool.id)}
            >
              <PluginToolIcon />
              <span className="nav-text">{item.tool.title}</span>
            </button>
          ))}
          <button className={section === "plugins" ? "active" : ""} title="插件管理" onClick={() => setSection("plugins")}>
            <NavIcon kind="plugins" />
            <span className="nav-text">插件管理</span>
            {/* {plugins.length > 0 && <small className="nav-count">{plugins.length}</small>} */}
          </button>
        </nav>
        <span className="nav-label management-label">管理</span>
        <nav aria-label="管理导航">
          <button className={section === "keys" ? "active" : ""} title="设置" onClick={() => setSection("keys")}>
            <NavIcon kind="settings" />
            <span className="nav-text">设置</span>
          </button>
          {cloudSession?.admin && <button className={section === "adminUsers" ? "active" : ""} title="用户管理" onClick={() => setSection("adminUsers")}>
            <NavIcon kind="adminUsers" />
            <span className="nav-text">Key 管理</span>
          </button>}
          <button className={section === "about" ? "active" : ""} title="关于" onClick={() => setSection("about")}>
            <NavIcon kind="about" />
            <span className="nav-text">关于</span>
          </button>
        </nav>
        <div className="sidebar-spacer" />
        <section className="sidebar-provider" aria-label="转写引擎状态">
          {/* 两种转写引擎的状态并排给出；用哪一个在每次转写时选，这里仅作状态展示与快捷入口。 */}
          <button
            type="button"
            className="sidebar-provider-status sidebar-provider-action"
            onClick={() => openSettings("runtime")}
            title={runtimeReady ? "本机引擎已就绪 · 点击查看运行环境" : "本机引擎需要检查 · 点击前往设置"}
          >
            <span className={`status-dot ${sidecar?.running ? "local" : ""}`} />
            <div>
              <strong>本机</strong>
              <small>{runtimeReady ? "引擎已就绪" : "需要检查环境"}</small>
            </div>
            <svg className="sidebar-provider-chevron" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M6.2 3.8 10.4 8l-4.2 4.2" />
            </svg>
          </button>
          {/* The cloud row doubles as the account entry, so the login state is shown once. */}
          <button
            type="button"
            className="sidebar-provider-status sidebar-provider-action"
            aria-busy={cloudLoading}
            disabled={cloudLoading}
            onClick={() => setSection("account")}
            title={cloudSession?.authenticated ? `云端账户 · 已同步 ${cloudMedia.length} 个字幕记录` : "云端账户"}
          >
            {cloudLoading ? <span className="account-spinner" aria-hidden="true" /> : <span className={`status-dot ${cloudSession?.authenticated ? "online" : ""}`} />}
            <div>
              <strong>Nonoka Cloud</strong>
              <small>{cloudLoading ? "正在验证账户" : !cloudSession?.authenticated ? "未登录 · 点击登录" : cloudSession.name || cloudSession.email || "已登录"}</small>
            </div>
            <svg className="sidebar-provider-chevron" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M6.2 3.8 10.4 8l-4.2 4.2" />
            </svg>
          </button>
        </section>
      </aside>

      <main className="workspace">
        {/* Windows caption strip: only .workspace-titlebar-drag carries the native
            caption region so the theme button beside it never gets swallowed by WM_NCHITTEST. */}
        <div className="workspace-titlebar">
          <div className="workspace-titlebar-drag" aria-hidden="true" />
          <button
            className="titlebar-theme-button"
            type="button"
            aria-label="切换主题"
            title={theme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
            onClick={() => setTheme((value) => value === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? (
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="8" cy="8" r="3" />
                <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M13.2 9.9A5.4 5.4 0 0 1 6.1 2.8a5.5 5.5 0 1 0 7.1 7.1Z" />
              </svg>
            )}
          </button>
          <span className="titlebar-divider" aria-hidden="true" />
        </div>
        <div className={`workspace-scroll${section === "plugin" ? " plugin-workspace-scroll" : ""}${section === "knowledge" ? " knowledge-workspace-scroll" : ""}${narrowSections.has(section) ? " narrow-page" : ""}`}>
          <header className="topbar">
            <div>
              <h1>{title}</h1>
            </div>
            {section === "library" && (
              <div className={`library-search${query ? " has-value" : ""}`}>
                <svg className="library-search-icon" viewBox="0 0 16 16" aria-hidden="true">
                  <circle cx="7.2" cy="7.2" r="4.6" />
                  <path d="m10.7 10.7 3.1 3.1" />
                </svg>
                <input
                  type="text"
                  role="searchbox"
                  aria-label="搜索标题或文件名"
                  placeholder="搜索标题或文件名"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && query) {
                      event.preventDefault();
                      setQuery("");
                    }
                  }}
                />
                {query && (
                  <button
                    type="button"
                    className="library-search-clear"
                    aria-label="清除搜索"
                    title="清除搜索"
                    onClick={() => setQuery("")}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="m4.5 4.5 7 7m0-7-7 7" />
                    </svg>
                  </button>
                )}
              </div>
            )}
            <div className="topbar-actions">
              <UpdateButton update={selfUpdate} />
              {section === "library" ? (
                <>
                <button className="quiet-button" disabled={libraryBusy} title="导入已有的 ASS / SRT 字幕，再选它对应的媒体；也可以直接拖进来" onClick={() => void openAssImport()}>导入字幕文件</button>
                <button className="primary-button" disabled={libraryBusy} onClick={() => void importMedia()}>
                  {!libraryBusy && (
                    <svg className="btn-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M8 3.2v9.6M3.2 8h9.6" />
                    </svg>
                  )}
                  {libraryBusy ? "正在导入…" : "添加媒体"}
                </button>
                </>
              ) : section === "plugins" ? (
                <button className="primary-button" disabled={pluginBusy !== ""} onClick={() => void installPlugin()}>
                  {pluginBusy !== "install" && (
                    <svg className="btn-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M8 3.2v9.6M3.2 8h9.6" />
                    </svg>
                  )}
                  {pluginBusy === "install" ? "正在安装…" : "安装插件"}
                </button>
              ) : section === "keys" ? (
                <>
                  <button className="quiet-button" onClick={openOnboardingWizard}>配置向导</button>
                  <button className="quiet-button" onClick={() => void refresh()} disabled={loadState === "loading"}>{loadState === "loading" ? "正在检查…" : "重新检查"}</button>
                </>
              ) : null}
            </div>
          </header>


          {section === "library" && (
            <LibraryPage
              items={libraryItems}
              visibleItems={visibleItems}
              thumbnails={thumbnails}
              cloudThumbnails={cloudThumbnails}
              adoptingMedia={adoptingMedia}
              adoptingCloud={adoptingCloud}
              remoteByFingerprint={remoteByFingerprint}
              filter={libraryFilter}
              filterCounts={filterCounts}
              sort={sortMode}
              view={viewMode}
              busy={libraryBusy}
              message={libraryMessage.text}
              messageTone={libraryMessage.tone}
              runningTasks={activeTaskByMedia}
              syncing={cloudLoading}
              cloudSync={cloudSync}
              onSync={syncLibraryNow}
              setFilter={setLibraryFilter}
              setSort={setSortMode}
              setView={setViewMode}
              onClearQuery={() => setQuery("")}
              onImport={async () => { await importMedia(); }}
              onOpen={(entry) => void openEditor(entry)}
              onStart={startMedia}
              onCancel={cancelMediaTask}
              onRename={renameMedia}
              onDeleteSubtitles={deleteSubtitles}
              syncDisabled={syncDisabled}
              onToggleSync={toggleCloudSync}
              onRemove={removeMedia}
              onAdoptCloud={adoptLocalSubtitles}
              onEditCloud={editCloudEntry}
              onAssociateCloud={associateCloudMedia}
              onDeleteCloud={deleteCloudMedia}
              onRelink={relinkMedia}
              onDismissMessage={() => setLibraryMessage(noNotice)}
              selection={librarySelection}
              setSelection={setLibrarySelection}
              removalBlocked={(item) => removalBlocked(item, mediaBusy, adoptingCloud)}
              onRemoveSelected={removeSelected}
            />
          )}

          {section === "tasks" && (
            <TasksPage
              tasks={taskHistory}
              media={media}
              activeCount={activeTaskCount}
              message={taskHistoryMessage.text}
              messageTone={taskHistoryMessage.tone}
              logSources={taskLogSources}
              onNavigateLibrary={navigateLibrary}
              onOpenEditor={(entry) => void openEditor(entry)}
              onClearTasks={clearTaskHistory}
              onTaskAction={actOnHistoryTask}
              onDismissMessage={() => setTaskHistoryMessage(noNotice)}
            />
          )}

          {batchVisited && (
            <BatchPage
              active={section === "batch"}
              media={media}
              selected={batchSelected}
              setSelected={setBatchSelected}
              onCloud={executionModeFor(transcriptionEngine) === "cloud"}
              runningTasks={activeTaskByMedia}
              queue={batchState}
              importing={libraryBusy}
              message={libraryMessage.text}
              messageTone={libraryMessage.tone}
              onDismissMessage={() => setLibraryMessage(noNotice)}
              onAddFiles={() => void addBatchFiles()}
              onOpen={(entry) => void openEditor(entry)}
              onEnqueue={(items) => batchQueue.enqueue(items, editorMode)}
              onStop={() => batchQueue.stop()}
              onResume={() => batchQueue.resume()}
              onRetryFailed={() => batchQueue.retryFailed()}
              onRemove={(id) => batchQueue.remove(id)}
              onClearFinished={() => batchQueue.clearFinished()}
              renderSettings={(batch) => batchSettingsReady ? (
                <TranscriptionDialog
                  entry={noMedia}
                  batch={batch}
                  localReady={runtimeReady}
                  localCapabilities={capabilities}
                  cloudCapabilities={cloudCapabilities}
                  settings={settings}
                  localIssue={message || issues[0]?.message}
                  cloudAuthenticated={cloudSession?.authenticated === true}
                  cloudRemaining={cloudSession?.remaining ?? undefined}
                  transcriptionEngine={transcriptionEngine}
                  busy={false}
                  error=""
                  onClose={() => undefined}
                  onOpenSettings={openSettings}
                  onOpenAccount={() => setSection("account")}
                  onStart={async () => undefined}
                />
              ) : <p className="batch-empty">{loadState === "error" ? message || "本地服务尚未启动" : "正在读取设置…"}</p>}
            />
          )}

          {section === "plugins" && (
            <PluginManagerPage
              plugins={plugins}
              busy={pluginBusy}
              message={pluginMessage}
              onInstall={installPlugin}
              onToggle={togglePlugin}
              onUninstall={uninstallPlugin}
              onOpenTool={openPluginTool}
              onDismissMessage={() => setPluginMessage("")}
            />
          )}

          {section === "plugin" && activeMountedPlugin && (
            <PluginPageHost
              mounted={activeMountedPlugin}
              theme={theme}
              onOpenManager={() => setSection("plugins")}
              onOpenLibrary={() => setSection("library")}
              onOpenRuntime={() => openSettings("runtime")}
            />
          )}

          <KnowledgePage active={section === "knowledge"} onNavigateLibrary={() => setSection("library")} />

          {section === "keys" && (
            <SettingsPage
              settings={settings}
              cloudAccount={{ authenticated: cloudAuthenticated === true, llmRemaining: cloudSession?.llmRemaining ?? undefined }}
              drafts={keyDraft}
              busy={keysBusy}
              message={keysMessage}
              cache={cacheStatus}
              cacheBusy={cacheBusy}
              cacheMessage={cacheMessage}
              storage={storageStatus}
              storageProgress={storageProgress}
              storageBusy={storageBusy}
              storageMessage={storageMessage}
              setDrafts={setKeyDraft}
              onSaveKey={saveKeys}
              onSaveEngineOption={saveEngineOption}
              onSaveCacheLimit={saveCacheLimit}
              onClearCache={clearCache}
              onChooseStorage={chooseStorage}
              onRelocateStorage={relocateStorage}
              onResetStorage={resetStorage}
              onCancelStorage={cancelStorage}
              onOpenStorage={openStorage}
              onRefreshStorage={refreshStorageSizes}
              onDismissMessage={() => setKeysMessage("")}
              onDismissCacheMessage={() => setCacheMessage("")}
              onDismissStorageMessage={() => setStorageMessage("")}
              capabilities={capabilities}
              engines={engines}
              transcriptionEngine={transcriptionEngine}
              onSelectEngine={selectTranscriptionEngine}
              onBoostEngine={boostTranscriptionEngine}
              editorMode={editorMode}
              checkingEditor={checkingEditor}
              editorModeMessage={editorModeMessage}
              onDismissEditorModeMessage={() => setEditorModeMessage("")}
              onSelectEditorMode={selectEditorMode}
              onOpenAccount={() => setSection("account")}
              runtime={{
                provisionMessage,
                onDismissProvisionMessage: () => setProvisionMessage(""),
                jobMessageDismissed: provisionJobDismissed,
                onDismissJobMessage: () => setDismissedProvisionJobKey(provisionJobKey),
                provision: runtimeProvision,
                pythonBootstrap,
                sidecar,
                onCancelInstall: cancelRuntimeInstall,
                onInstall: installRuntime,
                onInstallOffline: installLayerOffline,
                onInstallPython: installPython,
                onRemoveModels: removeModels,
                onRemoveModelsMoss: removeModelsMoss,
                onRemoveScreenText: removeScreenText,
                onRemoveOptionalLayer: removeOptionalLayer,
                onRemoveUnused: removeUnusedRuntime,
                cleanup: cleanupPlan,
                onOpenOnboarding: openOnboardingWizard,
              }}
              anchor={settingsAnchor}
            />
          )}

          {section === "adminUsers" && cloudSession?.admin && <AdminUsersPage selfId={cloudSession.userId ?? ""} />}

          {section === "account" && (
            <AccountPage session={cloudSession} busy={accountBusy} message={accountMessage} onSignedIn={signedIn} onLogout={logout} onDismissMessage={() => setAccountMessage("")} />
          )}

          {section === "about" && <AboutPage update={selfUpdate} />}
        </div>
      </main>

      {dialog && <MediaDialog dialog={dialog} busy={dialogBusy} setDialog={setDialog} onSubmit={submitDialog} />}
      {assImport && <AssImportDialog
        key={assImportKey.current}
        source={assImport}
        editorMode={editorMode}
        media={media}
        runningMedia={activeTaskByMedia}
        busy={assImportBusy}
        error={assImportError}
        hidden={transcriptionMedia !== null}
        onClose={() => { if (!assImportBusy) setAssImport(null); }}
        onAddMedia={addMediaForImport}
        onImport={importAxis}
        onTranscribe={transcribeImport}
      />}
      {transcriptionMedia && <TranscriptionDialog
        entry={transcriptionMedia}
        localReady={runtimeReady}
        localCapabilities={capabilities}
        cloudCapabilities={cloudCapabilities}
        settings={settings}
        localIssue={message || issues[0]?.message}
        cloudAuthenticated={cloudSession?.authenticated === true}
        cloudRemaining={cloudSession?.remaining ?? undefined}
        transcriptionEngine={transcriptionEngine}
        busy={transcriptionBusy}
        error={transcriptionError}
        onClose={() => { if (!transcriptionBusy) closeTranscription(); }}
        onOpenSettings={(anchor) => { closeTranscription(); openSettings(anchor); }}
        onOpenAccount={() => { closeTranscription(); setSection("account"); }}
        axisSource={transcriptionAxis ?? undefined}
        onBack={transcriptionAxis ? () => { if (!transcriptionBusy) setTranscriptionMedia(null); } : undefined}
        onStart={confirmTranscription}
      />}
      <CloseDialog working={countActiveTasks(taskHistory) > 0
        || runtimeProvision?.job.state === "running"
        || pythonBootstrap?.state === "running"
        || storageBusy
        || storageProgress?.active === true} />
    </div>
  );
}
