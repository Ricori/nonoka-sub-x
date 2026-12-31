import { useCallback, useEffect, useRef, useState } from "react";
import { cloudAccount, cloudErrorText } from "../bridge/cloud.ts";
import type { CloudAdminUser, CloudAdminUserPatch } from "../bridge/cloud.ts";
import { addTo, type AdminUserDraft, draftOf, patchOf } from "./adminUserDraft.ts";
import "./AdminUsersPage.css";
import { Notice } from "../components/Notice.tsx";

const pageSize = 20;
const searchDelayMs = 300;

const when = (stamp: string | undefined) => stamp ? new Date(stamp).toLocaleString() : "—";
const usedMegabytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);

/** `selfId` is the admin's own account, which cannot be demoted, disabled or deleted from here. */
export function AdminUsersPage({ selfId }: { selfId: string }) {
  const [users, setUsers] = useState<CloudAdminUser[]>([]);
  const [total, setTotal] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, AdminUserDraft>>({});
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [pendingDelete, setPendingDelete] = useState<CloudAdminUser | null>(null);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++request.current;
    setBusy(true);
    try {
      const next = await cloudAccount.adminUsers(query, pageSize, page * pageSize);
      if (mine !== request.current) return;
      setUsers(next.users);
      setTotal(next.total);
      setDrafts(Object.fromEntries(next.users.map((user) => [user.id, draftOf(user)])));
    } catch (value) {
      if (mine === request.current) setMessage(cloudErrorText(value));
    } finally {
      if (mine === request.current) setBusy(false);
    }
  }, [page, query]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(search.trim());
      setPage(0);
    }, searchDelayMs);
    return () => window.clearTimeout(timer);
  }, [search]);

  const save = async (user: CloudAdminUser, patch: CloudAdminUserPatch, done: string) => {
    setBusy(true);
    setMessage("");
    try {
      const saved = await cloudAccount.updateAdminUser(user.id, patch);
      setUsers((current) => current.map((item) => item.id === saved.id ? saved : item));
      setDrafts((current) => ({ ...current, [saved.id]: draftOf(saved) }));
      setMessage(done);
    } catch (value) {
      setMessage(cloudErrorText(value));
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = (user: CloudAdminUser, draft: AdminUserDraft) => {
    const { patch, error } = patchOf(user, draft);
    if (error) setMessage(error);
    else void save(user, patch, `已更新「${draft.name.trim()}」。`);
  };

  const remove = async () => {
    const user = pendingDelete;
    if (!user) return;
    setBusy(true);
    setMessage("");
    try {
      await cloudAccount.deleteAdminUser(user.id);
      setMessage(`已删除 ${user.email}。`);
      if (users.length === 1 && page > 0) setPage(page - 1);
      else await refresh();
    } catch (value) {
      setMessage(cloudErrorText(value));
    } finally {
      setPendingDelete(null);
      setBusy(false);
    }
  };

  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <section className="admin-users-layout">
      <article className="panel admin-users-panel">
        <div className="admin-users-heading">
          <input type="search" aria-label="搜索用户" placeholder="按邮箱或昵称搜索" value={search} onChange={(event) => setSearch(event.target.value)} />
          <small>共 {total} 个</small>
          <button className="quiet-button" disabled={busy} onClick={() => void refresh()}>刷新</button>
        </div>
        <Notice className="admin-users-message" message={message} onDismiss={() => setMessage("")} />
        {!busy && users.length === 0 ? <div className="admin-users-empty">{query ? "没有匹配的用户" : "还没有用户"}</div> : (
          <div className="admin-users-list">
            {users.map((user) => {
              const draft = drafts[user.id] ?? draftOf(user);
              const edit = (change: Partial<AdminUserDraft>) => setDrafts((current) => ({ ...current, [user.id]: { ...draft, ...change } }));
              const dirty = Object.keys(patchOf(user, draft).patch).length > 0;
              const disabled = user.status === "disabled";
              const self = user.id === selfId;
              return (
                <section className={`admin-user-row ${disabled ? "disabled" : ""}`} key={user.id}>
                  <header>
                    <strong>{user.email}</strong>
                    {self && <span className="badge tone-accent">自己</span>}
                    {disabled && <span className="badge tone-warn">已停用</span>}
                    <small>注册于 {when(user.createdAt)} · 最近活跃 {when(user.lastActiveAt)}</small>
                  </header>
                  <div className="admin-user-fields">
                    <label><span>昵称</span><input maxLength={100} value={draft.name} onChange={(event) => edit({ name: event.target.value })} /></label>
                    <label><span>云端转写次数</span>
                      <span className="admin-user-number">
                        <input type="number" min="0" step="1" value={draft.transcribe} onChange={(event) => edit({ transcribe: event.target.value })} />
                        {[5, 20].map((amount) => <button key={amount} type="button" className="quiet-button" onClick={() => edit({ transcribe: addTo(draft.transcribe, amount) })}>+{amount}</button>)}
                      </span>
                    </label>
                    <label><span>云端 LLM 次数</span>
                      <span className="admin-user-number">
                        <input type="number" min="0" step="1" disabled={draft.llmUnlimited} value={draft.llm} onChange={(event) => edit({ llm: event.target.value })} />
                        {[100, 500].map((amount) => <button key={amount} type="button" className="quiet-button" disabled={draft.llmUnlimited} onClick={() => edit({ llm: addTo(draft.llm, amount) })}>+{amount}</button>)}
                      </span>
                    </label>
                    <label><span>同步条数上限</span><input type="number" min="0" step="1" value={draft.maxEntries} onChange={(event) => edit({ maxEntries: event.target.value })} /></label>
                    <label><span>同步空间上限（MB）</span><input type="number" min="0" step="1" value={draft.maxMegabytes} onChange={(event) => edit({ maxMegabytes: event.target.value })} /></label>
                  </div>
                  <div className="admin-user-switches">
                    <label><input type="checkbox" checked={draft.llmUnlimited} onChange={(event) => edit({ llmUnlimited: event.target.checked })} />LLM 不限次</label>
                    <label><input type="checkbox" checked={draft.syncEnabled} onChange={(event) => edit({ syncEnabled: event.target.checked })} />允许同步</label>
                    <label><input type="checkbox" disabled={self} checked={draft.admin} onChange={(event) => edit({ admin: event.target.checked })} />管理员</label>
                  </div>
                  <footer>
                    <small>已同步 {user.syncUsedEntries} 条 · {usedMegabytes(user.syncUsedBytes)} MB · 进行中 {user.running}</small>
                    {!self && <button className="danger-link" disabled={busy} onClick={() => setPendingDelete(user)}>删除</button>}
                    {!self && <button className="quiet-button" disabled={busy} onClick={() => void save(user, { status: disabled ? "active" : "disabled" }, disabled ? `已启用 ${user.email}。` : `已停用 ${user.email}，所有设备已退出登录。`)}>{disabled ? "启用" : "停用"}</button>}
                    <button className="primary-button" disabled={busy || !dirty} onClick={() => saveDraft(user, draft)}>保存修改</button>
                  </footer>
                </section>
              );
            })}
          </div>
        )}
        {pages > 1 && (
          <div className="admin-users-pages">
            <button className="quiet-button" disabled={busy || page === 0} onClick={() => setPage(page - 1)}>上一页</button>
            <small>{page + 1} / {pages}</small>
            <button className="quiet-button" disabled={busy || page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</button>
          </div>
        )}
      </article>

      {pendingDelete && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setPendingDelete(null); }}>
        <section className="dialog admin-user-delete-dialog" role="dialog" aria-modal="true" aria-labelledby="admin-user-delete-title">
          <h2 id="admin-user-delete-title">删除账号</h2>
          <p>确定删除 {pendingDelete.email} 吗？它的 {pendingDelete.syncUsedEntries} 条云端字幕和剩余次数会一起删除，无法恢复。</p>
          <p>删除后同一邮箱还能重新注册。只想禁止使用，请改用“停用”。</p>
          <div className="dialog-actions"><button disabled={busy} onClick={() => setPendingDelete(null)}>取消</button><button className="danger-button" disabled={busy} onClick={() => void remove()}>{busy ? "正在删除…" : "确认删除"}</button></div>
        </section>
      </div>}
    </section>
  );
}
