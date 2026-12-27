import { useState, type FormEvent } from "react";
import { cloudAccount, cloudErrorText, syncBlockedText } from "../bridge/cloud.ts";
import type { CloudSession } from "../bridge/cloud.ts";
import "./AccountPage.css";
import { CloudAccountForm } from "../components/CloudAccountForm.tsx";
import { Notice, type NoticeTone } from "../components/Notice.tsx";
import { QuotaHint } from "../components/QuotaHint.tsx";

interface AccountPageProps {
  session: CloudSession | null;
  busy: boolean;
  message: string;
  onSignedIn: (session: CloudSession) => Promise<void>;
  onLogout: () => Promise<void>;
  onDismissMessage: () => void;
}

const megabytes = (bytes: number) => {
  const value = bytes / 1024 / 1024;
  return value >= 100 || Number.isInteger(value) ? String(Math.round(value)) : value.toFixed(1);
};

/** 次数：null 或缺省是不限，或后端没说。 */
const timesLeft = (session: CloudSession, value: number | null | undefined) =>
  value != null ? `${value} 次` : session.syncEnabled == null && !session.admin ? "—" : "不限次";

export function AccountPage({ session, busy, message, onSignedIn, onLogout, onDismissMessage }: AccountPageProps) {
  const [changing, setChanging] = useState(false);
  const blockedText = syncBlockedText(session?.syncBlocked);
  return (
    <section className="account-layout">
      <article className="panel account-card">
        <h2>{session?.authenticated ? "Nonoka Cloud 账号" : "登录 Nonoka Cloud"}</h2>
        {session?.authenticated ? (
          <>
            <dl>
              {session.email && <div><dt>邮箱</dt><dd>{session.email}</dd></div>}
              <div><dt>昵称</dt><dd>{session.name || "—"}{session.admin ? "（管理员）" : ""}</dd></div>
              <div><dt>云端转写</dt><dd>{timesLeft(session, session.remaining)}</dd></div>
              <div><dt>云端 LLM</dt><dd>{timesLeft(session, session.llmRemaining)}</dd></div>
              <div><dt>云端字幕</dt><dd>{session.syncMaxEntries
                ? `${session.syncUsedEntries ?? 0} / ${session.syncMaxEntries} 条 · ${megabytes(session.syncUsedBytes ?? 0)} / ${megabytes(session.syncMaxBytes ?? 0)} MB`
                : `${session.videos?.length ?? 0} 条`}</dd></div>
              <div><dt>进行中</dt><dd>{session.running}</dd></div>
            </dl>
            {(session.remaining === 0 || session.llmRemaining === 0) && <QuotaHint />}
            {blockedText && <p className="account-sync-blocked">{blockedText}</p>}
            {changing
              ? <PasswordForm onClose={() => setChanging(false)} />
              : (
                <div className="account-actions">
                  {session.userId && <button className="quiet-button" disabled={busy} onClick={() => setChanging(true)}>修改密码</button>}
                  <button className="danger-button" disabled={busy} onClick={() => void onLogout()}>退出登录</button>
                </div>
              )}
          </>
        ) : <CloudAccountForm session={session} onSignedIn={onSignedIn} />}
        <Notice className="account-message" message={message} onDismiss={onDismissMessage} />
      </article>
      <article className="panel sync-policy">
        <h2>同步规则</h2>
        <ul>
          <li>登录后按媒体指纹合并本地和云端记录</li>
          <li>只上传字幕、标题和封面，不上传视频</li>
          <li>云端转写只接受最长 2 小时的纯音频</li>
        </ul>
      </article>
    </section>
  );
}

function PasswordForm({ onClose }: { onClose: () => void }) {
  const [oldPassword, setOldPassword] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: NoticeTone }>({ text: "", tone: "warn" });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await cloudAccount.changePassword(oldPassword, password);
      setOldPassword("");
      setPassword("");
      setNotice({ text: "密码已修改，其他设备需要重新登录。", tone: "success" });
    } catch (value) {
      setNotice({ text: cloudErrorText(value), tone: "warn" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="cloud-account-form" onSubmit={(event) => void submit(event)}>
      <label>原密码<input type="password" autoComplete="current-password" maxLength={128} value={oldPassword} onChange={(event) => setOldPassword(event.target.value)} /></label>
      <label>新密码<input type="password" autoComplete="new-password" maxLength={128} placeholder="至少 8 位" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
      <div className="cloud-account-actions">
        <button type="submit" className="primary-button" disabled={busy || !oldPassword || password.length < 8}>{busy ? "正在保存…" : "保存新密码"}</button>
        <button type="button" className="quiet-button" disabled={busy} onClick={onClose}>关闭</button>
      </div>
      <Notice className="cloud-account-notice" message={notice.text} tone={notice.tone} onDismiss={() => setNotice({ text: "", tone: "warn" })} />
    </form>
  );
}
