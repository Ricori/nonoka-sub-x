import { System } from "@wailsio/runtime";
import { useEffect, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { FineSubSettingsState, FineSubSettingsUpdates } from "../bridge/settings.ts";
import type { CacheStatus } from "../bridge/library.ts";
import type { RelocationProgress, StorageDestination, StorageStatus, StorageTarget } from "../bridge/storage.ts";
import { StorageLocationsCard } from "../components/StorageLocationsCard.tsx";
import { type CloudLlmAccount, LlmConfigurationCard } from "../components/LlmConfigurationCard.tsx";
import { ProxySettingsCard } from "../components/ProxySettingsCard.tsx";
import { RuntimeSection } from "../components/RuntimeSection.tsx";
import { TranscriptionEngineSection } from "../components/TranscriptionEngineSection.tsx";
import type { EngineChoice } from "../components/engineChoices.ts";
import { useRuntimeCache } from "../components/runtimeCache.ts";
import type { Capabilities } from "../providers/types.ts";
import { CustomSelect } from "../components/CustomSelect.tsx";
import type { EditorMode } from "../editor/mode.ts";
import "./SettingsPage.css";
import { Notice } from "../components/Notice.tsx";

/** The four groups of the page, top to bottom; links elsewhere scroll to one. */
export type SettingsAnchor = "editor" | "engine" | "runtime" | "correction" | "storage";

export const settingsAnchorId = (anchor: SettingsAnchor) => `settings-${anchor}`;

/** 界面隐藏的底层凭据（模型从 Nonoka 托管层下载，不再暴露 HF_TOKEN）。 */
const HIDDEN_ADVANCED_KEYS = new Set(["HF_TOKEN"]);

interface SettingsPageProps {
  settings: FineSubSettingsState | null;
  drafts: Record<string, string>;
  busy: boolean;
  message: string;
  cache: CacheStatus | null;
  cacheBusy: boolean;
  cacheMessage: string;
  storage: StorageStatus | null;
  storageProgress: RelocationProgress | null;
  storageBusy: boolean;
  storageMessage: string;
  setDrafts: Dispatch<SetStateAction<Record<string, string>>>;
  onSaveKey: (updates: FineSubSettingsUpdates, name: string) => Promise<void>;
  onSaveEngineOption: (engine: string, options: Record<string, boolean | string | null>, name: string) => Promise<void>;
  onSaveCacheLimit: (limit: number) => Promise<void>;
  onClearCache: () => Promise<void>;
  onChooseStorage: (target: StorageTarget) => Promise<StorageDestination | null>;
  onRelocateStorage: (target: StorageTarget, destination: string) => Promise<void>;
  onResetStorage: (target: StorageTarget) => Promise<void>;
  onCancelStorage: () => Promise<void>;
  onOpenStorage: (target: StorageTarget) => Promise<void>;
  onRefreshStorage: () => void;
  onDismissMessage: () => void;
  onDismissCacheMessage: () => void;
  onDismissStorageMessage: () => void;
  cloudAccount: CloudLlmAccount;
  capabilities: Capabilities | null;
  engines: EngineChoice[];
  transcriptionEngine: string;
  onSelectEngine: (engine: string) => void;
  onBoostEngine: (engine: string) => Promise<void>;
  editorMode: EditorMode;
  checkingEditor: boolean;
  editorModeMessage: string;
  onDismissEditorModeMessage: () => void;
  onSelectEditorMode: (mode: EditorMode) => void;
  onOpenAccount: () => void;
  runtime: Omit<Parameters<typeof RuntimeSection>[0], "storage" | "storageProgress" | "storageBusy" | "storageMessage" | "onDismissStorageMessage" | "onChooseStorage" | "onRelocateStorage" | "onResetStorage" | "onCancelStorage" | "onOpenStorage" | "runtimeCache">;
  anchor: { target: SettingsAnchor; seq: number } | null;
}

function Group({ anchor, title, children }: { anchor: SettingsAnchor; title: string; children: ReactNode }) {
  return (
    <div className="settings-group" id={settingsAnchorId(anchor)}>
      <h2 className="section-title settings-group-title">{title}</h2>
      {children}
    </div>
  );
}

export function SettingsPage(props: SettingsPageProps) {
  const {
    settings,
    cloudAccount,
    drafts,
    busy,
    message,
    cache,
    cacheBusy,
    cacheMessage,
    storage,
    storageProgress,
    storageBusy,
    storageMessage,
    setDrafts,
    onSaveKey,
    onSaveEngineOption,
    onSaveCacheLimit,
    onClearCache,
    onChooseStorage,
    onRelocateStorage,
    onResetStorage,
    onCancelStorage,
    onOpenStorage,
    onRefreshStorage,
    onDismissMessage,
    onDismissCacheMessage,
    onDismissStorageMessage,
    capabilities,
    engines,
    transcriptionEngine,
    onSelectEngine,
    onBoostEngine,
    editorMode,
    checkingEditor,
    editorModeMessage,
    onDismissEditorModeMessage,
    onSelectEditorMode,
    onOpenAccount,
    runtime,
    anchor,
  } = props;

  const keys = settings?.keys ?? [];
  const baseUrls = settings?.baseUrls ?? [];
  const modelRouting = settings?.modelRouting;
  const modelKeyNames = new Set((modelRouting?.providers ?? []).map((provider) => provider.keyName).filter(Boolean));
  // 联网搜索配置：仅保留检索凭据，隐藏 HF_TOKEN。
  const searchKeys = keys.filter((key) => !modelKeyNames.has(key.name) && !HIDDEN_ADVANCED_KEYS.has(key.name));

  const runtimeLocation = (storage?.locations ?? []).find((location) => location.target === "runtime");
  const runtimeCache = useRuntimeCache(`${runtimeLocation?.directory ?? ""}|${runtimeLocation?.bytes ?? 0}`, onRefreshStorage);

  const [messageSource, setMessageSource] = useState<"engine" | "model">("model");
  const saveFrom = (source: "engine" | "model") => (updates: FineSubSettingsUpdates, name: string) => {
    setMessageSource(source);
    return onSaveKey(updates, name);
  };
  const tone = message.endsWith("已保存。") ? "success" : "warn";

  useEffect(() => {
    if (!anchor) return;
    document.getElementById(settingsAnchorId(anchor.target))?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [anchor]);

  const corrector = capabilities?.correction_engines?.[0] ?? null;
  const correctorIssue = !capabilities ? "本地服务尚未启动" : corrector && !corrector.ready ? corrector.issues[0]?.message ?? "尚未就绪" : "";
  const [platformEnv, setPlatformEnv] = useState<{ OS?: string; Arch?: string } | undefined>(() =>
    typeof window !== "undefined" ? (window as Window & { _wails?: { environment?: { OS?: string; Arch?: string } } })._wails?.environment : undefined,
  );
  useEffect(() => {
    if (platformEnv?.OS) return;
    let alive = true;
    void System.Environment().then(env => {
      if (alive && env) setPlatformEnv({ OS: env.OS, Arch: env.Arch });
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [platformEnv?.OS]);
  const isMac = System.IsMac() || platformEnv?.OS === "darwin";
  const aegUnsupported = isMac || (Boolean(platformEnv?.OS) && (platformEnv?.OS !== "windows" || (Boolean(platformEnv?.Arch) && platformEnv.Arch !== "amd64")));
  const aegLabel = isMac ? "Aeg（macOS 暂不可用）" : aegUnsupported ? "Aeg（当前平台暂不可用）" : "Aeg";

  return (
    <section className="keys-layout">
      <Group anchor="editor" title="字幕编辑器">
        <article className="panel editor-mode-card">
          <div className="editor-mode-row">
            <strong>默认编辑器</strong>
            <CustomSelect<EditorMode>
              ariaLabel="默认字幕编辑器"
              value={editorMode}
              options={[
                { value: "nnk", label: "Nonoka工作台（默认）" },
                { value: "aeg", label: aegLabel, disabled: aegUnsupported },
              ]}
              disabled={checkingEditor}
              onChange={onSelectEditorMode}
            />
          </div>
          {checkingEditor && <p className="editor-mode-status" role="status">正在检查并准备内置 Aeg 资源…</p>}
          <Notice
            className="keys-message editor-mode-notice"
            message={editorModeMessage}
            tone="warn"
            autoDismissMs={0}
            onDismiss={onDismissEditorModeMessage}
          />
        </article>
      </Group>

      <Group anchor="engine" title="转写引擎">
        <TranscriptionEngineSection
          choices={engines}
          current={transcriptionEngine}
          settings={settings}
          drafts={drafts}
          busy={busy}
          message={messageSource === "engine" ? message : ""}
          messageTone={tone}
          onDismissMessage={onDismissMessage}
          setDrafts={setDrafts}
          onSaveKey={saveFrom("engine")}
          onSaveOption={(engine, options, name) => {
            setMessageSource("engine");
            return onSaveEngineOption(engine, options, name);
          }}
          provision={runtime.provision}
          onSelect={onSelectEngine}
          onBoost={(engine) => {
            setMessageSource("engine");
            return onBoostEngine(engine);
          }}
          onOpenRuntime={() => document.getElementById(settingsAnchorId("runtime"))?.scrollIntoView({ block: "start", behavior: "smooth" })}
          onOpenAccount={onOpenAccount}
        />
      </Group>

      <Group anchor="runtime" title="运行环境">
        <RuntimeSection
          {...runtime}
          storage={storage}
          storageProgress={storageProgress}
          storageBusy={storageBusy}
          storageMessage={storageMessage}
          onDismissStorageMessage={onDismissStorageMessage}
          onChooseStorage={onChooseStorage}
          onRelocateStorage={onRelocateStorage}
          onResetStorage={onResetStorage}
          onCancelStorage={onCancelStorage}
          onOpenStorage={onOpenStorage}
          runtimeCache={runtimeCache}
        />
      </Group>

      <Group anchor="correction" title="纠错与翻译">
        {!settings ? (
          <article className="panel unavailable-card">
            <strong>配置服务尚未连接</strong>
            <Notice className="keys-message" message={message} tone={tone} onDismiss={onDismissMessage} />
          </article>
        ) : modelRouting ? (
          <LlmConfigurationCard
            keys={keys}
            baseUrls={baseUrls}
            modelRouting={modelRouting}
            openaiCompatSupportsVideo={settings.openaiCompatSupportsVideo}
            searchKeys={searchKeys}
            correctorIssue={correctorIssue}
            cloudAccount={cloudAccount}
            drafts={drafts}
            busy={busy}
            message={messageSource === "model" ? message : ""}
            messageTone={tone}
            onDismissMessage={onDismissMessage}
            setDrafts={setDrafts}
            onSave={saveFrom("model")}
          />
        ) : null}
      </Group>

      <Group anchor="storage" title="存储与网络">
        <article className="panel storage-network-merged">
          <StorageLocationsCard
            embedded
            status={storage}
            progress={storageProgress}
            busy={storageBusy}
            message={storageMessage}
            cache={cache}
            cacheBusy={cacheBusy}
            cacheMessage={cacheMessage}
            targets={["video"]}
            onChoose={onChooseStorage}
            onRelocate={onRelocateStorage}
            onReset={onResetStorage}
            onCancel={onCancelStorage}
            onOpen={onOpenStorage}
            onSaveCacheLimit={onSaveCacheLimit}
            onClearCache={onClearCache}
            onDismissMessage={onDismissStorageMessage}
            onDismissCacheMessage={onDismissCacheMessage}
          />
          <div className="storage-network-divider" />
          <ProxySettingsCard embedded />
        </article>
      </Group>
    </section>
  );
}
