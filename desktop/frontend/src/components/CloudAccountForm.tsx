import { useEffect, useState, type FormEvent } from "react";
import { cloudAccount, cloudErrorText, DEFAULT_CLOUD_BACKEND } from "../bridge/cloud.ts";
import type { CloudSession } from "../bridge/cloud.ts";
import "./CloudAccountForm.css";
import { Notice, type NoticeTone } from "./Notice.tsx";
import { quotaHintText } from "./quotaHint.ts";

type Mode = "login" | "register" | "reset";

const codeCooldownSeconds = 60;
const minPasswordLength = 8;

const signedOutNotes: Record<string, string> = {
  session_invalid: "登录已失效，请重新登录。",
  legacy_key: "Nonoka Key 已停用，请改用邮箱账号。",
};

interface CloudAccountFormProps {
  session: CloudSession | null;
  onSignedIn: (session: CloudSession) => void | Promise<void>;
}

/** 登录、注册、忘记密码。账号页和首次向导共用。 */
export function CloudAccountForm({ session, onSignedIn }: CloudAccountFormProps) {
  const hasLegacyKey = session?.hasLegacyKey === true;
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [claimStored, setClaimStored] = useState(true);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [legacyKey, setLegacyKey] = useState("");
  const [busy, setBusy] = useState<"" | "code" | "submit">("");
  const [cooldown, setCooldown] = useState(0);
  const [notice, setNotice] = useState<{ text: string; tone: NoticeTone }>({ text: "", tone: "warn" });

  const remembered = session?.email ?? "";
  useEffect(() => {
    if (remembered) setEmail((current) => current || remembered);
  }, [remembered]);
  useEffect(() => {
    if (hasLegacyKey) setMode("register");
  }, [hasLegacyKey]);
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((left) => left - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const switchTo = (next: Mode) => {
    setMode(next);
    setCode("");
    setPassword("");
    setNotice({ text: "", tone: "warn" });
  };

  const sendCode = async () => {
    setBusy("code");
    setNotice({ text: "", tone: "warn" });
    try {
      await cloudAccount.sendCode(DEFAULT_CLOUD_BACKEND, email, mode === "reset" ? "reset" : "register");
      setCooldown(codeCooldownSeconds);
      setNotice({ text: "验证码已发送，10 分钟内有效。没收到的话看看垃圾邮件。", tone: "success" });
    } catch (value) {
      setNotice({ text: cloudErrorText(value), tone: "warn" });
    } finally {
      setBusy("");
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked) return;
    setBusy("submit");
    setNotice({ text: "", tone: "warn" });
    try {
      let opened: CloudSession;
      if (mode === "register") {
        const typed = legacyOpen && !hasLegacyKey ? legacyKey : "";
        opened = await cloudAccount.register(DEFAULT_CLOUD_BACKEND, email, code, password, name, typed, hasLegacyKey && claimStored);
      } else {
        if (mode === "reset") await cloudAccount.resetPassword(DEFAULT_CLOUD_BACKEND, email, code, password);
        opened = await cloudAccount.login(DEFAULT_CLOUD_BACKEND, email, password);
      }
      await onSignedIn(opened);
    } catch (value) {
      setNotice({ text: cloudErrorText(value), tone: "warn" });
    } finally {
      setBusy("");
    }
  };

  const needsCode = mode !== "login";
  const claiming = hasLegacyKey ? claimStored : legacyOpen && legacyKey.trim() !== "";
  const passwordShort = needsCode && password.length < minPasswordLength;
  const blocked = busy !== "" || !email.trim() || !password || passwordShort || (needsCode && !code.trim());
  const submitLabel = { login: ["登录", "正在登录…"], register: ["注册并登录", "正在注册…"], reset: ["重置密码并登录", "正在重置…"] }[mode];
  const signedOutNote = signedOutNotes[session?.signedOutBy ?? ""];

  return (
    <form className="cloud-account-form" onSubmit={(event) => void submit(event)}>
      <div className="cloud-account-tabs" role="tablist" aria-label="账号">
        <button type="button" role="tab" aria-selected={mode === "login"} className={mode === "login" ? "active" : ""} onClick={() => switchTo("login")}>登录</button>
        <button type="button" role="tab" aria-selected={mode === "register"} className={mode === "register" ? "active" : ""} onClick={() => switchTo("register")}>注册</button>
        {mode === "reset" && <button type="button" role="tab" aria-selected className="active">重置密码</button>}
      </div>
      {signedOutNote && <p className="cloud-account-hint">{signedOutNote}</p>}

      <label>邮箱<input type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} /></label>
      {needsCode && (
        <label>验证码
          <span className="cloud-account-code">
            <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="6 位数字" value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))} />
            <button type="button" className="quiet-button" disabled={busy !== "" || cooldown > 0 || !email.trim()} onClick={() => void sendCode()}>
              {busy === "code" ? "发送中…" : cooldown > 0 ? `${cooldown} 秒后重发` : "发送验证码"}
            </button>
          </span>
        </label>
      )}
      <label>{mode === "reset" ? "新密码" : "密码"}
        <input type="password" autoComplete={needsCode ? "new-password" : "current-password"} maxLength={128} placeholder={needsCode ? `至少 ${minPasswordLength} 位` : ""} value={password} onChange={(event) => setPassword(event.target.value)} />
      </label>

      {mode === "register" && (
        <>
          <label>昵称（可不填）<input autoComplete="nickname" maxLength={100} value={name} onChange={(event) => setName(event.target.value)} /></label>
          {hasLegacyKey ? (
            <label className="cloud-account-check"><input type="checkbox" checked={claimStored} onChange={(event) => setClaimStored(event.target.checked)} />保留原来 Nonoka Key 的云端字幕和转写次数</label>
          ) : legacyOpen ? (
            <label>旧 Nonoka Key<input type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={256} placeholder="填写后保留它的云端字幕和次数" value={legacyKey} onChange={(event) => setLegacyKey(event.target.value)} /></label>
          ) : (
            <button type="button" className="text-link" onClick={() => setLegacyOpen(true)}>我有旧的 Nonoka Key</button>
          )}
          <p className="cloud-account-hint">登录后会自动上传本机的字幕、标题和封面，可同步 100 条。{claiming ? "" : `云端转写和云端 LLM 默认 0 次，${quotaHintText}`}</p>
        </>
      )}

      <div className="cloud-account-actions">
        <button type="submit" className="primary-button" disabled={blocked}>{submitLabel[busy === "submit" ? 1 : 0]}</button>
        {mode === "login" && <button type="button" className="text-link" onClick={() => switchTo("reset")}>忘记密码</button>}
        {mode === "reset" && <button type="button" className="text-link" onClick={() => switchTo("login")}>返回登录</button>}
      </div>
      <Notice className="cloud-account-notice" message={notice.text} tone={notice.tone} autoDismissMs={0} onDismiss={() => setNotice({ text: "", tone: "warn" })} />
    </form>
  );
}
