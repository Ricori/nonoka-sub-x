import { Browser } from "@wailsio/runtime";
import { useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { RuntimeProvisionState } from "../bridge/runtime.ts";
import type { FineSubKeyState, FineSubSettingsState } from "../bridge/settings.ts";
import { transcriptionEngineLabel } from "../app/format.ts";
import { CLOUD_TRANSCRIPTION_ENGINE, DEFAULT_TRANSCRIPTION_ENGINE } from "../providers/types.ts";
import { baseEngine, BOOST_ENGINE, engineBoostView, engineSettings, engineSettingUpdate, engineSettingValue, type EngineChoice } from "./engineChoices.ts";
import { CustomSelect } from "./CustomSelect.tsx";
import { engineLayerStatus, layerLabel, recommendedLayerNote } from "./engineLayers.ts";
import { InfoTip } from "./InfoTip.tsx";
import { Mark } from "./Mark.tsx";
import { Notice, type NoticeTone } from "./Notice.tsx";
import { formatStorageBytes } from "./StorageRelocation.tsx";
// 开关的样式（.block-switch）在这里
import "./TranscriptionDialog.css";
import "./TranscriptionEngineSection.css";

const KIND_TAGS: Record<EngineChoice["kind"], string> = {
  "local-gpu": "本机",
  "cloud-api": "云 API",
  "cloud-service": "Nonoka Cloud",
};

const KIND_NOTES: Record<EngineChoice["kind"], string> = {
  "local-gpu": "在你的电脑上识别语音。需要先装好基础环境和对应的模型。",
  "cloud-api": "音频发给第三方语音识别服务来转写。需要配置 API Key。",
  "cloud-service": "音频交给 Nonoka Cloud 识别，纠错与翻译在本机完成。需要登录云端账户。",
};

const WHISPER_NOTE = "来自 FineSub，由 Whisper、Qwen 等多个模型配合完成，综合推荐。";

const BOOST_TIP = [
  "台词仍由你选的引擎转写，按它的价格计费；每句话是谁说的，改由本机的 MOSS 0.9B 判断。",
  "新建任务时还要打开「说话人分离」，字幕里才会标出说话人。",
  "需要 NVIDIA RTX 30 系及以上显卡，约 8 GB 显存。转写会多花一点时间。",
].join("\n");

const FREE_QUOTA_GUIDE_URL = "https://github.com/Ricori/nonoka-sub-x/blob/main/docs/api-free-quota-guide.md";

const ENGINE_KEY_LINKS: Record<string, { label: string; href: string }> = {
  "gemini-transcribe": { label: "白嫖教程点此", href: FREE_QUOTA_GUIDE_URL },
  "moss-pro": { label: "白嫖教程点此", href: FREE_QUOTA_GUIDE_URL },
  mai2: { label: "白嫖教程点此", href: FREE_QUOTA_GUIDE_URL },
  scribe: { label: "获取 key", href: "https://elevenlabs.io/app/settings/api-keys" },
  "qwen-asr": { label: "获取 key（华北 2 北京地域）", href: "https://bailian.console.aliyun.com/?tab=model#/api-key" },
};

interface TranscriptionEngineSectionProps {
  choices: EngineChoice[];
  current: string;
  settings: FineSubSettingsState | null;
  drafts: Record<string, string>;
  busy: boolean;
  message?: string;
  messageTone?: NoticeTone;
  onDismissMessage?: () => void;
  provision: RuntimeProvisionState | null;
  setDrafts: Dispatch<SetStateAction<Record<string, string>>>;
  onSaveKey: (updates: Record<string, string | null>, name: string) => Promise<void>;
  onSaveOption: (engine: string, options: Record<string, boolean | string | null>, name: string) => Promise<void>;
  onSelect: (engine: string) => void;
  /** 打开「引擎增强」，台词由这个云端引擎转写。 */
  onBoost: (engine: string) => Promise<void>;
  onOpenRuntime: () => void;
  onOpenAccount: () => void;
}

/** The key's state from the snapshot: Nonoka's own engine keys first, then the settings' keys. */
function keyState(settings: FineSubSettingsState | null, name: string): FineSubKeyState | null {
  return settings?.engineKeys?.find((item) => item.name === name) ?? settings?.keys.find((item) => item.name === name) ?? null;
}

function tooltipFor(item: EngineChoice, provision: RuntimeProvisionState | null): string {
  const parts = [KIND_NOTES[item.kind]];
  if (item.id === DEFAULT_TRANSCRIPTION_ENGINE || item.id === CLOUD_TRANSCRIPTION_ENGINE) parts.unshift(WHISPER_NOTE);
  if (item.id === "moss-local") {
    parts.push("需要 NVIDIA RTX 30 系及以上显卡，约 8 GB 显存。");
  }
  if (item.kind === "local-gpu") parts.push("NVIDIA 驱动要 580 或更新。");
  if (item.billing) parts.push(item.billing);
  if (item.kind === "local-gpu") {
    const status = engineLayerStatus(item.layers, provision);
    if (status.known && status.missing.length) {
      const missingBase = status.missing.some((layer) => layer !== "models" && layer !== "models-moss");
      parts.push(missingBase ? "先在下方「运行环境」安装基础环境。" : `先在下方「运行环境」下载 ${status.missing.map(layerLabel).join("、")}（约 ${formatStorageBytes(status.downloadBytes)}）。`);
    }
  }
  const recommended = recommendedLayerNote(item.layers, provision);
  if (recommended) parts.push(recommended);
  const issue = item.issues[0]?.message;
  if (!item.ready && issue) parts.push(`当前状态：${issue}`);
  return parts.join("\n");
}

function statusLabelOf(item: EngineChoice): string {
  if (item.ready) return "已就绪";
  if (item.kind === "cloud-api") return "未配置";
  if (item.kind === "cloud-service") return "未登录";
  return "未就绪";
}

function maskedSummary(state: FineSubKeyState, isAddress: boolean): string {
  if (!state.configured) return isAddress ? "未配置地址" : "未配置";
  if (state.masked.length > 0) {
    return state.masked.map((entry) => `${entry.name ? `${entry.name} · ` : ""}${entry.value}`).join("，");
  }
  return `${state.count} 个已配置`;
}

export function TranscriptionEngineSection(props: TranscriptionEngineSectionProps) {
  const {
    choices,
    current,
    settings,
    drafts,
    busy,
    message = "",
    messageTone = "warn",
    onDismissMessage,
    provision,
    setDrafts,
    onSaveKey,
    onSaveOption,
    onSelect,
    onBoost,
    onOpenRuntime,
    onOpenAccount,
  } = props;

  const [modalEngineId, setModalEngineId] = useState<string | null>(null);
  const closeModal = () => {
    setModalEngineId(null);
    if (message) onDismissMessage?.();
  };
  const base = baseEngine(current, settings?.engineOptions);
  const chosen = choices.find((item) => item.id === base) ?? null;
  const boost = engineBoostView(choices, current, settings?.engineOptions);
  // 增强开着时换到另一家也能增强的云端引擎，增强跟着走；换到别的引擎就关掉。
  const choose = (engine: string) => {
    if (busy || engine === base) return;
    if (current === BOOST_ENGINE && engineBoostView(choices, engine, undefined)?.usable) void onBoost(engine);
    else onSelect(engine);
  };
  const editingEngine = modalEngineId ? choices.find((item) => item.id === modalEngineId) ?? null : null;
  const editingEngineKeyLink = editingEngine ? ENGINE_KEY_LINKS[editingEngine.id] ?? null : null;

  useEffect(() => {
    if (!modalEngineId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeModal();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalEngineId, message, onDismissMessage]);

  const modalKeys = editingEngine ? editingEngine.keys : [];
  const modalUpdates = Object.fromEntries(
    modalKeys.flatMap((name) => {
      const val = (drafts[name] ?? "").trim();
      return val ? [[name, val]] : [];
    }),
  ) as Record<string, string>;
  const modalHasChanges = Object.keys(modalUpdates).length > 0;

  const saveModalKeys = async () => {
    if (!editingEngine || !modalHasChanges) return;
    await onSaveKey(modalUpdates, `${editingEngine.label} 凭据`);
  };

  return (
    <div className="engine-section">
      {!chosen && (
        <p className="engine-missing" role="alert">
          {`当前转写引擎「${transcriptionEngineLabel(current)}」不可用（可能已被移除），请在下面重新选择。`}
        </p>
      )}
      <div className="engine-list panel" role="radiogroup" aria-label="转写引擎">
        {choices.filter((item) => item.id !== BOOST_ENGINE).map((item) => {
          const selected = item.id === base;
          const selectable = item.ready;
          const tip = tooltipFor(item, provision);
          return (
            <div className={`engine-row ${selected ? "selected" : ""} ${!selectable ? "disabled" : ""}`.trim()} key={item.id}>
              <div
                role="radio"
                tabIndex={selectable ? 0 : -1}
                aria-checked={selected}
                aria-disabled={!selectable}
                className="engine-row-main"
                onClick={() => {
                  if (selectable) choose(item.id);
                }}
                onKeyDown={(event) => {
                  if (selectable && (event.key === " " || event.key === "Enter")) {
                    event.preventDefault();
                    choose(item.id);
                  }
                }}
              >
                <span className="engine-radio" aria-hidden="true" />
                <div className="engine-row-title">
                  <strong>{item.label}</strong>
                  <small className={`engine-kind engine-kind-${item.kind}`}>{KIND_TAGS[item.kind]}</small>
                  {selected && <small className="engine-current">当前</small>}
                  <InfoTip text={tip} label={item.label} />
                </div>
                <div className="engine-row-actions" onClick={(event) => event.stopPropagation()}>
                  {(item.kind === "cloud-api" && item.keys.length > 0 || engineSettings(item.id).length > 0) && (
                    <button
                      type="button"
                      className="quiet-button engine-action-btn"
                      onClick={() => setModalEngineId(item.id)}
                    >
                      {item.keys.length > 0 ? "配置 Key" : "设置"}
                    </button>
                  )}
                  {item.kind === "cloud-service" && !item.ready && (
                    <button type="button" className="quiet-button engine-action-btn" onClick={onOpenAccount}>
                      去登录
                    </button>
                  )}
                  <Mark tone={item.ready ? "ok" : "neutral"}>{statusLabelOf(item)}</Mark>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {boost && (
        <div className={`engine-boost panel ${boost.on ? "on" : ""}`.trim()}>
          <div className="engine-boost-copy">
            <div className="engine-row-title">
              <strong>引擎增强</strong>
              <InfoTip text={BOOST_TIP} label="引擎增强" />
            </div>
            <p className={boost.on && !boost.usable ? "warn" : ""}>{boost.note}</p>
          </div>
          <div className="engine-row-actions">
            {boost.installable && (
              <button type="button" className="quiet-button engine-action-btn" onClick={onOpenRuntime}>去安装</button>
            )}
            <label className="block-switch">
              <input
                type="checkbox"
                role="switch"
                aria-label="引擎增强"
                checked={boost.on}
                disabled={busy || (!boost.on && !boost.usable)}
                onChange={(event) => {
                  if (event.target.checked) void onBoost(base);
                  else onSelect(base);
                }}
              />
              <i aria-hidden="true" />
            </label>
          </div>
          {message && !editingEngine && <Notice className="engine-boost-notice" message={message} tone={messageTone} onDismiss={onDismissMessage} />}
        </div>
      )}

      {editingEngine && (
        <div
          className="settings-modal-backdrop"
          role="presentation"
          onClick={closeModal}
        >
          <div
            className="settings-modal panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="engine-key-modal-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="settings-modal-header">
              <div className="settings-modal-title-block">
                <h3 id="engine-key-modal-title">{editingEngine.label} · {editingEngine.keys.length > 0 ? "凭据配置" : "设置"}</h3>
                {(editingEngine.billing || editingEngineKeyLink) && (
                  <p className="settings-modal-subtitle">
                    {editingEngine.billing}
                    {editingEngineKeyLink && (
                      <>
                        {editingEngine.billing ? " · " : ""}
                        <a
                          className="inline-link engine-key-link"
                          href={editingEngineKeyLink.href}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(event) => {
                            event.preventDefault();
                            void Browser.OpenURL(editingEngineKeyLink.href).catch(() =>
                              window.open(editingEngineKeyLink.href, "_blank", "noopener,noreferrer"),
                            );
                          }}
                        >
                          {editingEngineKeyLink.label} ↗
                        </a>
                      </>
                    )}
                  </p>
                )}
              </div>
              <button
                type="button"
                className="settings-modal-close"
                aria-label="关闭"
                onClick={closeModal}
              >
                ×
              </button>
            </header>

            <div className="settings-modal-body">
              <div className="modal-key-list">
                {modalKeys.map((name) => {
                  const state = keyState(settings, name);
                  const isAddress = name.endsWith("_ENDPOINT");
                  if (!state) {
                    return <p className="engine-key-unknown" key={name}>尚未读取到凭据状态，请稍后重试</p>;
                  }
                  const value = drafts[name] ?? "";
                  return (
                    <div className="modal-key-item" key={name}>
                      <div className="modal-key-item-top">
                        <strong>{state.label}</strong>
                        <small title={maskedSummary(state, isAddress)}>{maskedSummary(state, isAddress)}</small>
                      </div>
                      {state.purpose && <p className="modal-key-desc">{state.purpose}</p>}
                      <div className="modal-key-input-row">
                        <input
                          aria-label={state.label}
                          type={isAddress ? "url" : "password"}
                          autoComplete="off"
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          placeholder={state.configured ? "输入新值以替换" : isAddress ? "https://…" : "粘贴 API Key"}
                          value={value}
                          onChange={(event) => setDrafts((drafted) => ({ ...drafted, [name]: event.target.value }))}
                        />
                        {state.configured && (
                          <button
                            type="button"
                            className="runtime-remove-button runtime-compact-btn"
                            disabled={busy}
                            onClick={() => void onSaveKey({ [name]: null }, state.label)}
                          >
                            清除
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
                {engineSettings(editingEngine.id).map((setting) => {
                  const value = engineSettingValue(setting, settings?.engineOptions?.[editingEngine.id]);
                  return (
                    <div className="modal-key-item" key={setting.name}>
                      <div className="modal-key-item-top"><strong>{setting.label}</strong></div>
                      <p className="modal-key-desc">{setting.hint}</p>
                      <CustomSelect
                        ariaLabel={setting.label}
                        value={value}
                        disabled={busy || !settings}
                        placeholder="请选择"
                        options={setting.options}
                        onChange={(next) => void onSaveOption(editingEngine.id, { [setting.name]: engineSettingUpdate(setting, next) }, setting.label)}
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            <footer className="settings-modal-footer">
              <div className="settings-modal-status">
                {message ? (
                  <Notice className="modal-footer-notice" message={message} tone={messageTone} onDismiss={onDismissMessage} />
                ) : (
                  <span>{modalHasChanges ? "有未保存的更改" : modalKeys.length > 0 ? "输入后点击保存" : ""}</span>
                )}
              </div>
              <div className="settings-modal-actions">
                <button type="button" className="quiet-button" onClick={closeModal}>关闭</button>
                {modalKeys.length > 0 && <button
                  type="button"
                  className="primary-button"
                  disabled={busy || !modalHasChanges}
                  onClick={() => void saveModalKeys()}
                >
                  {busy ? "正在保存…" : "保存"}
                </button>}
              </div>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}
