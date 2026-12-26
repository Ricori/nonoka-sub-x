import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { shallowEqual } from "../../../common/createStore.ts";
import {
  automationAPI, automationRunStatus, automationStore, listenAutomationEvents,
  type AutomationDialogEvent, type AutomationScript,
} from "../../../bridge/automation.ts";
import { automationTextExtents } from "../../../subtitles/metrics.ts";
import {
  canRespondToAutomationDialog, reduceAutomationDialog, shouldClearAutomationDialogValues, visibleAutomationDialog,
} from "../../../bridge/automationDialogLifecycle.ts";
import { automationControlColumnCount, automationControlPlacement } from "../../aegAutomation.ts";
import { askModal, modalStore, toast } from "../../store/uiStore.ts";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function AegAutomationManagerModal() {
  const open = modalStore.use(state => state.automationManagerOpen);
  const { scripts, directories, pendingRuns, progress } = automationStore.use(state => ({
    scripts: state.scripts, directories: state.directories, pendingRuns: state.pendingRuns, progress: state.progress,
  }), shallowEqual);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [selectedPath, setSelectedPath] = useState("");
  const [busy, setBusy] = useState(false);
  const selected = scripts.find(script => script.path === selectedPath) ?? scripts[0] ?? null;
  const running = [...pendingRuns].map(runID => progress[runID]).filter(Boolean);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    dialog.showModal();
    void automationAPI.refresh().catch(error => toast(`自动化列表载入失败：${errorText(error)}`));
    return () => { if (dialog.open) dialog.close(); };
  }, [open]);

  useEffect(() => {
    if (!selectedPath || scripts.some(script => script.path === selectedPath)) return;
    setSelectedPath(scripts[0]?.path ?? "");
  }, [scripts, selectedPath]);

  const act = async (operation: () => Promise<unknown>, message: string) => {
    setBusy(true);
    try { await operation(); }
    catch (error) { toast(`${message}：${errorText(error)}`, false, null, 5000); }
    finally { setBusy(false); }
  };

  const addScript = async () => {
    try {
      const path = await automationAPI.pickScript();
      if (!path) return;
      setBusy(true);
      const script = await automationAPI.loadScript(path, false);
      setSelectedPath(script.path);
    } catch (error) { toast(`加载自动化脚本失败：${errorText(error)}`, false, null, 5000); }
    finally { setBusy(false); }
  };

  const removeScript = () => {
    if (!selected || selected.autoload) return;
    void act(async () => {
      await automationAPI.unloadScript(selected.path);
      setSelectedPath("");
    }, "卸载脚本失败");
  };

  const trustScript = async (script: AutomationScript) => {
    const confirmed = await askModal({
      title: "授予脚本完整权限？",
      hint: `“${script.name}”将获得进程、文件和 FFI 权限。只有你明确选择信任时才会启用这些能力。`,
      okLabel: "信任此脚本",
    });
    if (confirmed) void act(() => automationAPI.grantTrust(script.path), "授权脚本失败");
  };

  const revokeTrust = (script: AutomationScript) => {
    void act(() => automationAPI.revokeTrust(script.id), "撤销脚本授权失败");
  };

  const close = () => modalStore.set({ automationManagerOpen: false });
  if (!open) return null;

  return <dialog ref={dialogRef} className="aeg-style-manager-dialog aeg-automation-manager-dialog"
    aria-label="自动化脚本管理器" onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => event.stopPropagation()}>
    <section className="aeg-style-manager-box aeg-automation-manager-box">
      <header className="aeg-style-manager-header">
        <h3>自动化脚本管理器</h3>
        <button type="button" className="x-close" title="关闭" aria-label="关闭自动化管理器" onClick={close}>✕</button>
      </header>
      <div className="aeg-automation-paths">
        <div><b>自动加载</b><code>{directories.autoload || "正在读取…"}</code></div>
        <div><b>包含目录</b><code>{directories.include || "正在读取…"}</code></div>
      </div>
      <div className="aeg-automation-manager-grid">
        <section className="aeg-style-list-panel">
          <h4>脚本 <span>{scripts.length}</span></h4>
          <div className="aeg-style-list" role="listbox" aria-label="自动化脚本">
            {scripts.length ? scripts.map(script => <button type="button" key={script.path}
              className="aeg-style-list-item aeg-automation-script-item" role="option"
              aria-selected={(selected?.path ?? "") === script.path} onClick={() => setSelectedPath(script.path)}>
              <span>{script.name || script.path.split(/[\\/]/).at(-1)}</span>
              <small>{script.autoload ? "自动加载" : "手动"} · {script.loaded ? "已加载" : "未加载"}{script.trusted ? " · 已授权" : " · 沙箱"}</small>
            </button>) : <p className="aeg-style-list-empty">没有已加载的脚本</p>}
          </div>
          <div className="aeg-automation-manager-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void addScript()}>添加脚本…</button>
            <button type="button" className="btn" disabled={busy || !selected || selected.autoload} onClick={removeScript}>移除</button>
            <button type="button" className="btn" disabled={busy || !selected} onClick={() => selected && void act(() => automationAPI.reloadScript(selected.path), "重新加载失败")}>重新加载</button>
            <button type="button" className="btn" disabled={busy} onClick={() => void act(() => automationAPI.reloadAll(), "重新加载全部脚本失败")}>全部重载</button>
            <button type="button" className="btn" disabled={busy} onClick={() => void act(() => automationAPI.rescanAutoload(false), "扫描自动加载目录失败")}>重新扫描</button>
          </div>
        </section>
        <section className="aeg-automation-script-details" aria-label="脚本信息">
          {selected ? <>
            <h4>{selected.name}</h4>
            <p>{selected.description || "无描述"}</p>
            <dl>
              <dt>作者</dt><dd>{selected.author || "—"}</dd>
              <dt>版本</dt><dd>{selected.version || "—"}</dd>
              <dt>位置</dt><dd className="aeg-automation-path">{selected.path}</dd>
              <dt>状态</dt><dd>{selected.autoload ? "自动加载" : "手动加载"} · {selected.loaded ? "已加载" : "未加载"}</dd>
            </dl>
            {selected.reason && <p className="aeg-automation-error" role="alert">{selected.reason}</p>}
            <div className="aeg-automation-macro-list"><b>宏</b>
              {selected.macros.length ? selected.macros.map(macro => <div key={macro.name}>
                <span>{macro.name}</span><small>{macro.description || "无说明"}{macro.hasValidation ? " · 有验证" : ""}{macro.hasActive ? " · 有状态检查" : ""}</small>
              </div>) : <small>此脚本没有注册宏</small>}
            </div>
            {selected.trusted
              ? <button type="button" className="btn" disabled={busy} onClick={() => revokeTrust(selected)}>撤销完整权限</button>
              : <button type="button" className="btn" disabled={busy} onClick={() => void trustScript(selected)}>授予完整权限…</button>}
            <small className="aeg-automation-sandbox-note">默认在受限沙箱中运行。只有信任脚本后，才开放进程、文件和 FFI 能力。</small>
          </> : <p className="aeg-style-list-empty">选择一个脚本以查看信息。</p>}
        </section>
      </div>
      {!!running.length && <div className="aeg-automation-running" role="status">
        {running.map(item => <span key={item.runId}>{item.message || `宏运行中 ${item.value}%`}</span>)}
        <button type="button" className="btn" onClick={() => {
          for (const runID of pendingRuns) void automationAPI.cancelMacro(runID).catch(error => toast(`停止宏失败：${errorText(error)}`));
        }}>停止宏</button>
      </div>}
      <footer className="aeg-style-manager-footer"><button type="button" className="btn primary" onClick={close}>关闭</button></footer>
    </section>
  </dialog>;
}

export function AegAutomationDialog() {
  const [dialog, dispatchDialog] = useReducer(reduceAutomationDialog<AutomationDialogEvent>, null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const pendingRuns = automationStore.use(state => state.pendingRuns);
  const cancelRequestedRuns = automationStore.use(state => state.cancelRequestedRuns);
  const dialogRequests = automationStore.use(state => state.dialogRequests);
  const runState = { pendingRuns, cancelRequestedRuns, dialogRequests };
  const activeDialog = visibleAutomationDialog(dialog, runState);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const dialogButtons = activeDialog?.buttons.length ? activeDialog.buttons : ["OK", "Cancel"];
  const localizeStandardButtons = !!activeDialog && (activeDialog.defaultButtons || activeDialog.buttons.length === 0);

  useEffect(() => listenAutomationEvents({ textExtents: event => {
      void automationTextExtents(event.style, event.text).then(metrics =>
        automationAPI.respondTextExtents(event.runId, event.requestId, { button: "OK", values: metrics }))
        .catch(error => {
          toast(`自动化文本测量失败：${errorText(error)}`, false, null, 5000);
          return automationAPI.respondTextExtents(event.runId, event.requestId, { button: "Cancel", values: {} });
        });
    }, dialog: event => {
      const currentRunState = automationStore.get();
      if (!canRespondToAutomationDialog(event.runId, currentRunState)) return;
      if (event.kind === "file-open" || event.kind === "file-save") {
        const choose = event.kind === "file-open"
          ? automationAPI.openMacroFile(event.options)
          : automationAPI.saveMacroFile(event.options);
        void choose.then(path => {
          if (!canRespondToAutomationDialog(event.runId, automationStore.get())) return;
          return automationAPI.respondDialog(event.runId, event.requestId, {
            button: "OK", values: { path: Array.isArray(path) ? path : path || null },
          });
        }).catch(error => {
          if (!canRespondToAutomationDialog(event.runId, automationStore.get())) return;
          toast(`自动化文件对话框失败：${errorText(error)}`, false, null, 5000);
          void automationAPI.respondDialog(event.runId, event.requestId, { button: "Cancel", values: { path: null } })
            .catch(responseError => {
              if (canRespondToAutomationDialog(event.runId, automationStore.get())) {
                toast(`自动化对话框响应失败：${errorText(responseError)}`, false, null, 5000);
              }
            });
        });
        return;
      }
      setValues(Object.fromEntries(event.controls.filter(control => typeof control.name === "string")
        .map(control => [String(control.name), control.value ?? (control.class === "checkbox" ? false : "")])));
      dispatchDialog({ type: "request", dialog: event, runState: currentRunState });
    } }), []);

  useEffect(() => {
    dispatchDialog({ type: "runs-changed", runState: { pendingRuns, cancelRequestedRuns, dialogRequests } });
  }, [pendingRuns, cancelRequestedRuns, dialogRequests]);

  useEffect(() => {
    if (shouldClearAutomationDialogValues(dialog, { pendingRuns, dialogRequests })) setValues({});
  }, [dialog, pendingRuns, dialogRequests]);

  useLayoutEffect(() => {
    const element = dialogRef.current;
    if (!activeDialog || !element) return;
    element.showModal();
    return () => { if (element.open) element.close(); };
  }, [activeDialog]);

  const respond = (button: string) => {
    if (!activeDialog || !canRespondToAutomationDialog(activeDialog.runId, automationStore.get())) return;
    const current = activeDialog;
    dispatchDialog({ type: "dismiss", runId: current.runId, requestId: current.requestId });
    void automationAPI.respondDialog(current.runId, current.requestId, { button, values })
      .catch(error => {
        if (canRespondToAutomationDialog(current.runId, automationStore.get())) {
          toast(`自动化对话框响应失败：${errorText(error)}`, false, null, 5000);
        }
      });
  };
  const setValue = (name: string, value: unknown) => setValues(current => ({ ...current, [name]: value }));
  const cancelDialog = () => respond(activeDialog?.buttons.includes("Cancel") ? "Cancel" : activeDialog?.buttons.at(-1) ?? "Cancel");
  if (!activeDialog) return null;

  return <dialog ref={dialogRef} className="aeg-style-overlay-dialog aeg-automation-dialog"
    aria-label={activeDialog.title || "自动化输入"} onCancel={event => { event.preventDefault(); cancelDialog(); }}
    onKeyDown={event => event.stopPropagation()}>
    <form className="aeg-automation-dialog-box" onSubmit={event => event.preventDefault()}>
      <header><h3>{activeDialog.title || "自动化"}</h3></header>
      <div className="aeg-automation-controls" style={{
        gridTemplateColumns: `repeat(${automationControlColumnCount(activeDialog.controls)}, minmax(0, max-content))`,
      }}>
        {activeDialog.controls.map((control, index) => {
          const placement = automationControlPlacement(control);
          return <div key={`${String(control.name ?? control.class)}-${index}`} className="aeg-automation-control-cell"
            style={{ gridColumn: `${placement.column} / span ${placement.columnSpan}`,
              gridRow: `${placement.row} / span ${placement.rowSpan}` }}>
            <AutomationControl control={control} value={values[String(control.name ?? "")]}
              onChange={value => typeof control.name === "string" && setValue(control.name, value)} />
          </div>;
        })}
      </div>
      <footer>
        <button type="button" className="btn" onClick={() => void automationAPI.cancelMacro(activeDialog.runId).catch(error => {
          if (automationStore.get().pendingRuns.has(activeDialog.runId)) toast(`停止宏失败：${errorText(error)}`);
        })}>停止宏</button>
        <div className="aeg-automation-dialog-actions">
          {dialogButtons.map((button, index) => <button key={`${button}-${index}`} type="button"
            data-dialog-button-id={button} className={index === 0 ? "btn primary" : "btn"} onClick={() => respond(button)}>
            {localizeStandardButtons && button === "OK" ? "确定"
              : localizeStandardButtons && button === "Cancel" ? "取消" : button}
          </button>)}
        </div>
      </footer>
    </form>
  </dialog>;
}

export function AegAutomationRunStatus() {
  const { pendingRuns, displayRunId, retainedRunId, progress, logs } = automationStore.use(state => ({
    pendingRuns: state.pendingRuns, displayRunId: state.displayRunId, retainedRunId: state.retainedRunId,
    progress: state.progress, logs: state.logs,
  }), shallowEqual);
  useEffect(() => automationRunStatus.attachSurface(), []);
  const runID = displayRunId;
  if (!runID) return null;
  const isPending = pendingRuns.has(runID);
  if (!isPending && retainedRunId !== runID) return null;
  const currentProgress = progress[runID];
  const messages = logs[runID] ?? [];
  return <aside className="aeg-automation-run-status" role="status" aria-live="polite">
    <header><b>自动化</b><span>{isPending ? currentProgress?.message || `${currentProgress?.value ?? 0}%` : "运行完成"}</span>
      {isPending && <button type="button" className="btn" onClick={() => void automationAPI.cancelMacro(runID)
        .catch(error => toast(`停止宏失败：${errorText(error)}`))}>停止</button>}
    </header>
    {messages.length > 0 && <details open><summary>调试输出 · {messages.length}</summary>
      <pre>{messages.join("\n")}</pre>
    </details>}
  </aside>;
}

function AutomationControl({ control, value, onChange }: {
  control: Record<string, unknown>; value: unknown; onChange(value: unknown): void;
}) {
  const kind = String(control.class ?? "edit").toLowerCase();
  const label = typeof control.label === "string" ? control.label : "";
  const items = Array.isArray(control.items) ? control.items.map(String) : [];
  if (kind === "label") return <p className="aeg-automation-label">{label}</p>;
  if (kind === "checkbox") return <label className="aeg-automation-checkbox"><input type="checkbox" checked={!!value}
    onChange={event => onChange(event.target.checked)} />{label}</label>;
  const input = kind === "dropdown"
    ? <select value={String(value ?? items[0] ?? "")} onChange={event => onChange(event.target.value)}>
      {items.map(item => <option key={item} value={item}>{item}</option>)}
    </select>
    : kind === "intedit" || kind === "floatedit" || kind === "slider"
      ? <input type="number" value={String(value ?? "0")} min={typeof control.min === "number" ? control.min : undefined}
        max={typeof control.max === "number" ? control.max : undefined} step={kind === "intedit" ? "1" : "any"}
        onChange={event => onChange(Number(event.target.value))} />
      : kind === "textbox"
        ? <textarea value={String(value ?? "")} onChange={event => onChange(event.target.value)} />
        : <input type={kind === "color" || kind === "coloralpha" ? "color" : "text"} value={String(value ?? "")}
          aria-label={String(control.name ?? "自动化字段值")} onChange={event => onChange(event.target.value)} />;
  return label
    ? <label className={`aeg-automation-control${kind === "textbox" ? " aeg-automation-textbox" : ""}`}>
      <span>{label}</span>{input}
    </label>
    : <div className="aeg-automation-control-input">{input}</div>;
}
