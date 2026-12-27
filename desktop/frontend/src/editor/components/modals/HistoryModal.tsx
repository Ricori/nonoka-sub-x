import { useEffect, useRef, useState } from 'react';
import { documents, type DocumentVersion } from '../../../bridge/documents.ts';
import type { EditDocument } from '../../../documents/types.ts';
import { reloadDocument } from '../../lib/boot';
import { diffVersions, isRowChanged, lineCount, type HistoryDiff } from '../../lib/historyDiff';
import { getVid, notifySaved } from '../../session';
import { docStore } from '../../store/docStore';
import { currentDocument, editDirty, flushSave, saveStore } from '../../store/saveStore';
import { modalStore, toast } from '../../store/uiStore';
import { errText, fmt, p2 } from '../../utils';

interface HistoryViewProps {
  /** Lines in the subtitles as they are now */
  lines: number;
  /** null while the list is being read */
  versions: readonly DocumentVersion[] | null;
  picked: number | null;
  /** null while the version is being read */
  diff: HistoryDiff | null;
  error?: string;
  busy?: boolean;
  onPick(rev: number): void;
  onRestore(rev: number): void;
  onClose(): void;
}

const BEFORE = { import: "导入前", task: "重新生成前", restore: "恢复前" } as const;

/** fmt cuts to the centisecond; saved times such as 13.1 may sit a hair under */
const at = (seconds: number) => fmt(seconds + 1e-4);

const timeText = (iso: string) => {
  const d = new Date(iso);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
};

function dayText(iso: string, today = new Date()) {
  const d = new Date(iso);
  const midnight = (v: Date) => new Date(v.getFullYear(), v.getMonth(), v.getDate()).getTime();
  const days = Math.round((midnight(today) - midnight(d)) / 86400000);
  if (days === 0) return "今天";
  if (days === 1) return "昨天";
  const year = d.getFullYear() === today.getFullYear() ? "" : `${d.getFullYear()}年`;
  return `${year}${d.getMonth() + 1}月${d.getDate()}日`;
}

export function HistoryView(props: HistoryViewProps) {
  const { lines, versions, picked, diff, error, busy, onPick, onRestore, onClose } = props;
  const [all, setAll] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.focus(); }, []);

  const version = versions?.find(item => item.rev === picked) ?? null;
  const days = [...new Set(versions?.map(item => dayText(item.savedAt)))];
  const rows = diff?.rows ?? [];
  const changed = rows.filter(isRowChanged);
  const shown = all ? rows : changed;
  const gone = changed.filter(row => row.now === null).length;
  const added = changed.filter(row => row.then === null).length;
  const edited = changed.length - gone - added;
  const summary = [
    edited && `${edited} 句不同`, gone && `${gone} 句现在没有`, added && `${added} 句是后来加的`,
    diff?.look && "样式或轨道有改动",
  ].filter(Boolean).join("，");

  const onKey = (event: React.KeyboardEvent) => {
    if (event.key === "Escape" && !busy) { event.preventDefault(); onClose(); }
    event.stopPropagation();
  };

  return (
    <div className="modal" id="history-modal" onKeyDown={onKey}
      onPointerDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <div className="box hv-box" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="hv-title">
        <button className="x-close" title="关闭" disabled={busy} onClick={onClose}>✕</button>
        <h3 id="hv-title">历史版本</h3>
        <div className="hv-main">
          <div className="hv-list" role="listbox" aria-label="历史版本">
            <div className="hv-item now">
              <span className="hv-time">现在</span>
              <span className="hv-lines">{lines} 句</span>
            </div>
            {days.map(day => <section key={day}>
              <h4>{day}</h4>
              {versions?.filter(item => dayText(item.savedAt) === day).map(item => <button key={item.rev} type="button"
                role="option" aria-selected={item.rev === picked} disabled={busy}
                className={"hv-item" + (item.rev === picked ? " on" : "")} onClick={() => onPick(item.rev)}>
                <span className="hv-time">{timeText(item.savedAt)}</span>
                {item.before && <span className="hv-tag">{BEFORE[item.before]}</span>}
                <span className="hv-lines">{item.lines} 句</span>
              </button>)}
            </section>)}
          </div>
          <div className="hv-detail">
            {!version ? <p className="hv-empty">{error || (versions ? "还没有历史版本，保存过修改后就会有" : "正在读取…")}</p> : <>
              <div className="hv-head">
                <div>
                  <strong>{dayText(version.savedAt)} {timeText(version.savedAt)}</strong>
                  <span>{diff ? (summary ? `和现在比：${summary}` : "和现在一样") : error ? "" : "正在读取…"}</span>
                </div>
                <div className="hv-switch" role="group" aria-label="显示范围">
                  <button type="button" className={all ? "" : "on"} onClick={() => setAll(false)}>只看不同</button>
                  <button type="button" className={all ? "on" : ""} onClick={() => setAll(true)}>全部</button>
                </div>
              </div>
              <div className="hv-rows">
                {shown.map((row, index) => {
                  const kind = !isRowChanged(row) ? "" : row.now === null ? " gone" : row.then === null ? " added" : " edited";
                  return <div className={"hv-row" + kind} key={index}>
                    <span className="hv-at">{at(row.t0)}</span>
                    <div className="hv-text">
                      {row.track && <em>{row.track}</em>}
                      <p>{(row.then ?? row.now) || "（没有文字）"}</p>
                      {kind === " edited" && <p className="hv-now">
                        <span>现在</span>
                        {row.retimed && <span className="hv-at">{at(row.retimed[0])} – {at(row.retimed[1])}</span>}
                        {row.then !== row.now && (row.now || "（没有文字）")}
                      </p>}
                    </div>
                    {kind === " gone" && <span className="hv-mark">会找回</span>}
                    {kind === " added" && <span className="hv-mark">会去掉</span>}
                  </div>;
                })}
                {error ? <p className="hv-empty">{error}</p>
                  : diff && !shown.length && <p className="hv-empty">{all ? "这个版本没有字幕" : "没有不同的句子"}</p>}
              </div>
            </>}
          </div>
        </div>
        <div className="foot hv-foot">
          <span className="hint">现在的字幕会先存进历史，恢复错了也能退回来</span>
          <button className="btn" disabled={busy} onClick={onClose}>取消</button>
          <button className="btn primary" disabled={busy || !version || !diff || !summary} onClick={() => version && onRestore(version.rev)}>
            {busy ? "正在恢复…" : "恢复这个版本"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function HistoryModal() {
  const open = modalStore.use(s => s.historyOpen);
  return open ? <History /> : null;
}

function History() {
  const [now] = useState(currentDocument);
  const [versions, setVersions] = useState<DocumentVersion[] | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [diff, setDiff] = useState<HistoryDiff | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const read = useRef(new Map<number, EditDocument>());

  useEffect(() => {
    let alive = true;
    documents.history(getVid()).then(list => {
      if (!alive) return;
      setVersions(list);
      setPicked(list[0]?.rev ?? null);
    }, e => { if (alive) setError("读取历史版本失败：" + errText(e)); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (picked === null || !now) return;
    let alive = true;
    setDiff(null);
    setError("");
    void (async () => {
      try {
        const version = read.current.get(picked) ?? await documents.version(getVid(), picked);
        read.current.set(picked, version);
        if (alive) setDiff(diffVersions(version, now));
      } catch (e) {
        if (alive) setError("读取这个版本失败：" + errText(e));
      }
    })();
    return () => { alive = false; };
  }, [picked, now]);

  const close = () => modalStore.set({ historyOpen: false });

  async function restore(rev: number) {
    setBusy(true);
    try {
      // Unsaved edits are part of what goes to history
      await flushSave();
      const state = saveStore.get();
      if (state.conflicted) throw new Error("版本冲突，请关闭编辑器后重新打开");
      if (state.dirty || editDirty()) throw new Error("现在的改动没能保存");
      await documents.restore(getVid(), rev, docStore.get().rev);
    } catch (e) {
      toast("恢复失败：" + errText(e));
      setBusy(false);
      return;
    }
    close();
    try {
      await reloadDocument();
      notifySaved();
      toast("已恢复，刚才的字幕也在历史版本里", false, null, undefined, true);
    } catch (e) {
      // The document on disk is the restored one; what is open here must not be saved over it
      saveStore.set({ conflicted: true, stateText: "请重新打开编辑器", stateCls: "bad" });
      toast("已恢复，但重新载入失败，请关闭编辑器后重新打开：" + errText(e), true);
    }
  }

  return <HistoryView lines={now ? lineCount(now) : 0} versions={versions} picked={picked} diff={diff} error={error}
    busy={busy} onPick={setPicked} onRestore={rev => void restore(rev)} onClose={close} />;
}
