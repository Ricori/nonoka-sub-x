import { useEffect, useRef, useState } from "react";
import { Events } from "@wailsio/runtime";
import { desktopWindows } from "../bridge/windows.ts";
import "./MediaDialog.css";
import "./CloseDialog.css";

/** Closing the main window (Windows) quits, unless work is running: then it asks first. */
export function CloseDialog({ working }: { working: boolean }) {
  const [open, setOpen] = useState(false);
  const primary = useRef<HTMLButtonElement>(null);
  const workingRef = useRef(working);
  workingRef.current = working;

  useEffect(() => {
    const off = Events.On("home:request-close", (event) => {
      // The event says whether an export or plugin job is running.
      if (!event.data && !workingRef.current) { void desktopWindows.requestQuit(); return; }
      void desktopWindows.showHome();
      setOpen(true);
    });
    // Until this arrives, closing the window quits without asking.
    void Events.Emit("home:ready", true);
    return off;
  }, []);

  useEffect(() => {
    if (!open) return;
    primary.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!open) return null;
  const answer = (action: () => Promise<void>) => { setOpen(false); void action(); };
  return (
    <div className="modal-backdrop close-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false); }}>
      <section className="dialog" role="dialog" aria-modal="true" aria-labelledby="close-dialog-title">
        <h2 id="close-dialog-title">要退出程序吗？</h2>
        <p>还有任务正在处理，退出可能会中断。最小化到托盘会继续处理。</p>
        <div className="dialog-actions">
          <button type="button" onClick={() => setOpen(false)}>取消</button>
          <button type="button" className="danger-button" onClick={() => answer(desktopWindows.requestQuit)}>退出程序</button>
          <button type="button" ref={primary} className="primary-button" onClick={() => answer(desktopWindows.minimizeToTray)}>最小化到托盘</button>
        </div>
      </section>
    </div>
  );
}
