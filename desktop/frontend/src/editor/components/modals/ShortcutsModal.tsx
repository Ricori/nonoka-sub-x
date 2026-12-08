import { useEffect, useRef, useState } from 'react';
import { desktopPreferences } from '../../../bridge/preferences.ts';
import {
  COMMANDS, COMMAND_IDS, isChanged, isModifier, keyParts, keysOfEvent, keysProblem, keysText, keyText, ownersOf,
  shortcutStore, withKeys, type CommandId, type CustomKeys,
} from '../../lib/shortcuts';
import { askModal, modalStore, toast } from '../../store/uiStore';
import { errText } from '../../utils';

const GROUPS = [...new Set(COMMAND_IDS.map(id => COMMANDS[id].group))];

/** 快捷键弹窗：点按键就录新键，改完立即生效并存到本机 */
export function ShortcutsModal() {
  const open = modalStore.use(s => s.shortcutsOpen);
  return open ? <Shortcuts /> : null;
}

async function apply(custom: CustomKeys) {
  const before = shortcutStore.get().custom;
  shortcutStore.set({ custom });
  try {
    await desktopPreferences.save({ editorShortcuts: custom });
  } catch (e) {
    // 没存上就退回去；期间又改过的话以后来的为准
    if (shortcutStore.get().custom === custom) shortcutStore.set({ custom: before });
    toast("保存失败：" + errText(e));
  }
}

/** 等用户拿主意的改键；keys 为 null 是恢复默认 */
interface Pending { id: CommandId; keys: string | null; owners: CommandId[] }

function Shortcuts() {
  const custom = shortcutStore.use(s => s.custom);
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<CommandId | null>(null);
  const [problem, setProblem] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const box = useRef<HTMLDivElement>(null);

  const close = () => modalStore.set({ shortcutsOpen: false });
  // 打开时、点过的按钮消失后，焦点都要回到弹窗里，Esc 才收得到
  useEffect(() => { if (!box.current?.contains(document.activeElement)) box.current?.focus(); }, [recording, pending, custom]);

  function record(id: CommandId | null) {
    setRecording(id);
    setProblem("");
    setPending(null);
  }

  function change(id: CommandId, keys: string | null) {
    record(null);
    const owners = ownersOf(keys === null ? COMMANDS[id].keys : [keys], id);
    if (owners.length) setPending({ id, keys, owners });
    else void apply(withKeys(custom, id, keys));
  }

  // 录键时在最外层截住按键，谁都收不到；点别处就不录了
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat || isModifier(e)) return;
      if (e.key === "Escape") { record(null); return; }
      const keys = keysOfEvent(e);
      const bad = keysProblem(recording, keys);
      if (bad) setProblem(bad);
      else change(recording, keys);
    };
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element && e.target.closest(".sk-key.on"))) record(null);
    };
    const stop = () => record(null);
    addEventListener("keydown", onKey, true);
    addEventListener("pointerdown", onDown, true);
    addEventListener("blur", stop);
    return () => {
      removeEventListener("keydown", onKey, true);
      removeEventListener("pointerdown", onDown, true);
      removeEventListener("blur", stop);
    };
  });

  async function resetAll() {
    record(null);
    if (await askModal({ title: "全部恢复默认？", hint: "改过的快捷键都会还原。", okLabel: "恢复默认" })) void apply({});
    box.current?.focus();
  }

  const onKey = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (pending) setPending(null); else close();
    }
    event.stopPropagation();
  };

  const wanted = query.trim().toLowerCase();
  const shown = COMMAND_IDS.filter(id => !wanted
    || COMMANDS[id].label.toLowerCase().includes(wanted) || keyText(id).toLowerCase().includes(wanted));

  const row = (id: CommandId) => {
    const { label, fixed } = COMMANDS[id];
    const parts = keyParts(id);
    const on = recording === id;
    const ask = pending?.id === id ? pending : null;
    const keys = parts.length ? parts.map(k => <kbd key={k}>{k}</kbd>) : <em>未设置</em>;
    return <div className="sk-row" key={id}>
      <span className="sk-name">{label}</span>
      {!fixed && isChanged(id) && <button type="button" className="side-text-btn" onClick={() => change(id, null)}>恢复默认</button>}
      {fixed
        ? <span className="sk-key fixed" title="这个键不能改">{keys}</span>
        : <button type="button" className={"sk-key" + (on ? " on" : "")} title={on ? undefined : "点一下改键"}
          aria-label={`${label}：${keyText(id) || "未设置"}`} onClick={() => record(on ? null : id)}>
          {on ? "请按键" : keys}
        </button>}
      {on && <p className={"sk-note" + (problem ? " bad" : "")} role="status">{problem || "按下新的快捷键，Esc 取消"}</p>}
      {ask && <div className="sk-note" role="status">
        <span>
          {ask.keys === null ? "默认键" : keysText(ask.keys)} 已用于{ask.owners.map(o => `「${COMMANDS[o].label}」`).join("")}
        </span>
        <button type="button" className="side-text-btn" autoFocus onClick={() => {
          setPending(null);
          void apply(withKeys(custom, id, ask.keys));
        }}>替换</button>
        <button type="button" className="side-text-btn" onClick={() => setPending(null)}>取消</button>
      </div>}
    </div>;
  };

  return (
    <div className="modal" id="shortcuts-modal" onKeyDown={onKey}
      onPointerDown={event => { if (event.target === event.currentTarget) close(); }}>
      <div className="box sk-box" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="sk-title">
        <button className="x-close" title="关闭" onClick={close}>✕</button>
        <h3 id="sk-title">快捷键</h3>
        <input type="search" aria-label="搜索快捷键" placeholder="搜索功能或按键" spellCheck={false}
          value={query} onChange={event => { setQuery(event.target.value); record(null); }} />
        <div className="sk-list">
          {GROUPS.map(group => {
            const ids = shown.filter(id => COMMANDS[id].group === group);
            return ids.length > 0 && <section key={group}><h4>{group}</h4>{ids.map(row)}</section>;
          })}
          {!shown.length && <p className="sk-empty">没有找到</p>}
        </div>
        <div className="foot sk-foot">
          <button className="btn" disabled={!Object.keys(custom).length} onClick={() => void resetAll()}>全部恢复默认</button>
          <button className="btn primary" onClick={close}>完成</button>
        </div>
      </div>
    </div>
  );
}
