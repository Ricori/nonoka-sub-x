import { useEffect, useRef, useState } from 'react';
import { mediaLibrary } from '../../../bridge/library.ts';
import { readSubtitleFile } from '../../../subtitles/ass/file.ts';
import { redo, undo } from '../../lib/history';
import {
  changedDefaults, createTemplate, exportTemplates, importTemplates, isBuiltinTemplate, patchTemplate, removeTemplate,
  renameTemplate, restoreDefaults, saveAsMachineDefault, styleFields, styleLineSpacing, templateLabel, templateNames, templateLocked,
} from '../../lib/styleEdit';
import { getVid } from '../../session';
import { docStore } from '../../store/docStore';
import { modalStore, toast } from '../../store/uiStore';
import { errText } from '../../utils';
import { StyleSections } from '../stage/StyleSections';
import { StyleSample } from '../ui/StyleSample';

/**
 * 样式管理器：这个视频里的全部样式模板，改动可以 Ctrl+Z。
 * 模板和轨道各管各的：改模板、删模板都不动已经套用它的字幕。
 */
export function StyleManagerModal() {
  const open = modalStore.use(s => s.stylesOpen);
  return open ? <StyleManager /> : null;
}

function StyleManager() {
  docStore.use(s => s.version);
  const names = templateNames();
  const [picked, setPicked] = useState(names[0]);
  const box = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // 撤销或删除之后选中的可能已经没了
  const name = names.includes(picked) ? picked : names[0];
  const locked = templateLocked(name);
  const changed = changedDefaults();
  const builtin = isBuiltinTemplate(name);

  const close = () => modalStore.set({ stylesOpen: false });
  useEffect(() => { box.current?.focus(); }, []);
  useEffect(() => {
    list.current?.querySelector(".sm-item.on")?.scrollIntoView({ block: "nearest" });
  }, [name]);

  function remove() {
    const at = names.indexOf(name);
    removeTemplate(name);
    setPicked(names[at + 1] ?? names[at - 1]);
    toast(`已删除模板「${name}」，用着它的字幕样子不变`);
  }

  async function importFile(source: File) {
    try {
      const { added, updated } = importTemplates((await readSubtitleFile(source)).text);
      if (!added.length && !updated.length) { toast("这个文件里没有可导入的样式"); return; }
      setPicked(added[0] ?? updated[0]);
      toast("已导入：" + [
        added.length ? "新增 " + added.map(templateLabel).join("、") : "",
        updated.length ? "覆盖 " + updated.map(templateLabel).join("、") : "",
      ].filter(Boolean).join("；"));
    } catch (e) {
      toast("导入失败：" + errText(e));
    }
  }

  async function exportFile() {
    try {
      const title = (docStore.get().title || getVid()).replace(/\.[a-z0-9]{2,4}$/i, "");
      const path = await mediaLibrary.saveSubtitle(title + " - 样式.ass", exportTemplates());
      if (path) {
        toast("已导出 " + path + " · 点此打开所在文件夹", true, () => void mediaLibrary.revealInFolder(path), 5000, true);
      }
    } catch (e) {
      toast("导出失败：" + errText(e));
    }
  }

  async function saveDefault() {
    try {
      await saveAsMachineDefault();
      toast("以后新视频都从这套模板开始", false, null, undefined, true);
    } catch (e) {
      toast("保存失败：" + errText(e));
    }
  }

  const onKey = (event: React.KeyboardEvent) => {
    const typing = event.target instanceof HTMLInputElement && event.target.type !== "range";
    const key = event.key.toLowerCase();
    if (event.key === "Escape") { event.preventDefault(); close(); }
    else if ((event.ctrlKey || event.metaKey) && !typing && (key === "z" || key === "y")) {
      event.preventDefault();
      if (key === "y" || event.shiftKey) redo(); else undo();
    }
    // 别让空格、Delete 这些全局快捷键动到后面的时间轴；保存照常
    if (!((event.ctrlKey || event.metaKey) && key === "s")) event.stopPropagation();
  };

  return (
    <div className="modal" id="styles-modal" onKeyDown={onKey}
      onPointerDown={event => { if (event.target === event.currentTarget) close(); }}>
      <div className="box sm-box" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="sm-title">
        <button className="x-close" title="关闭" onClick={close}>✕</button>
        <h3 id="sm-title">样式管理器</h3>
        <div className="sm-main">
          <div className="sm-side">
            <div className="sm-list" role="listbox" aria-label="样式模板" ref={list}>
              {names.map(item => <button key={item} type="button" role="option" aria-selected={item === name}
                className={"sm-item" + (item === name ? " on" : "")} onClick={() => setPicked(item)}>
                <span className="sm-thumb"><StyleSample name={item} text="字幕" px={20} /></span>
                <span className="sm-name">{templateLabel(item)}</span>
              </button>)}
            </div>
            <div className="sm-actions">
              <button type="button" className="side-text-btn sm-new" title="照着选中的这个新建"
                onClick={() => setPicked(createTemplate(name, "新模板"))}>
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>新建模板
              </button>
              <button type="button" className="side-text-btn" onClick={() => file.current?.click()}>导入样式 (ASS)</button>
              <button type="button" className="side-text-btn" onClick={() => void exportFile()}>导出样式</button>
              <input ref={file} type="file" accept=".ass,.ssa" hidden onChange={event => {
                const source = event.target.files?.[0];
                event.target.value = "";        // 同一个文件连选两次也要触发 change
                if (source) void importFile(source);
              }} />
            </div>
          </div>
          <div className="sm-detail">
            <div className="sm-preview"><StyleSample name={name} text="字幕样式 Abc あいう" px={40} /></div>
            <div className="sm-head">
              {builtin
                ? <span className="sm-fixed">{templateLabel(name)}</span>
                : <NameInput key={name} name={name} locked={locked} onRenamed={setPicked} />}
              {!builtin && <button type="button" className="side-text-btn danger" disabled={locked}
                title={locked ? "字幕里的标签用到了它，不能删" : undefined} onClick={remove}>删除</button>}
              {changed.includes(name) && <button type="button" className="side-text-btn"
                onClick={() => restoreDefaults([name])}>恢复默认</button>}
            </div>
            <p className="sm-use">改模板不影响已应用该模板的轨道；想更新，到样式页点「恢复到模板」</p>
            <div className="side sm-edit">
              <StyleSections key={name} fields={styleFields(name)} lineSpacing={styleLineSpacing(name)}
                set={patch => patchTemplate(name, patch)} />
            </div>
          </div>
        </div>
        <div className="foot sm-foot">
          {!!changed.length && <button className="btn"
            title={"恢复成最初的样子：" + changed.map(templateLabel).join("、") + "。自己建的模板不动"}
            onClick={() => { restoreDefaults(changed); toast(`已恢复 ${changed.length} 个默认样式`); }}>恢复默认样式</button>}
          <span className="sm-gap" />
          <button className="btn" title="以后新视频都从这套模板开始" onClick={() => void saveDefault()}>设为新视频默认</button>
          <button className="btn primary" onClick={close}>完成</button>
        </div>
      </div>
    </div>
  );
}

/** 模板名：失焦或回车才改，改不了就退回原名 */
function NameInput({ name, locked, onRenamed }: { name: string; locked: boolean; onRenamed(name: string): void }) {
  const [text, setText] = useState(name);
  const commit = () => {
    const wanted = text.trim();
    if (wanted === name) return;
    const error = renameTemplate(name, wanted);
    if (error) { toast(error); setText(name); return; }
    onRenamed(wanted.replace(/[,\r\n]/g, " ").trim());
  };
  return <input className="sd-input" aria-label="模板名称" spellCheck={false} value={text} disabled={locked}
    title={locked ? "字幕里的标签用到了它，不能改名" : undefined}
    onChange={event => setText(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) commit(); }} />;
}
