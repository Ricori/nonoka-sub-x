import { useEffect, useState, type ReactNode } from "react";
import { Service } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/provider/index.js";
import { formatSize } from "../app/format.ts";
import { Mark } from "./Mark.tsx";

const call = <T,>(request: Record<string, unknown>) => Service.Knowledge(request) as unknown as Promise<T>;
const errorText = (value: unknown) => value instanceof Error ? value.message : String(value);

function Modal({ title, subtitle, onClose, children, actions }: { title: string; subtitle?: string; onClose: () => void; children: ReactNode; actions?: ReactNode }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  return (
    <div className="settings-modal-backdrop" role="presentation" onClick={onClose}>
      <div className="settings-modal panel" role="dialog" aria-modal="true" aria-label={title} onClick={(event) => event.stopPropagation()}>
        <header className="settings-modal-header">
          <div className="settings-modal-title-block"><h3>{title}</h3>{subtitle && <p className="settings-modal-subtitle">{subtitle}</p>}</div>
          <button type="button" className="settings-modal-close" aria-label="关闭" onClick={onClose}>×</button>
        </header>
        <div className="settings-modal-body">{children}</div>
        <footer className="settings-modal-footer">
          <div className="settings-modal-status" />
          <div className="settings-modal-actions"><button type="button" className="quiet-button" onClick={onClose}>关闭</button>{actions}</div>
        </footer>
      </div>
    </div>
  );
}

/** 只读的命中统计：每条知识被用到、写进字幕多少次。 */
export function KnowledgeReport({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState("正在统计…");
  useEffect(() => {
    void call<{ lines: string[] }>({ action: "report" }).then((data) => setText(data.lines.join("\n"))).catch((value) => setText(errorText(value)));
  }, []);
  return <Modal title="使用统计" subtitle="每条知识被匹配（matched）、交给模型（exposed）、写进字幕（landed）的次数。只统计，不改动知识库。" onClose={onClose}>
    <pre className="knowledge-report">{text}</pre>
  </Modal>;
}

interface Glossary { game: string; url: string; size: number; installed: boolean; current: boolean }

/** 游戏专名列表：官方日 / 中 / 英译名，任务的背景信息提到这款游戏时自动用上。 */
export function KnowledgeGlossaries({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<Glossary[] | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const load = async (request: Record<string, unknown>) => {
    setError("");
    try { setItems((await call<{ glossaries: Glossary[] }>(request)).glossaries); } catch (value) { setError(errorText(value)); }
  };
  useEffect(() => { void load({ action: "glossaries" }); }, []);
  const fetchOne = async (game: string) => { setBusy(game); await load({ action: "glossary_fetch", game }); setBusy(""); };
  return <Modal title="游戏专名列表" subtitle="角色、地名的官方译名。任务的背景信息写到游戏名，或 AI 从内容认出这款游戏时自动用上；只对日语、英语素材有用。" onClose={onClose}>
    {error && <p className="knowledge-error" role="alert">{error}</p>}
    {!items && !error && <p>正在读取…</p>}
    <ul className="knowledge-glossaries">
      {items?.map((item) => <li key={item.game}>
        <strong>{item.game}</strong>
        <small>{item.size > 0 ? formatSize(item.size) : ""}</small>
        {item.installed && <Mark tone={item.current ? "ok" : "neutral"}>{item.current ? "已下载" : "有新版"}</Mark>}
        {!item.current && item.url && <button type="button" className="quiet-button btn-sm" disabled={busy !== ""} onClick={() => void fetchOne(item.game)}>{busy === item.game ? "正在下载…" : item.installed ? "更新" : "下载"}</button>}
      </li>)}
    </ul>
  </Modal>;
}

interface Migration { task: string; title: string; rev: number; reply: string; changes: string[]; refused: string[]; notes: string[]; broken: string; applied: boolean }

/** 让 AI 把一套旧风格里已经有专门档位的写法改过去：先看改哪几行，点了才写。 */
export function StyleMigration({ id, name, title, onClose, onApplied }: { id: string; name: string; title: string; onClose: () => void; onApplied: () => void }) {
  const [proposal, setProposal] = useState<Migration | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (request: Record<string, unknown>, done: (data: Migration) => void) => {
    setBusy(true); setError("");
    try { done(await call<Migration>(request)); } catch (value) { setError(errorText(value)); } finally { setBusy(false); }
  };
  const ask = () => run({ action: "migrate_style", id }, setProposal);
  const apply = () => proposal && run({ action: "migration_read", id, task: proposal.task, rev: proposal.rev, reply: proposal.reply, apply: true }, onApplied);
  const usable = proposal && !proposal.broken;
  return <Modal title={`${name} · ${title}`} subtitle="用「知识处理」那一格的模型看一遍这套风格，给出要改的行。写入前可以先看清楚；写入后仍能在条目里改回来。" onClose={onClose}
    actions={usable
      ? <button type="button" className="primary-button" disabled={busy} onClick={() => void apply()}>{busy ? "正在写入…" : proposal.changes.length ? "写入这些修改" : "不用改，标为已处理"}</button>
      : <button type="button" className="primary-button" disabled={busy} onClick={() => void ask()}>{busy ? "正在询问 AI…" : proposal ? "重新询问" : "看看要改什么"}</button>}>
    {error && <p className="knowledge-error" role="alert">{error}</p>}
    {proposal?.broken && <p className="knowledge-error" role="alert">{`这次的回答用不了：${proposal.broken}`}</p>}
    {usable && <ul className="knowledge-changes">
      {proposal.changes.length ? proposal.changes.map((line, index) => <li key={index}>{line}</li>) : <li>AI 认为不用改。</li>}
      {proposal.refused.map((line, index) => <li key={`r${index}`} className="refused">{`没有采纳：${line}`}</li>)}
      {proposal.notes.map((line, index) => <li key={`n${index}`} className="note">{line}</li>)}
    </ul>}
    {!proposal && !error && <p>这套风格写成时还没有专门的档位，其中有自己写的规则与档位重复。纠错时两边冲突的地方以档位为准。</p>}
  </Modal>;
}
