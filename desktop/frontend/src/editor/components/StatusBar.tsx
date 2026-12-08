import { Fragment } from 'react';
import { keyParts, useShortcutHints, type CommandId } from '../lib/shortcuts';
import { modalStore } from '../store/uiStore';

const HINTS: [CommandId[], string][] = [
  [["play"], "播放/暂停"],
  [["stepBack", "stepForward"], "步进"],
  [["prevLine", "nextLine"], "上/下一句"],
  [["setIn", "setOut"], "设入点/出点到当前位置"],
  [["addLine"], "在当前位置新建字幕"],
  [["splitLine"], "在当前位置拆分"],
  [["extendLine"], "延长选中句"],
  [["deleteSel"], "删除选中句"],
];

export function StatusBar() {
  useShortcutHints();
  return (
    <footer className="statusbar">
      <button type="button" id="btn-shortcuts" title="查看和修改快捷键"
        onClick={() => modalStore.set({ shortcutsOpen: true })}>快捷键</button>
      {HINTS.filter(([ids]) => ids.some(id => keyParts(id).length)).map(([ids, text]) => <span key={text}>
        {ids.map(id => <Fragment key={id}>{keyParts(id).map(k => <kbd key={k}>{k}</kbd>)}</Fragment>)}{text}
      </span>)}
      <span><kbd>Ctrl</kbd><kbd>C/X/V</kbd>复制/剪切/粘贴</span>
      <span><kbd>Ctrl</kbd><kbd>Enter</kbd>文本框内确认</span>
      <span><kbd>Ctrl</kbd>+滚轮 缩放时间轴</span>
      <span><kbd>Alt</kbd>+滚轮 纵向滚轨道</span>
      <span className="spacer"></span>
      <span className="stats" id="stats"></span>
    </footer>
  );
}
