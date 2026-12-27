import { useState } from 'react';
import { shallowEqual } from '../../home/lib/createStore';
import { useTheme } from '../../home/hooks/useTheme';
import { exportAss } from '../lib/exportAss';
import { exportSrt } from '../lib/exportSrt';
import { useShortcutHints, withKey } from '../lib/shortcuts';
import type { SrtLang } from '../lib/srtBuild';
import { docStore, laneNames } from '../store/docStore';
import { openExport } from '../lib/openExport';
import { manualSave, saveStore } from '../store/saveStore';
import { modalStore, showCtx } from '../store/uiStore';
import { videoStore } from '../store/videoStore';

/**
 * 沉浸式标题栏：这一条同时是窗口标题栏（可拖动/双击最大化），右上角那三个
 * 按钮由系统画在 titleBarOverlay 里，故右侧留出 env(titlebar-area-*) 的空档。
 */
export function TopBar() {
  useShortcutHints();
  const { theme, toggleTheme } = useTheme();
  const title = docStore.use(s => s.title);
  const { stateText, stateCls } = saveStore.use(
    s => ({ stateText: s.stateText, stateCls: s.stateCls }), shallowEqual);
  const audioOnly = videoStore.use(s => s.audioOnly);
  const [expBusy, setExpBusy] = useState(false);
  const [srtIncludeScreenText, setSrtIncludeScreenText] = useState(false);
  const hasScreenText = docStore.use(s => s.tracks.some(tr => tr.source?.kind === "screen-text"));

  // 导出期间按钮置灰，别让人连点出两次保存对话框
  const runExport = async (fn: () => Promise<void>) => {
    setExpBusy(true);
    try { await fn(); } finally { setExpBusy(false); }
  };
  const srtItem = (label: string, lang: SrtLang) =>
    ({ label, onClick: () => void runExport(() => exportSrt(lang, { includeScreenText: srtIncludeScreenText })) });

  return (
    <header className="topbar">
      <div className="topbar-side l">
        <div className="brand"><b>Nonoka Sub X</b><span>字幕工作台</span></div>
      </div>
      <div className="filechip"><span className="dot"></span><span id="filetitle" title={title}>{title}</span></div>
      <div className="topbar-side r">
        <span className={"savestate" + (stateCls ? " " + stateCls : "")} id="savestate">{stateText}</span>
        <div className="btn-group">
          <button className="btn" id="themebtn" title="切换亮/暗主题" onClick={toggleTheme}>
            {theme === "light" ? "☀" : "☾"}
          </button>
          <button className="btn" id="btn-history" title="查看和恢复以前保存的字幕"
            onClick={() => modalStore.set({ historyOpen: true })}>历史版本</button>
          <button className="btn" id="btn-export" title="导出字幕或视频" disabled={expBusy}
            onClick={e => showCtx(e, [
              { label: "导出 ASS 字幕", onClick: () => void runExport(exportAss) },
              "-",
              // SRT 把所有未隐藏轨道摊平成一条流（格式本身没有多轨概念），三种语言各存一份
              srtItem(`导出 SRT（${laneNames().both}）`, "both"),
              srtItem(`导出 SRT（仅${laneNames().zh}）`, "zh"),
              srtItem(`导出 SRT（仅${laneNames().ja}）`, "ja"),
              ...(hasScreenText ? [{
                label: (srtIncludeScreenText ? "☑ " : "☐ ") + "SRT 包含文字识别",
                onClick: () => setSrtIncludeScreenText(v => !v),
              }] : []),
              // 纯音频没有画面可导
              ...(audioOnly ? [] : ["-" as const, { label: "导出视频", onClick: () => void openExport() }]),
            ], e.currentTarget)}>导出 ▾</button>
          <button className="btn primary" id="btn-save" title={withKey("保存", "save")}
            onClick={() => void manualSave()}>保存</button>
        </div>
      </div>
    </header>
  );
}
