import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Events } from '@wailsio/runtime';
import { applyTheme, initialTheme } from '../app/theme.ts';
import { mediaLibrary } from '../bridge/library.ts';
import { screenTextBridge } from '../bridge/screenText.ts';
import { installWindowsTitlebar } from '../bridge/window.ts';
import { desktopWindows } from '../bridge/windows.ts';
import { installScrollbarHover } from '../app/scrollbars.ts';
import { installDragGuard } from '../app/dragGuard.ts';
import { CustomSelect, type SelectOption } from '../components/CustomSelect.tsx';
import { InfoTip } from '../components/InfoTip.tsx';
import type { VideoExportDraft } from '../../bindings/github.com/Ricori/nonoka-x/desktop/internal/app/models.ts';
import { estimateExportBytes, formatBytes, parseCrf } from './estimate.ts';
import { defaultExportStem, formatExportPreviewPath } from './outputPath.ts';
import { SubtitleExportOptions } from './SubtitleExportOptions.tsx';
import './Export.css';

const PRESETS = [
  { label: '高', crf: '18', preset: 'slow' },
  { label: '中', crf: '21', preset: 'medium' },
  { label: '低', crf: '24', preset: 'veryfast' },
];
const X264: SelectOption<string>[] = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow']
  .map((value) => ({ value, label: value }));
const SCALES: SelectOption<string>[] = [
  { value: '0', label: '原始' }, { value: '1080', label: '1080p' },
  { value: '720', label: '720p' }, { value: '480', label: '480p' },
];
/** Go 端 softwareExportEncoder 的 label；GPU 失败回退时进度事件里会换成它 */
const CPU_ENCODER = 'CPU · x264';
const GPU_KEY = 'nonoka.export.gpu';

type ProgressStart = { at: number; done: number };
type Phase = 'loading' | 'ready' | 'running' | 'cancelling' | 'success' | 'error';

const PHASE_LABEL: Record<Phase, string> = {
  loading: '准备中', ready: '', running: '导出中', cancelling: '取消中', success: '导出完成', error: '导出失败',
};

const errorText = (error: unknown) => String((error as { message?: string })?.message || error || '未知错误')
  .replace(/^Error:\s*/, '');
/** 时长写成“3 分 20 秒”；十分钟以上只到分钟，免得数字跳个不停 */
const formatDuration = (seconds: number) => {
  const total = Math.max(1, Math.round(seconds));
  if (total < 60) return `${total} 秒`;
  if (total < 600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  const minutes = Math.round(total / 60);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
};
const isCancellation = (error: unknown) => {
  const text = errorText(error).toLowerCase();
  return text.includes('已取消') || text.includes('cancelled') || text.includes('canceled');
};
const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

// 偏好只是本机便利，存不下（隐私模式、被清理）就当默认值
const readGpu = () => {
  try { return localStorage.getItem(GPU_KEY) === '1'; } catch { return false; }
};
const writeGpu = (on: boolean) => {
  try { localStorage.setItem(GPU_KEY, on ? '1' : '0'); } catch { /* 本次会话内仍然生效 */ }
};

function ExportWindow() {
  const jobID = new URLSearchParams(window.location.search).get('job') ?? '';
  const [draft, setDraft] = useState<VideoExportDraft | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('');
  const [pct, setPct] = useState(0);
  const [remaining, setRemaining] = useState<number | null>(null);
  // 第一条进度到达的时刻与位置：保存对话框和 ffmpeg 启动的时间不算进压制速度
  const bodyRef = useRef<HTMLElement>(null);
  const progressStart = useRef<ProgressStart | null>(null);
  const [crf, setCrf] = useState('21');
  const [preset, setPreset] = useState('medium');
  const [scale, setScale] = useState('0');
  const [abr, setAbr] = useState('192k');
  const [container, setContainer] = useState<'mp4' | 'mkv'>('mp4');
  const [gpu, setGpu] = useState(readGpu);
  const [burn, setBurn] = useState(true);
  const [exportName, setExportName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [exportDir, setExportDir] = useState('');
  const [customDir, setCustomDir] = useState(false);
  const [choosingDir, setChoosingDir] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [eraseMode, setEraseMode] = useState<'keep' | 'erase'>('keep');
  const [eraseReady, setEraseReady] = useState(false);
  const [eraseCpu, setEraseCpu] = useState(false);
  const [exportPhase, setExportPhase] = useState<'erase' | 'render' | 'encode'>('encode');
  // 本次导出实际在用的编码器与输出位置，由 Go 端随进度事件报上来
  const [encoder, setEncoder] = useState('');
  const [output, setOutput] = useState('');
  const [result, setResult] = useState<{ path: string; size: number; encoder: string } | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);

  const busy = phase === 'running' || phase === 'cancelling';
  const pieceCount = draft?.pieces?.length ?? 0;
  // 剪辑成片要把几段拼起来，拼出来的音轨是新的，没有源音轨可复制
  const joined = pieceCount > 1;
  const estimate = useMemo(() => draft?.source ? estimateExportBytes({
    source: draft.source, pieces: draft.pieces ?? null, crf: parseCrf(crf), preset, scaleH: Number(scale), abr, joined, container, gpu,
  }) : null, [draft, crf, preset, scale, abr, joined, container, gpu]);
  // 选了 GPU 却报上来 CPU：说明硬件编码器都没起来，已经回退
  const fellBack = gpu && encoder === CPU_ENCODER;

  useEffect(() => {
    applyTheme(initialTheme('dark'));
    desktopWindows.videoExportDraft(jobID)
      .then((value) => {
        setDraft(value);
        setExportName(defaultExportStem(value.defaultName, true));
        setNameEdited(false);
        setExportDir(value.exportDir ?? '');
        setCustomDir(Boolean(value.customDir));
        if ((value.pieces?.length ?? 0) > 1) setAbr((current) => current === 'copy' ? '192k' : current);
        if (value.hasCoverBoxes) {
          void screenTextBridge.check('auto').then((report) => {
            setEraseReady(Boolean(report?.ready));
            setEraseCpu(report?.check?.backend === 'cpu');
          }).catch(() => setEraseReady(false));
        }
        setPhase('ready');
        setMessage('');
      })
      .catch((error) => {
        setPhase('error');
        setMessage(errorText(error));
      })
      .finally(() => void Events.Emit('export:ready', jobID));
  }, [jobID]);

  useEffect(() => Events.On('media:progress', (event) => {
    const progress = event.data as { id?: string; stage?: string; phase?: string; done?: number; total?: number; encoder?: string; output?: string };
    if (progress.stage !== 'export' || progress.id !== draft?.progressId || !progress.total) return;
    if (progress.output) {
      setOutput(progress.output);
      setMessage('');
    }
    const nextPhase = progress.phase === 'erase' ? 'erase' : progress.phase === 'render' ? 'render' : 'encode';
    setExportPhase((current) => {
      if (current !== nextPhase) {
        progressStart.current = null;
        setRemaining(null);
      }
      return nextPhase;
    });
    const done = progress.done || 0;
    if (progress.encoder) {
      setEncoder((current) => {
        // 换了编码器就是从头重压，速度样本作废
        if (current !== progress.encoder) {
          progressStart.current = null;
          setRemaining(null);
        }
        return progress.encoder ?? current;
      });
    }
    setPct(Math.max(0, Math.min(100, Math.round(done / progress.total * 100))));
    // 每次尝试开头那条 done=0 只是报编码器，不算速度起点
    if (done <= 0) return;
    const now = performance.now();
    const start = progressStart.current;
    if (!start) {
      progressStart.current = { at: now, done };
      return;
    }
    // 按开始以来的平均速度外推；头三秒样本太少，先不报
    const elapsed = (now - start.at) / 1000;
    const rate = (done - start.done) / elapsed;
    if (elapsed >= 3 && rate > 0) setRemaining(Math.max(0, progress.total - done) / rate);
  }), [draft?.progressId]);

  useEffect(() => Events.On('export:request-close', (event) => {
    if (event.data !== jobID) return;
    if (busy) {
      setConfirmClose(true);
    } else {
      void desktopWindows.closeVideoExport();
    }
  }), [busy, jobID]);

  function chooseContainer(value: 'mp4' | 'mkv') {
    setContainer(value);
    // FLAC 只给 MKV；拼接成片在 MKV 里没有源音轨可复制，默认换成无损
    if (value === 'mp4' && abr === 'flac') setAbr('192k');
    if (value === 'mkv' && joined && abr === 'copy') setAbr('flac');
  }

  function choosePreset(index: number) {
    if (busy) return;
    setCrf(PRESETS[index].crf);
    setPreset(PRESETS[index].preset);
  }

  function toggleGpu() {
    if (busy) return;
    setEncoder('');
    setGpu((on) => {
      writeGpu(!on);
      return !on;
    });
  }

  function changeBurn(next: boolean) {
    setBurn(next);
    if (!nameEdited && draft) {
      setExportName(defaultExportStem(draft.defaultName, next));
    }
  }

  async function chooseExportDir() {
    if (!draft || busy || choosingDir) return;
    setChoosingDir(true);
    try {
      const picked = await desktopWindows.chooseVideoExportDir(exportDir);
      if (picked) {
        setExportDir(picked);
        setCustomDir(true);
      }
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setChoosingDir(false);
    }
  }

  async function resetExportDir() {
    if (!draft || busy || choosingDir) return;
    setChoosingDir(true);
    try {
      const fallback = await desktopWindows.resetVideoExportDir();
      setExportDir(fallback || draft.sourceDir || '');
      setCustomDir(false);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setChoosingDir(false);
    }
  }

  async function startExport() {
    if (!draft || busy) return;
    setPhase('running');
    setMessage(exportDir ? '' : '请选择保存位置');
    bodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    setPct(0);
    setRemaining(null);
    setEncoder('');
    setOutput('');
    setExportPhase(eraseMode === 'erase' && eraseReady ? 'erase' : 'encode');
    progressStart.current = null;
    setResult(null);
    try {
      const wantErase = eraseMode === 'erase' && eraseReady && Boolean(draft.hasCoverBoxes);
      const targetName = exportName.trim() || defaultExportStem(draft.defaultName, burn);
      const value = await desktopWindows.runVideoExport(
        jobID, parseCrf(crf), preset, Number(scale), abr, container, gpu, wantErase, burn, exportDir, targetName,
      );
      if (!value.path) {
        setPhase('ready');
        setMessage('');
        return;
      }
      setPct(100);
      setResult(value);
      setEncoder(value.encoder);
      setOutput(value.path);
      setPhase('success');
      // 进度回调在 await 期间改写了它，TS 看不到，这里显式放宽类型
      const start = progressStart.current as ProgressStart | null;
      const took = start ? ` · 用时 ${formatDuration((performance.now() - start.at) / 1000)}` : '';
      setMessage(`${formatBytes(value.size)}${took}`);
    } catch (error) {
      if (isCancellation(error)) {
        setPhase('ready');
        setPct(0);
        setMessage('已取消');
      } else {
        setPhase('error');
        setMessage(errorText(error));
      }
    }
  }

  async function cancelExport() {
    if (!draft || !busy || phase === 'cancelling') return;
    setPhase('cancelling');
    setMessage('');
    try {
      await mediaLibrary.cancelExport(draft.mediaId);
    } catch {
      setPhase('running');
      setMessage('取消失败');
    }
  }

  const source = draft?.source;
  const sourceText = source && source.width > 0
    ? `${source.width}×${source.height}${source.fps > 0 ? ` · ${Number(source.fps.toFixed(2))} fps` : ''}`
    : '';
  const canErase = Boolean(draft?.hasCoverBoxes) && eraseReady;
  const presetIndex = PRESETS.findIndex((item) => Number(item.crf) === parseCrf(crf) && item.preset === preset);
  const statusTitle = phase === 'running' && exportPhase === 'erase' ? '抹除原字中' : phase === 'running' && exportPhase === 'render' ? '正在按 VSFilterMod 合成 Aeg 字幕画面' : PHASE_LABEL[phase] || message;
  const statusNote = phase === 'running' && !message && remaining !== null
    ? `剩余约 ${formatDuration(remaining)}` : message;
  const showOutput = (busy || phase === 'success') && Boolean(output);
  // 刚打开还没动过时不占地方；取消后留一句话
  const showStatus = phase !== 'ready' || Boolean(message);
  const defaultStem = draft ? defaultExportStem(draft.defaultName, burn) : '';
  const previewPath = draft
    ? formatExportPreviewPath(exportDir, exportName, draft.defaultName, burn, container)
    : '';
  const canResetDir = Boolean(customDir && draft?.sourceDir && exportDir && exportDir !== draft.sourceDir);
  const audioOptions: SelectOption<string>[] = [
    { value: 'copy', label: joined ? '原音轨（剪辑后不可用）' : '原音轨', disabled: joined },
    ...(container === 'mkv' ? [{ value: 'flac', label: 'FLAC 无损' }] : []),
    { value: '128k', label: 'AAC 128k' }, { value: '192k', label: 'AAC 192k' },
    { value: '256k', label: 'AAC 256k' }, { value: '320k', label: 'AAC 320k' },
  ];

  return (
    <div className="export-app">
      <header className="titlebar">
        <div className="brand"><b>Nonoka Sub X</b><span>导出视频</span></div>
      </header>

      <main className="export-body" ref={bodyRef}>
        <section className="task" aria-label="要导出的视频">
          <b title={draft?.defaultName}>{draft ? draft.defaultName.replace(/\.mp4$/i, '') : '准备中'}</b>
          <p>
            <span>{draft?.rangeLabel}</span>
            {sourceText && <span>{sourceText}</span>}
          </p>
        </section>

        {showStatus && (
          <section className={`status ${phase}`} aria-live="polite" aria-label="导出进度">
            <div className="status-line">
              <b>{statusTitle}</b>
              {busy && pct > 0 && <strong>{pct}%</strong>}
            </div>
            {busy && <div className={'progress' + (pct > 0 ? '' : ' waiting')}><i style={{ width: `${pct}%` }} /></div>}
            {phase !== 'ready' && (showOutput || statusNote) && (
              <div className="status-note">
                {showOutput && <span className="path" title={output}>{fileName(output)}</span>}
                {statusNote && <span>{statusNote}</span>}
              </div>
            )}
            {fellBack && <div className="status-note">GPU 不可用，已改用 CPU</div>}
          </section>
        )}

        <fieldset className="settings" disabled={busy}>
          <section className="card" aria-label="输出文件">
            <div className="row">
              <label className="label" htmlFor="export-name">视频名称</label>
              <input
                id="export-name"
                className="sd-input"
                type="text"
                value={exportName}
                placeholder={defaultStem}
                disabled={!draft || busy}
                onChange={(event) => {
                  setExportName(event.target.value);
                  setNameEdited(true);
                }}
              />
            </div>
            <div className="row">
              <span className="label">导出至</span>
              <div className="path-field">
                <button
                  type="button"
                  className={'sd-input path-trigger' + (exportDir ? '' : ' empty')}
                  title={previewPath || '点击选择导出位置'}
                  disabled={!draft || busy || choosingDir}
                  onClick={() => void chooseExportDir()}
                >
                  <span>{previewPath || '点击选择导出位置'}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="更改导出位置"
                  title="更改导出位置"
                  disabled={!draft || busy || choosingDir}
                  onClick={() => void chooseExportDir()}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
                  </svg>
                </button>
                {canResetDir && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="恢复为源视频所在目录"
                    title="恢复为源视频所在目录"
                    disabled={!draft || busy || choosingDir}
                    onClick={() => void resetExportDir()}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M3.5 7.5a4.5 4.5 0 1 1 1.2 3.1" />
                      <path d="M3.5 4v3.5H7" />
                    </svg>
                  </button>
                )}
              </div>
            </div>
          </section>

          <SubtitleExportOptions burn={burn} onBurnChange={changeBurn} aeg={Boolean(draft?.aeg)}
            canErase={canErase} eraseMode={eraseMode} onEraseModeChange={setEraseMode}
            eraseCpu={eraseCpu} missingFonts={draft?.missingFonts ?? []} />

          <section className="card">
            <h2>画质</h2>
            <div className="choices three" role="group" aria-label="画质">
              {PRESETS.map((item, index) => (
                <button type="button" key={item.label} className="choice" aria-pressed={presetIndex === index}
                  onClick={() => choosePreset(index)}>{item.label}</button>
              ))}
            </div>
            <div className="row">
              <span className="label">分辨率</span>
              <CustomSelect compact ariaLabel="分辨率" disabled={busy} value={scale} options={SCALES} onChange={setScale} />
            </div>
            <div className="row">
              <span className="label">GPU 加速</span>
              <button type="button" role="switch" aria-checked={gpu} aria-label="GPU 加速"
                className={'sd-switch' + (gpu ? ' on' : '')} onClick={toggleGpu}><i /></button>
            </div>
            {gpu && <p className="notice info">速度更快，但文件更大、画质略低</p>}
            <button type="button" className="fold" aria-expanded={advanced} aria-controls="export-advanced"
              onClick={() => setAdvanced((open) => !open)}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4" /></svg>
              高级设置
            </button>
            {advanced && (
              <div id="export-advanced" className="advanced">
                <div className="row">
                  <label className="label" htmlFor="export-crf">CRF
                    <InfoTip text="越小画质越好，常用 18–24，0 为无损" />
                  </label>
                  <input id="export-crf" className="sd-input" type="number" min="0" max="51" step="1"
                    value={crf} onChange={(event) => setCrf(event.target.value)} />
                </div>
                <div className="row">
                  <span className="label">编码速度<InfoTip text="越慢文件越小" /></span>
                  <CustomSelect compact ariaLabel="编码速度" disabled={busy} value={preset} options={X264} onChange={setPreset} />
                </div>
              </div>
            )}
          </section>

          <section className="card">
            <h2>文件</h2>
            <div className="row">
              <span className="label">格式</span>
              <div className="sp-seg">
                {(['mp4', 'mkv'] as const).map((value) => (
                  <button type="button" key={value} className={container === value ? 'on' : ''}
                    onClick={() => chooseContainer(value)}>{value.toUpperCase()}</button>
                ))}
              </div>
            </div>
            <div className="row">
              <span className="label">音频</span>
              <CustomSelect compact ariaLabel="音频" disabled={busy} value={abr} options={audioOptions} onChange={setAbr} />
            </div>
          </section>
        </fieldset>
      </main>

      <footer className="export-foot">
        {estimate !== null && (
          <span className="estimate">
            预计 <strong>{formatBytes(estimate)}</strong>
          </span>
        )}
        {busy ? (
          <button type="button" className="btn" disabled={phase === 'cancelling'} onClick={() => void cancelExport()}>
            {phase === 'cancelling' ? '取消中' : '取消导出'}
          </button>
        ) : (
          <>
            <button type="button" className="btn" onClick={() => void desktopWindows.closeVideoExport()}>关闭</button>
            <button type="button" className={result ? 'btn' : 'btn primary'} disabled={!draft} onClick={() => void startExport()}>
              {result ? '再次导出' : phase === 'error' && draft ? '重试' : '导出'}
            </button>
            {result && (
              <button type="button" className="btn primary" onClick={() => void mediaLibrary.revealInFolder(result.path)}>
                打开文件夹
              </button>
            )}
          </>
        )}
      </footer>

      {confirmClose && (
        <div className="confirm-mask" role="presentation">
          <section className="confirm-card" role="dialog" aria-modal="true" aria-labelledby="close-title">
            <h2 id="close-title">停止导出并关闭？</h2>
            <div>
              <button type="button" className="btn" onClick={() => { setConfirmClose(false); void desktopWindows.cancelQuit(); }}>继续导出</button>
              <button type="button" className="btn danger" onClick={() => void desktopWindows.closeVideoExport()}>停止并关闭</button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Nonoka X export root element is missing');
installScrollbarHover();
installDragGuard();
void installWindowsTitlebar();
createRoot(root).render(<ExportWindow />);
