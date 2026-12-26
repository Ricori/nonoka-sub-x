import { Browser } from "@wailsio/runtime";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  AEG_COMMANDS,
  aegCommandDescription,
  aegCommandState,
  aegCommandStore,
  aegShortcutGroups,
  type AegCommandScope,
} from "../../aegCommands.ts";
import {
  areAegPreferencesEqual,
  AEG_PREFERENCE_TREE,
  applyAegPreferencesDraft,
  addAegShortcutBinding,
  readAegPreferences,
  removeAegShortcutBinding,
  resetAegPreferencesDefaults,
  updateAegShortcutBinding,
  type AegPreferencePage,
  type AegPreferencesDraft,
} from "../../aegPreferences.ts";
import { findAegShortcutConflicts } from "../../aegShortcuts.ts";
import { MAX_AEG_AUDIO_LEAD_MS, MIN_AEG_AUDIO_LEAD_MS, parseAegAudioLeadMilliseconds } from "../../aegAudioOptions.ts";
import { modalStore } from "../../store/uiStore.ts";

interface NavigationPage {
  page: AegPreferencePage;
  depth: number;
  parentID: string | null;
  ancestorIDs: string[];
}

function flattenNavigation(pages: readonly AegPreferencePage[], depth = 0, parentID: string | null = null, ancestors: string[] = []): NavigationPage[] {
  return pages.flatMap(page => [
    { page, depth, parentID, ancestorIDs: ancestors },
    ...flattenNavigation(page.children, depth + 1, page.id, [...ancestors, page.id]),
  ]);
}

const navigationPages = flattenNavigation(AEG_PREFERENCE_TREE);
const navigationByID = new Map(navigationPages.map(item => [item.page.id, item]));
let lastSelectedPreferencePage = "audio";

interface ShortcutRow {
  scope: AegCommandScope;
  commandID: string;
  description: string;
  shortcut: string;
  index: number;
}

interface BindingSelection {
  scope: AegCommandScope;
  commandID: string;
  index: number;
}

interface BindingEditor {
  scope: AegCommandScope;
  commandID: string;
  sourceCommandID: string | null;
  index: number | null;
  shortcut: string;
}

type DraftUpdate = (update: (current: AegPreferencesDraft) => AegPreferencesDraft) => void;
type AegAudioLeadField = "leadInMs" | "leadOutMs";

function bindingKey(binding: BindingSelection): string {
  return `${binding.scope}/${binding.commandID}/${binding.index}`;
}

function shortcutName(event: KeyboardEvent<HTMLInputElement>): string | null {
  if (["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(event.key)) return null;
  if (event.key === "Tab") return null;
  const key = event.code.startsWith("Numpad")
    ? `KP_${event.code.slice("Numpad".length)}`
    : ({ ArrowLeft: "Left", ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down", " ": "Space" } as Record<string, string>)[event.key]
      ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  const modifiers = `${event.ctrlKey || event.metaKey ? "Ctrl+" : ""}${event.shiftKey ? "Shift+" : ""}${event.altKey ? "Alt+" : ""}`;
  return modifiers + key;
}

function captureFocusWithin(container: HTMLElement | null, event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== "Tab" || !container) return;
  const focusable = [...container.querySelectorAll<HTMLElement>(
    'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
  )].filter(element => !element.hidden && element.getAttribute("aria-hidden") !== "true");
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function AegInterfacePreferencesPage({ draft, updateDraft }: { draft: AegPreferencesDraft; updateDraft: DraftUpdate }) {
  return <>
    <fieldset className="aeg-preference-fieldset">
      <legend>编辑框</legend>
      <label className="aeg-preference-checkbox"><input type="checkbox" aria-label="启用提示" checked={draft.callTipsEnabled}
        onChange={event => {
          const callTipsEnabled = event.currentTarget.checked;
          updateDraft(current => ({ ...current, callTipsEnabled }));
        }} />启用提示</label>
      <label className="aeg-preference-checkbox"><input type="checkbox" aria-label="启用语法高亮" checked={draft.syntaxHighlightEnabled}
        onChange={event => {
          const syntaxHighlightEnabled = event.currentTarget.checked;
          updateDraft(current => ({ ...current, syntaxHighlightEnabled }));
        }} />启用语法高亮</label>
      <small>修改在应用前只保留为草稿。</small>
    </fieldset>
    <fieldset className="aeg-preference-fieldset">
      <legend>字符计数</legend>
      <label className="aeg-preference-number">每行字符上限
        <input aria-label="每行字符上限" type="number" min="0" max="1000" step="1" value={draft.characterOptions.limit}
          onChange={event => {
            const value = event.currentTarget.valueAsNumber;
            if (Number.isInteger(value) && value >= 0 && value <= 1000) {
              updateDraft(current => ({ ...current, characterOptions: { ...current.characterOptions, limit: value } }));
            }
          }} />
      </label>
      <label className="aeg-preference-checkbox"><input type="checkbox" checked={draft.characterOptions.ignoreWhitespace}
        onChange={event => {
          const ignoreWhitespace = event.currentTarget.checked;
          updateDraft(current => ({ ...current, characterOptions: { ...current.characterOptions, ignoreWhitespace } }));
        }} />忽略空白</label>
      <label className="aeg-preference-checkbox"><input type="checkbox" checked={draft.characterOptions.ignorePunctuation}
        onChange={event => {
          const ignorePunctuation = event.currentTarget.checked;
          updateDraft(current => ({ ...current, characterOptions: { ...current.characterOptions, ignorePunctuation } }));
        }} />忽略标点</label>
      <small>范围 0–1000；0 关闭超限警示。修改在应用前只保留为草稿。</small>
    </fieldset>
  </>;
}

function AegAudioPreferencesPage({ draft, updateDraft }: { draft: AegPreferencesDraft; updateDraft: DraftUpdate }) {
  const [leadInputValues, setLeadInputValues] = useState(() => ({
    leadInMs: String(draft.audioOptions.leadInMs),
    leadOutMs: String(draft.audioOptions.leadOutMs),
  }));
  useEffect(() => {
    setLeadInputValues({
      leadInMs: String(draft.audioOptions.leadInMs),
      leadOutMs: String(draft.audioOptions.leadOutMs),
    });
  }, [draft.audioOptions]);

  const updateLeadInput = (field: AegAudioLeadField, value: string) => {
    setLeadInputValues(current => ({ ...current, [field]: value }));
    const milliseconds = parseAegAudioLeadMilliseconds(value);
    if (milliseconds === undefined) return;
    updateDraft(current => ({ ...current, audioOptions: { ...current.audioOptions, [field]: milliseconds } }));
  };
  const commitLeadInput = (field: AegAudioLeadField) => {
    const milliseconds = parseAegAudioLeadMilliseconds(leadInputValues[field]);
    if (milliseconds === undefined) {
      setLeadInputValues(current => ({ ...current, [field]: String(draft.audioOptions[field]) }));
      return;
    }
    updateDraft(current => ({ ...current, audioOptions: { ...current.audioOptions, [field]: milliseconds } }));
    setLeadInputValues(current => ({ ...current, [field]: String(milliseconds) }));
  };
  const leadInput = (field: AegAudioLeadField, label: string) => <label className="aeg-preference-number aeg-audio-lead-length">{label}
    <input aria-label={label} type="number" min={MIN_AEG_AUDIO_LEAD_MS} max={MAX_AEG_AUDIO_LEAD_MS} step="1"
      value={leadInputValues[field]}
      onChange={event => updateLeadInput(field, event.currentTarget.value)}
      onBlur={() => commitLeadInput(field)} />
  </label>;

  return <>
  <fieldset className="aeg-preference-fieldset aeg-audio-preference-fieldset">
    <legend>选项</legend>
    <label className="aeg-preference-checkbox aeg-audio-snap-enabled"><input type="checkbox" aria-label="默认吸附标记" checked={draft.audioOptions.snapEnabled}
      onChange={event => {
        const snapEnabled = event.currentTarget.checked;
        updateDraft(current => ({ ...current, audioOptions: { ...current.audioOptions, snapEnabled } }));
      }} />默认吸附标记</label>
    <label className="aeg-preference-checkbox aeg-audio-auto-focus"><input type="checkbox" aria-label="鼠标悬停时聚焦音频区"
      checked={draft.audioOptions.autoFocus}
      onChange={event => {
        const autoFocus = event.currentTarget.checked;
        updateDraft(current => ({ ...current, audioOptions: { ...current.audioOptions, autoFocus } }));
      }} />鼠标悬停时聚焦音频区</label>
    {leadInput("leadInMs", "默认开始提前（毫秒）")}
    {leadInput("leadOutMs", "默认结束延后（毫秒）")}
    <label className="aeg-preference-number aeg-audio-snap-distance"><span>标记会吸附的最大距离（像素）</span>
      <input aria-label="标记会吸附的最大距离（像素）" type="number" min="0" max="25" step="1"
        value={draft.audioOptions.snapDistancePixels}
        onChange={event => {
          const snapDistancePixels = event.currentTarget.valueAsNumber;
          if (Number.isInteger(snapDistancePixels) && snapDistancePixels >= 0 && snapDistancePixels <= 25) {
            updateDraft(current => ({ ...current, audioOptions: { ...current.audioOptions, snapDistancePixels } }));
          }
        }} />
    </label>
    <small>吸附距离 0–25 px，开始提前与结束延后时长各为 0–36000 ms；按住 Shift 可临时反转吸附。修改在应用前只保留为草稿。</small>
  </fieldset>
  <fieldset className="aeg-preference-fieldset">
    <legend>显示</legend>
    <label className="aeg-preference-checkbox"><input type="checkbox" aria-label="视频位置" checked={draft.audioOptions.showVideoPosition}
      onChange={event => {
        const showVideoPosition = event.currentTarget.checked;
        updateDraft(current => ({ ...current, audioOptions: { ...current.audioOptions, showVideoPosition } }));
      }} />视频位置</label>
  </fieldset>
  </>;
}

function AegVideoPreferencesPage({ draft, updateDraft }: { draft: AegPreferencesDraft; updateDraft: DraftUpdate }) {
  return <fieldset className="aeg-preference-fieldset">
    <legend>视频与字幕同步</legend>
    <label className="aeg-preference-checkbox"><input type="checkbox" aria-label="选择行时定位视频到字幕开始时间"
      checked={draft.videoOptions.subtitleSyncEnabled}
      onChange={event => {
        const subtitleSyncEnabled = event.currentTarget.checked;
        updateDraft(current => ({ ...current, videoOptions: { ...current.videoOptions, subtitleSyncEnabled } }));
      }} />选择行时定位视频到字幕开始时间</label>
    <small>活动字幕行变化时，停止视频并定位到该行开始时间。修改在应用前只保留为草稿。</small>
  </fieldset>;
}

function HotkeysPage({ draft, updateDraft, onEditingChange }: {
  draft: AegPreferencesDraft;
  updateDraft: DraftUpdate;
  onEditingChange(active: boolean): void;
}) {
  const groups = useMemo(() => aegShortcutGroups(), []);
  aegCommandStore.use(state => state.revision);
  const [query, setQuery] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<AegCommandScope>>(() => new Set());
  const [selectedScope, setSelectedScope] = useState<AegCommandScope | null>(null);
  const [selection, setSelection] = useState<BindingSelection | null>(null);
  const [editing, setEditing] = useState<BindingEditor | null>(null);
  const [editError, setEditError] = useState("");
  const editInput = useRef<HTMLInputElement>(null);
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());

  useEffect(() => () => onEditingChange(false), [onEditingChange]);

  useEffect(() => {
    if (!query.trim()) return;
    setExpandedGroups(current => new Set([...current, ...groups.map(group => group.scope)]));
  }, [query, groups]);

  useEffect(() => {
    if (!editing) return;
    const frame = requestAnimationFrame(() => editInput.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [editing?.scope, editing?.index]);

  const allRows: ShortcutRow[] = groups.flatMap(group => Object.entries(draft.shortcuts[group.scope] ?? {}).flatMap(([commandID, shortcuts]) =>
    (shortcuts ?? []).map((shortcut, index) => ({
      scope: group.scope,
      commandID,
      description: aegCommandDescription(commandID),
      shortcut,
      index,
    })),
  ));
  if (editing?.index === null) {
    allRows.push({
      scope: editing.scope,
      commandID: editing.commandID,
      description: aegCommandDescription(editing.commandID),
      shortcut: editing.shortcut,
      index: -1,
    });
  }
  const loweredQuery = query.trim().toLocaleLowerCase();
  const visibleRows = loweredQuery
    ? allRows.filter(row => row.commandID.toLocaleLowerCase().includes(loweredQuery)
      || row.shortcut.toLocaleLowerCase().includes(loweredQuery))
    : allRows;
  const rowsByScope = new Map(groups.map(group => [group.scope, visibleRows.filter(row => row.scope === group.scope)]));
  const selectedRow = selection ? allRows.find(row => bindingKey(row) === bindingKey(selection)) ?? null : null;
  const filteredSelectedRow = selectedRow && visibleRows.some(row => bindingKey(row) === bindingKey(selectedRow)) ? selectedRow : null;
  const conflicts = findAegShortcutConflicts(draft.shortcuts);
  const conflictingBindings = new Set(conflicts.flatMap(conflict => conflict.commandIDs.map(commandID =>
    `${conflict.shortcut.toLowerCase()}/${commandID}`,
  )));
  const conflictLabels = new Map(AEG_COMMANDS.map(command => [command.id, command.label]));
  function beginNewBinding() {
    if (!selectedScope) return;
    setExpandedGroups(current => new Set([...current, selectedScope]));
    setSelection({ scope: selectedScope, commandID: "", index: -1 });
    setEditing({ scope: selectedScope, commandID: "", sourceCommandID: null, index: null, shortcut: "" });
    onEditingChange(true);
    setEditError("");
  }

  function cancelEditing() {
    const adding = editing?.index === null;
    setEditing(null);
    onEditingChange(false);
    setEditError("");
    if (adding) setSelection(null);
  }

  function beginEditBinding(row: ShortcutRow) {
    setSelectedScope(row.scope);
    setSelection(row);
    setEditing({ scope: row.scope, commandID: row.commandID, sourceCommandID: row.commandID, index: row.index, shortcut: row.shortcut });
    onEditingChange(true);
    setEditError("");
  }

  function saveBinding() {
    if (!editing || !editing.shortcut.trim()) {
      setEditError("请按下一个快捷键。");
      return;
    }
    const targetID = editing.commandID;
    const targetBindings = draft.shortcuts[editing.scope][targetID] ?? [];
    const updatesCurrentBinding = editing.index !== null && editing.sourceCommandID === targetID;
    const duplicate = targetBindings.some((key, index) => key.toLowerCase() === editing.shortcut.trim().toLowerCase()
      && !(updatesCurrentBinding && index === editing.index));
    if (duplicate) {
      setEditError("该命令已在此作用域使用这个键位。");
      return;
    }

    let next = draft;
    let targetIndex = editing.index ?? targetBindings.length;
    if (editing.index === null) {
      next = addAegShortcutBinding(next, editing.scope, targetID, editing.shortcut);
      targetIndex = (next.shortcuts[editing.scope][targetID] ?? []).length - 1;
    } else if (editing.sourceCommandID === targetID) {
      next = updateAegShortcutBinding(next, editing.scope, targetID, editing.index, editing.shortcut);
    } else if (editing.sourceCommandID !== null) {
      next = removeAegShortcutBinding(next, editing.scope, editing.sourceCommandID, editing.index);
      targetIndex = next.shortcuts[editing.scope][targetID]?.length ?? 0;
      next = addAegShortcutBinding(next, editing.scope, targetID, editing.shortcut);
      targetIndex = (next.shortcuts[editing.scope][targetID] ?? []).length - 1;
    }

    updateDraft(() => next);
    setSelection({ scope: editing.scope, commandID: targetID, index: targetIndex });
    setSelectedScope(editing.scope);
    setExpandedGroups(current => new Set([...current, editing.scope]));
    setEditing(null);
    onEditingChange(false);
    setEditError("");
    requestAnimationFrame(() => rowRefs.current.get(bindingKey({ scope: editing.scope, commandID: targetID, index: targetIndex }))?.focus());
  }

  function deleteBinding(row: ShortcutRow) {
    const { scope, commandID, index } = row;
    updateDraft(current => removeAegShortcutBinding(current, scope, commandID, index));
    setSelection(null);
  }

  function deleteSelectedBinding() {
    if (filteredSelectedRow) deleteBinding(filteredSelectedRow);
  }

  function onRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, row: ShortcutRow) {
    const index = visibleRows.findIndex(candidate => bindingKey(candidate) === bindingKey(row));
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const nextRow = visibleRows[index + (event.key === "ArrowDown" ? 1 : -1)];
      if (nextRow) {
        setSelection(nextRow);
        setSelectedScope(nextRow.scope);
        requestAnimationFrame(() => rowRefs.current.get(bindingKey(nextRow))?.focus());
      }
    } else if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      beginEditBinding(row);
    } else if (event.key === "Delete") {
      event.preventDefault();
      setSelection(row);
      deleteBinding(row);
    }
    event.stopPropagation();
  }

  function renderGroupRows(group: ReturnType<typeof aegShortcutGroups>[number]) {
    const rows = rowsByScope.get(group.scope) ?? [];
    const expanded = expandedGroups.has(group.scope);
    const selectedInGroup = selectedRow?.scope === group.scope;
    return <tbody key={group.scope}>
      <tr className={selectedScope === group.scope ? "aeg-hotkey-scope selected" : "aeg-hotkey-scope"}>
        <th colSpan={3} scope="rowgroup">
          <button type="button" aria-expanded={expanded} onClick={() => {
            setSelectedScope(group.scope);
            setExpandedGroups(current => {
              const next = new Set(current);
              if (next.has(group.scope)) next.delete(group.scope);
              else next.add(group.scope);
              return next;
            });
          }}>
            <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>{group.label}
            <small>{rows.length}</small>
          </button>
        </th>
      </tr>
      {expanded && rows.map(row => {
        const selected = !!selection && bindingKey(selection) === bindingKey(row);
        const rowConflict = conflictingBindings.has(`${row.shortcut.toLowerCase()}/${row.commandID}`);
        const commandState = aegCommandState(row.commandID);
        const commandStatus = !commandState.registered ? "未接入（暂不可用）"
          : commandState.enabled ? "已接入（可用）" : "已接入（当前不可用）";
        return <tr key={bindingKey(row)} ref={element => {
          if (element) rowRefs.current.set(bindingKey(row), element);
          else rowRefs.current.delete(bindingKey(row));
        }} tabIndex={selected || (!filteredSelectedRow && rows[0] && bindingKey(rows[0]) === bindingKey(row)) ? 0 : -1}
          aria-selected={selected} className={`${selected ? "selected " : ""}${rowConflict ? "conflict" : ""}`.trim()}
          onFocus={() => { setSelection(row); setSelectedScope(row.scope); }}
          onClick={() => { setSelection(row); setSelectedScope(row.scope); }}
          onDoubleClick={() => beginEditBinding(row)} onKeyDown={event => onRowKeyDown(event, row)}>
          <td className="aeg-hotkey-shortcut">{row.shortcut}</td>
          <td><span>{row.commandID}</span><small className={`aeg-hotkey-command-status${commandState.registered ? "" : " unavailable"}`}>{commandStatus}</small></td>
          <td className="aeg-hotkey-description">{row.description}</td>
        </tr>;
      })}
      {expanded && !rows.length && <tr><td colSpan={3} className="aeg-hotkey-empty">
        {loweredQuery ? "无匹配键位" : selectedInGroup ? "此作用域尚无快捷键；可新建绑定。" : "无已配置键位"}
      </td></tr>}
    </tbody>;
  }

  return <section className="aeg-hotkeys-page" aria-label="快捷键设置" onKeyDown={event => {
    if (event.key === "Escape" && editing) {
      event.preventDefault();
      event.stopPropagation();
      cancelEditing();
    }
  }}>
    <div className="aeg-hotkey-toolbar">
      <input type="search" aria-label="搜索快捷键" placeholder="搜索命令或快捷键" value={query} onChange={event => setQuery(event.currentTarget.value)} />
      <button type="button" className="btn" disabled={!selectedScope || !!editing} onClick={beginNewBinding}>新建</button>
      <button type="button" className="btn" disabled={!filteredSelectedRow || !!editing} onClick={() => filteredSelectedRow && beginEditBinding(filteredSelectedRow)}>编辑</button>
      <button type="button" className="btn" disabled={!filteredSelectedRow || !!editing} onClick={deleteSelectedBinding}>删除</button>
    </div>
    <label className="aeg-medusa-option"><input type="checkbox" checked={draft.medusaTimingHotkeys}
      onChange={event => {
        const medusaTimingHotkeys = event.currentTarget.checked;
        updateDraft(current => ({ ...current, medusaTimingHotkeys }));
      }} />
      启用 Medusa 数字小键盘全局热键
    </label>
    <p className="aeg-hotkey-hint">按 Aegisub 3.4.2 的作用域分别保存键位。为尚未开放的命令配置的快捷键会保留，命令开放后生效。</p>
    {editing && <div className="aeg-hotkey-editor" role="group" aria-label={editing.index === null ? "新建快捷键绑定" : "编辑快捷键绑定"}>
      <label>命令
        <input aria-label="快捷键命令" list="aeg-hotkey-command-options" value={editing.commandID} onChange={event => {
          const commandID = event.currentTarget.value;
          setEditing(current => current ? { ...current, commandID } : current);
          if (editing.index === null) setSelection({ scope: editing.scope, commandID, index: -1 });
          setEditError("");
        }} />
        <datalist id="aeg-hotkey-command-options">
          {AEG_COMMANDS.map(command => <option key={command.id} value={command.id} label={command.label} />)}
        </datalist>
      </label>
      <label>快捷键
        <input ref={editInput} aria-label="按下快捷键" value={editing.shortcut} readOnly placeholder="点击后按下组合键" onKeyDown={event => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancelEditing();
            return;
          }
          const shortcut = shortcutName(event);
          if (!shortcut) return;
          event.preventDefault();
          event.stopPropagation();
          setEditing(current => current ? { ...current, shortcut } : current);
          setEditError("");
        }} />
      </label>
      {editError && <span className="aeg-hotkey-edit-error" role="alert">{editError}</span>}
      <button type="button" className="btn" onClick={cancelEditing}>取消编辑</button>
      <button type="button" className="btn primary" disabled={!editing.shortcut.trim()} onClick={saveBinding}>完成</button>
    </div>}
    <div className="aeg-hotkey-table-wrap" role="region" aria-label="按作用域排列的快捷键">
      <table className="aeg-hotkey-table">
        <thead><tr><th scope="col">快捷键</th><th scope="col">命令</th><th scope="col">说明</th></tr></thead>
        {groups.map(renderGroupRows)}
      </table>
    </div>
    {conflicts.length > 0 && <div className="aeg-shortcut-conflicts" role="alert">冲突：{conflicts.map(conflict =>
      `${conflict.shortcut}（${conflict.commandIDs.map(id => conflictLabels.get(id) ?? id).join("、")}）`).join("；")}</div>}
  </section>;
}

/** Aeg 选项窗口：草稿只在 Apply/OK 提交，关闭操作直接丢弃未提交改动。 */
export function AegPreferencesModal() {
  const open = modalStore.use(state => state.aegShortcutOpen);
  const [draft, setDraft] = useState<AegPreferencesDraft>(() => readAegPreferences());
  const [baseline, setBaseline] = useState<AegPreferencesDraft>(() => readAegPreferences());
  const [activePage, setActivePage] = useState(() => navigationByID.has(lastSelectedPreferencePage) ? lastSelectedPreferencePage : "audio");
  const [expandedBranches, setExpandedBranches] = useState<ReadonlySet<string>>(() => new Set(["interface"]));
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [hotkeyEditActive, setHotkeyEditActive] = useState(false);
  const [dialogSession, setDialogSession] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const navButtons = useRef(new Map<string, HTMLButtonElement>());
  const returnFocus = useRef<HTMLElement | null>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const dirty = !areAegPreferencesEqual(draft, baseline);
  const currentNavigation = navigationByID.get(activePage) ?? navigationByID.get("audio")!;
  const currentPage = currentNavigation.page;

  useEffect(() => {
    if (!open) {
      if (wasOpen.current) {
        wasOpen.current = false;
        if (returnFocus.current?.isConnected) returnFocus.current.focus();
      }
      return;
    }
    if (wasOpen.current) return;
    wasOpen.current = true;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const current = readAegPreferences();
    setDraft(current);
    setBaseline(current);
    setResetConfirmOpen(false);
    setDialogSession(session => session + 1);
    requestAnimationFrame(() => navButtons.current.get(activePage)?.focus());
  }, [open, activePage]);

  useEffect(() => {
    if (!resetConfirmOpen) return;
    const frame = requestAnimationFrame(() => restoreButton.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [resetConfirmOpen]);

  function dismissResetConfirmation() {
    setResetConfirmOpen(false);
    requestAnimationFrame(() => restoreButton.current?.focus());
  }

  function close() {
    setResetConfirmOpen(false);
    setHotkeyEditActive(false);
    modalStore.set({ aegShortcutOpen: false });
  }

  function commitDraft() {
    const saved = applyAegPreferencesDraft(draft);
    setDraft(saved);
    setBaseline(saved);
  }

  function apply() {
    if (!dirty || hotkeyEditActive) return;
    commitDraft();
  }

  function applyAndClose() {
    if (hotkeyEditActive) return;
    if (dirty) commitDraft();
    close();
  }

  function restoreDefaults() {
    const defaults = resetAegPreferencesDefaults();
    setDraft(defaults);
    setBaseline(defaults);
    setResetConfirmOpen(false);
    setHotkeyEditActive(false);
    setDialogSession(session => session + 1);
    requestAnimationFrame(() => navButtons.current.get(activePage)?.focus());
  }

  function visiblePages(): NavigationPage[] {
    return navigationPages.filter(item => item.ancestorIDs.every(id => expandedBranches.has(id)));
  }

  function focusPage(id: string) {
    lastSelectedPreferencePage = id;
    setActivePage(id);
    requestAnimationFrame(() => navButtons.current.get(id)?.focus());
  }

  function onNavigationKeyDown(event: KeyboardEvent<HTMLButtonElement>, item: NavigationPage) {
    const items = visiblePages();
    const currentIndex = items.findIndex(candidate => candidate.page.id === item.page.id);
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const targetIndex = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
        : Math.max(0, Math.min(items.length - 1, currentIndex + (event.key === "ArrowDown" ? 1 : -1)));
      if (items[targetIndex]) focusPage(items[targetIndex].page.id);
    } else if (event.key === "ArrowRight" && item.page.children.length) {
      event.preventDefault();
      if (!expandedBranches.has(item.page.id)) {
        setExpandedBranches(current => new Set([...current, item.page.id]));
      } else {
        focusPage(item.page.children[0].id);
      }
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (item.page.children.length && expandedBranches.has(item.page.id)) {
        setExpandedBranches(current => {
          const next = new Set(current);
          next.delete(item.page.id);
          return next;
        });
      } else if (item.parentID) {
        focusPage(item.parentID);
      }
    }
  }

  function renderNavigation(items: readonly AegPreferencePage[]) {
    return <ul role="group">{items.map(page => {
      const item = navigationByID.get(page.id)!;
      const expanded = expandedBranches.has(page.id);
      return <li role="none" key={page.id}>
        <div className={`aeg-preferences-tree-row depth-${item.depth}`}>
          {page.children.length > 0
            ? <button type="button" className="aeg-preferences-disclosure" tabIndex={-1}
              aria-label={`${page.label}${expanded ? "收起" : "展开"}`} aria-expanded={expanded}
              onClick={() => setExpandedBranches(current => {
                const next = new Set(current);
                if (next.has(page.id)) next.delete(page.id);
                else next.add(page.id);
                return next;
              })}>{expanded ? "▾" : "▸"}</button>
            : <span className="aeg-preferences-disclosure-spacer" />}
          <button type="button" role="treeitem" aria-selected={activePage === page.id}
            aria-expanded={page.children.length ? expanded : undefined} tabIndex={activePage === page.id ? 0 : -1}
            ref={element => {
              if (element) navButtons.current.set(page.id, element);
              else navButtons.current.delete(page.id);
            }} onClick={() => {
              lastSelectedPreferencePage = page.id;
              setActivePage(page.id);
            }} onKeyDown={event => onNavigationKeyDown(event, item)}>
            {page.label}
          </button>
        </div>
        {page.children.length > 0 && expanded && renderNavigation(page.children)}
      </li>;
    })}</ul>;
  }

  function onDialogKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (resetConfirmOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        dismissResetConfirmation();
      } else captureFocusWithin(event.currentTarget.querySelector<HTMLElement>(".aeg-preferences-confirm"), event);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    captureFocusWithin(boxRef.current, event);
  }

  return <div className="modal aeg-preferences-modal" hidden={!open}
    onMouseDown={event => { if (event.target === event.currentTarget && !resetConfirmOpen) close(); }}
    onKeyDown={onDialogKeyDown}>
    <div className="box aeg-preferences-box" ref={boxRef} role="dialog" aria-modal="true" aria-labelledby="aeg-preferences-title">
      <button type="button" className="x-close" title="关闭" aria-label="关闭选项" onClick={close}>✕</button>
      <h3 id="aeg-preferences-title">Aeg 选项</h3>
      <div className="aeg-preferences-main">
        <nav className="aeg-preferences-navigation" aria-label="选项分类">
          <div role="tree" aria-label="Aeg 选项分类树">{renderNavigation(AEG_PREFERENCE_TREE)}</div>
        </nav>
        <section className="aeg-preferences-content" aria-labelledby="aeg-preferences-page-title">
          <header className="aeg-preferences-page-head"><h4 id="aeg-preferences-page-title">
            {currentNavigation.parentID && <span>{navigationByID.get(currentNavigation.parentID)?.page.label} / </span>}
            {currentPage.label}
          </h4></header>
          {currentPage.content === "interface"
            ? <AegInterfacePreferencesPage draft={draft} updateDraft={setDraft} />
            : currentPage.content === "audio"
              ? <AegAudioPreferencesPage draft={draft} updateDraft={setDraft} />
            : currentPage.content === "video"
              ? <AegVideoPreferencesPage draft={draft} updateDraft={setDraft} />
            : <HotkeysPage key={dialogSession} draft={draft} updateDraft={setDraft} onEditingChange={setHotkeyEditActive} />}
        </section>
      </div>
      <footer className="aeg-preferences-footer">
        <button ref={restoreButton} type="button" className="btn" onClick={() => setResetConfirmOpen(true)}>恢复默认</button>
        <div className="aeg-preferences-footer-actions">
          <button type="button" className="btn primary" disabled={hotkeyEditActive} onClick={applyAndClose}>确定</button>
          <button type="button" className="btn" onClick={close}>取消</button>
          <button type="button" className="btn" disabled={!dirty || hotkeyEditActive} onClick={apply}>应用</button>
          <button type="button" className="btn" onClick={() => {
            const helpUrl = "http://docs.aegisub.org/3.2/Options/";
            void Browser.OpenURL(helpUrl).catch(() => window.open(helpUrl, "_blank", "noopener,noreferrer"));
          }}>帮助</button>
        </div>
      </footer>
    </div>
    {resetConfirmOpen && <div className="aeg-preferences-confirm" onMouseDown={event => {
      event.stopPropagation();
      if (event.target === event.currentTarget) {
        dismissResetConfirmation();
      }
    }}>
      <div className="aeg-preferences-confirm-box" role="alertdialog" aria-modal="true" aria-labelledby="aeg-reset-title">
        <h4 id="aeg-reset-title">恢复 Aeg 默认设置？</h4>
        <p>这会立即保存 Aeg 快捷键、音频选项、视频选项、编辑框、Medusa 选项和字符计数的默认值，并丢弃未应用的草稿。NNK 设置不会改变。</p>
        <div className="aeg-preferences-confirm-actions">
          <button type="button" className="btn" onClick={dismissResetConfirmation}>返回</button>
          <button type="button" className="btn danger" onClick={restoreDefaults}>恢复默认</button>
        </div>
      </div>
    </div>}
  </div>;
}
