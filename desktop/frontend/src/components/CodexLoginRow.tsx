import { Browser } from "@wailsio/runtime";
import { useCallback, useEffect, useState } from "react";
import { fineSubSettings, type CodexLoginState } from "../bridge/settings.ts";
import { InfoTip } from "./InfoTip.tsx";
import { Mark } from "./Mark.tsx";

const HINT = "字幕引擎用一份单独的 Codex 登录，不动你自己的 ~/.codex。GPT-6.3 Astra 听音频、看视频要先登录；登录后，你自己的 AGENTS.md 也不会混进字幕任务。不登录时只能用纯文本。";
const POLL_MS = 2000;

/** 选中「本地 Codex」时，全局模型下面的一行：字幕引擎自己的 Codex 登录。 */
export function CodexLoginRow() {
  const [login, setLogin] = useState<CodexLoginState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act = useCallback(async (action: "" | "login" | "cancel" | "logout") => {
    setBusy(true);
    setError("");
    try {
      setLogin(await fineSubSettings.codexLogin(action));
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => { void act(""); }, [act]);
  // 登录在浏览器里完成，这里只能隔一会儿问一次。
  useEffect(() => {
    if (!login?.running || busy) return;
    const timer = window.setTimeout(() => void act(""), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [act, busy, login]);

  if (login?.state === "missing" || login?.state === "unneeded") return null;
  const loggedIn = login?.state === "logged-in";
  const text = error || (login?.running ? "已打开浏览器，请在里面完成登录" : loggedIn ? "已登录" : login?.state === "unknown" ? login.detail : login ? "未登录，只能用纯文本" : "正在读取…");
  return (
    <div className="llm-row">
      <span className="llm-row-label"><span className="modal-key-name"><strong>字幕引擎的 Codex 登录</strong><InfoTip text={HINT} label="字幕引擎的 Codex 登录" /></span></span>
      <div className="llm-row-field">
        <div className="llm-route-controls codex-login">
          <span title={text}>{text}</span>
          {login?.running && login.url && <button type="button" className="quiet-button btn-sm" onClick={() => void Browser.OpenURL(login.url)}>打开登录页</button>}
          {login?.running
            ? <button type="button" className="quiet-button btn-sm" onClick={() => void act("cancel")}>取消</button>
            : loggedIn
              ? <button type="button" className="quiet-button btn-sm" disabled={busy} onClick={() => void act("logout")}>退出登录</button>
              : <button type="button" className="quiet-button btn-sm" disabled={busy || !login} onClick={() => void act("login")}>登录</button>}
        </div>
      </div>
      <div className="llm-row-status"><Mark tone={loggedIn ? "ok" : "neutral"}>{loggedIn ? "已就绪" : "可选"}</Mark></div>
    </div>
  );
}
