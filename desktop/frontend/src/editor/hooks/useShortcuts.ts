import { useEffect } from 'react';
import { copySegments, cutSegments, pasteSegments } from '../lib/clipboard';
import {
  addSegmentAt, deleteSegment, extendSelected, gotoNext, gotoPrev, nudgeToPlayhead, splitAtPlayhead,
} from '../lib/edits';
import { openFind } from '../lib/find';
import { togglePreviewFullscreen } from '../lib/fullscreen';
import { redo, undo } from '../lib/history';
import { isScrubbing, scrubSound, seek, setPlaying } from '../lib/playback';
import { video } from '../lib/media';
import { selectAllSegs } from '../lib/selectAll';
import { COMMANDS, commandOf, type CommandId } from '../lib/shortcuts';
import { cutAtPlayhead, deleteVsel } from '../lib/videoEdit';
import { manualSave } from '../store/saveStore';
import { playStore } from '../store/playStore';
import { selStore } from '../store/selectionStore';
import { modalOpen } from '../store/uiStore';

/** 文本框里选中的那截字（用作 Ctrl+F 的初值），跨行的不要 */
function selectedText(): string {
  const el = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null;
  if (!el || (el.tagName !== "TEXTAREA" && el.tagName !== "INPUT")) return "";
  const v = el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0);
  return /[\r\n]/.test(v) ? "" : v;
}

/** 步进/跳转播放头 */
function step(dt: number) {
  const noVideo = isScrubbing() && !video()?.paused;
  seek(playStore.get().t + dt, { noVideo });
  scrubSound({ jump: true });
}

/** 每个命令做什么；返回 false = 这次不接，按键留给浏览器 */
const RUN: Record<CommandId, () => unknown> = {
  save: () => { void manualSave(); },
  // 选中的那截字直接拿来当查找词
  find: () => openFind(selectedText()),
  undo: () => { undo(); },
  redo: () => { redo(); },
  selectAll: () => selectAllSegs(),
  // 页面上手动拖选了文字时让给原生复制
  copy: () => {
    if (window.getSelection?.()?.toString() || !selStore.get().selSet.size) return false;
    copySegments();
    return true;
  },
  cut: () => {
    if (!selStore.get().selSet.size) return false;
    cutSegments();
    return true;
  },
  paste: () => { pasteSegments(); },
  play: () => { setPlaying(!playStore.get().playing); },
  stepBack: () => step(-0.1),
  stepForward: () => step(0.1),
  jumpBack: () => step(-1),
  jumpForward: () => step(1),
  prevLine: () => { gotoPrev(); },
  nextLine: () => { gotoNext(); },
  setIn: () => { nudgeToPlayhead("in"); },
  setOut: () => { nudgeToPlayhead("out"); },
  addLine: () => { addSegmentAt(playStore.get().t); },
  splitLine: () => { splitAtPlayhead(); },
  extendLine: () => { extendSelected(); },
  // 视频轨上有选中（片段或拖出来的时间段）就删它，否则删字幕句
  deleteSel: () => { if (!deleteVsel()) deleteSegment(); },
  cutVideo: () => { cutAtPlayhead(); },
  fullscreen: () => togglePreviewFullscreen(),
};

/** 文本框里、弹窗开着时只放行命令表里标了的，其余交给输入框和弹窗自己 */
export function handleShortcut(e: KeyboardEvent) {
  const id = commandOf(e);
  if (!id) return;
  const active = document.activeElement as HTMLElement | null;
  const tag = active?.tagName;
  const typing = tag === "TEXTAREA" || tag === "INPUT" || !!active?.isContentEditable;
  if (typing && !COMMANDS[id].inText) return;
  if (modalOpen() && !COMMANDS[id].inModal) {
    if (id === "find") e.preventDefault();   // 别弹出浏览器自带的查找
    return;
  }
  if (RUN[id]() !== false) e.preventDefault();
}

/** 全局快捷键，按键见 lib/shortcuts 的命令表 */
export function useShortcuts() {
  useEffect(() => {
    document.addEventListener("keydown", handleShortcut);
    return () => document.removeEventListener("keydown", handleShortcut);
  }, []);
}
