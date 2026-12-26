import { useEffect, useRef, useState } from "react";
import { documents, type DocumentBackupList } from "../../bridge/documents.ts";
import { mediaLibrary } from "../../bridge/library.ts";
import { desktopWindows } from "../../bridge/windows.ts";
import { subtitleSourceFilename } from "../../documents/versionLabel.ts";
import { registerAegCommandHandler } from "../aegCommands.ts";
import { getVid } from "../session.ts";
import { beforeOpeningBackup } from "../lib/closeFlow.ts";
import { toast } from "../store/uiStore.ts";
import "./BackupDialog.css";

type FileEntry = DocumentBackupList & { name: string };
const dateValue = (date: string) => Date.parse(date) || 0;

export async function backupFiles(current: string) {
  const files: FileEntry[] = [];
  for (const media of await mediaLibrary.list()) {
    try {
      const list = await documents.backups(media.id);
      if (!list.backups.length) continue;
      list.backups.sort((a, b) => dateValue(b.created_at) - dateValue(a.created_at) || b.rev - a.rev);
      const name = subtitleSourceFilename(list.source) || media.title || media.id;
      files.push({ ...list, name });
    } catch (error) {
      if (media.id === current) throw error;
      // Media without a subtitle document have no backup list.
    }
  }
  return files.sort((a, b) => Number(b.document_id === current) - Number(a.document_id === current));
}

export function BackupFilename({ name }: { name: string }) {
  const suffix = name.match(/(?:【#\d+\s*切片】)?\.[^.\s]+$/u)?.[0] ?? "";
  return <><span className="backup-stem">{name.slice(0, name.length - suffix.length)}</span><span className="backup-suffix">{suffix}</span></>;
}

export function BackupDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  function hideName() {
    if (tooltip.current) tooltip.current.hidden = true;
  }
  function showName(currentTarget: HTMLButtonElement) {
    const tip = tooltip.current;
    if (!tip || !currentTarget.title || !currentTarget.matches(":focus-visible")) return;
    tip.textContent = currentTarget.title;
    tip.hidden = false;
    const rect = currentTarget.getBoundingClientRect();
    const { width, height } = tip.getBoundingClientRect();
    tip.style.left = Math.max(12, Math.min(rect.left, innerWidth - width - 12)) + "px";
    tip.style.top = (rect.bottom + height + 20 <= innerHeight ? rect.bottom + 8 : rect.top - height - 8) + "px";
  }
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [fileIndex, selectFile] = useState(0);
  const [version, selectVersion] = useState(0);
  const [opening, setOpening] = useState(false);
  const [message, setMessage] = useState("");
  const file = files[fileIndex];
  const selected = file?.backups[version];
  useEffect(() => registerAegCommandHandler("subtitle/open/autosave", () => {
    selectFile(0);
    selectVersion(0);
    setFiles([]);
    setMessage("正在读取备份…");
    dialog.current?.showModal();
    void backupFiles(getVid()).then(items => {
      setFiles(items);
      setMessage(items.length ? "" : "没有可打开的备份");
    }).catch(error => setMessage(String(error)));
  }), []);

  useEffect(() => {
    const observer = new ResizeObserver(entries => {
      for (const { target } of entries) {
        const button = target.parentElement!;
        if (target.scrollWidth > target.clientWidth) button.title = button.getAttribute("aria-label")!;
        else button.removeAttribute("title");
      }
    });
    dialog.current?.querySelectorAll(".backup-stem").forEach(stem => observer.observe(stem));
    window.addEventListener("resize", hideName);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", hideName);
    };
  }, [files]);

  function open() {
    if (!selected) return;
    dialog.current?.close();
    beforeOpeningBackup(() => {
      setOpening(true);
      dialog.current?.showModal();
      const id = file.document_id;
      const from = getVid();
      void (async () => {
        const latest = await documents.backups(id);
        const match = latest.backups.find(item => item.id === selected.id && item.created_at === selected.created_at);
        if (!match) throw new Error("备份已变化，请重新选择");
        const draft = await documents.readBackup(id, match.id, latest.rev);
        await desktopWindows.switchAegDraft(from, id, draft);
        window.location.replace("?id=" + encodeURIComponent(id) + "&draft=" + Date.now() + "#backup");
      })().catch(error => {
        setOpening(false);
        dialog.current?.close();
        toast("打开备份失败，" + String(error), true);
      });
    });
  }

  return <dialog ref={dialog} className="aeg-backup" aria-labelledby="backup-title"
    onCancel={event => { if (opening) event.preventDefault(); }}
    onKeyDown={event => {
      event.stopPropagation();
      const target = event.target as HTMLElement;
      if (!target.closest(".backup-list")) return;
      const next = event.key === "ArrowDown" ? target.nextElementSibling
        : event.key === "Home" ? target.parentElement?.firstElementChild
        : event.key === "End" ? target.parentElement?.lastElementChild
        : event.key === "ArrowUp" ? target.previousElementSibling : null;
      if (next instanceof HTMLButtonElement) { event.preventDefault(); next.click(); next.focus(); }
    }}>
    {opening ? <header>正在打开备份…</header> : <><header><strong id="backup-title">打开自动保存的字幕</strong>
      <button aria-label="关闭" onClick={() => dialog.current?.close()}>×</button></header>
    <div className="backup-columns">
      <section><h2>文件</h2><div className="backup-list" onScroll={event => {
        const focused = event.currentTarget.querySelector<HTMLButtonElement>("button:focus-visible");
        if (!focused) return hideName();
        const box = event.currentTarget.getBoundingClientRect();
        const row = focused.getBoundingClientRect();
        if (row.bottom <= box.top || row.top >= box.bottom) hideName();
        else showName(focused);
      }}>
        {message || files.map(({ document_id, name }, i) =>
          <button key={document_id} aria-label={name}
            onBlur={hideName} onPointerEnter={hideName}
            onFocus={({ currentTarget }) => {
              showName(currentTarget);
            }} aria-pressed={i === fileIndex}
            onClick={() => { selectFile(i); selectVersion(0); }}>
            <BackupFilename name={name} />
          </button>)}
      </div></section>
      <section><h2>版本</h2><div className="backup-list" key={file?.document_id}>
        {file?.backups.map((item, i) => <button key={item.id} aria-pressed={i === version}
          onClick={() => selectVersion(i)} onDoubleClick={open}>
          <time>{dateValue(item.created_at) ? new Date(item.created_at).toLocaleString("zh-CN", { hour12: false }) : "时间未知"}</time>
          <small>{item.kind === "original" ? "原始稿" : item.kind === "history" ? "自动备份" : "旧归档"}</small>
        </button>)}
      </div></section>
    </div>
    <footer><button className="btn" onClick={() => dialog.current?.close()}>取消</button>
      <button className="btn primary" disabled={!selected} onClick={open}>打开</button></footer>
    <div ref={tooltip} role="tooltip" hidden /></>}
  </dialog>;
}
