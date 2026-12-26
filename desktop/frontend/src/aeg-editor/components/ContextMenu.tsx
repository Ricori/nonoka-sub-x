import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { closeCtx, ctxStore } from '../store/uiStore.ts';

/**
 * 通用右键 / 下拉菜单。anchor 给了就钉在那个矩形下方（贴右边缘对齐，跟主页顶栏
 * 「更多」菜单一个套路），不跟着鼠标跑；不给就开在光标处。
 */
export function ContextMenu() {
  const menu = ctxStore.use(s => s.menu);
  const ref = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [submenuState, setSubmenuState] = useState<{ menu: typeof menu; path: string | null }>({ menu: null, path: null });
  const openPath = submenuState.menu === menu ? submenuState.path : null;
  const clearHoverTimer = () => {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  };
  const toggleSubmenu = (path: string, parentPath: string) => {
    clearHoverTimer();
    const isOpen = openPath === path || openPath?.startsWith(`${path}/`);
    setSubmenuState({ menu, path: isOpen ? parentPath || null : path });
  };
  const hoverSubmenu = (path: string) => {
    clearHoverTimer();
    hoverTimer.current = setTimeout(() => setSubmenuState({ menu, path }), 150);
  };
  const leaveSubmenu = (parentPath: string) => {
    clearHoverTimer();
    hoverTimer.current = setTimeout(() => setSubmenuState({ menu, path: parentPath || null }), 150);
  };

  useEffect(() => () => clearHoverTimer(), [menu]);

  // 先挂上去量到真实尺寸，再决定往左/往上翻，免得贴边时被切掉
  useLayoutEffect(() => {
    const m = ref.current;
    if (!menu || !m) return;
    const r = m.getBoundingClientRect();
    if (menu.anchor) {
      const ar = menu.anchor;
      m.style.top = Math.max(6, Math.min(ar.bottom + 6, innerHeight - r.height - 6)) + "px";
      if (menu.anchorAlign === "start") {
        m.style.left = Math.max(6, Math.min(ar.left, innerWidth - r.width - 6)) + "px";
        m.style.right = "auto";
      } else {
        // NNK 顶栏右侧按钮的菜单继续贴右边缘，避开系统窗口按钮。
        m.style.right = Math.max(6, innerWidth - ar.right) + "px";
        m.style.left = "auto";
      }
    } else {
      const top = Math.max(6, Math.min(menu.y, innerHeight - r.height - 6));
      // 顶栏右上角的系统窗口按钮画在合成层上，页面 z-index 再高也盖不住，
      // 所以只在可能撞进那条 48px 高的带子时收窄右边界
      let maxRight = innerWidth - 6;
      if (top < 48) {
        const tb = document.querySelector(".topbar");
        if (tb) maxRight = tb.getBoundingClientRect().right - parseFloat(getComputedStyle(tb).paddingRight || "0") - 6;
      }
      m.style.left = Math.min(menu.x, maxRight - r.width) + "px";
      m.style.top = top + "px";
      m.style.right = "auto";
    }
    m.classList.toggle("ctxmenu-compact", r.height > innerHeight - 12);
    m.classList.toggle("submenu-left", m.getBoundingClientRect().right + 270 > innerWidth);
    const keyboardFocusRequested = menu.items.some(item => item !== "-" && item.focusOnOpen);
    if (menu.anchorAlign === "start" || keyboardFocusRequested) {
      m.querySelector<HTMLButtonElement>(".ctxmenu-entry > button:not(:disabled)")?.focus();
    }
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeCtx();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const items = ctxStore.get().menu?.items;
      const returnItem = items?.find(item => item !== "-" && item.focusOnOpen)
        ?? items?.find(item => item !== "-" && item.accessKey && item.focusReturnTarget);
      const returnTarget = returnItem && returnItem !== "-" ? returnItem.focusReturnTarget : undefined;
      closeCtx();
      if (returnTarget?.isConnected) returnTarget.focus();
    };
    addEventListener("pointerdown", onDown, true);
    addEventListener("blur", closeCtx);
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("pointerdown", onDown, true);
      removeEventListener("blur", closeCtx);
      removeEventListener("keydown", onKey);
    };
  }, [menu]);

  useEffect(() => {
    if (!menu?.items.some(item => item !== "-" && item.accessKey)) return;
    const onAccessKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
        || !/^[a-z]$/i.test(event.key)) return;
      const container = ref.current;
      if (!container) return;
      const key = event.key.toLowerCase();
      const matches = [...container.querySelectorAll<HTMLButtonElement>("button[data-access-key]")]
        .filter(button => button.dataset.accessKey === key);
      if (!matches.length) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      const enabled = matches.filter(button => !button.disabled);
      if (matches.length > 1) {
        if (!enabled.length) return;
        const current = enabled.indexOf(document.activeElement as HTMLButtonElement);
        enabled[(current + 1) % enabled.length].focus();
        return;
      }
      enabled[0]?.click();
    };
    window.addEventListener("keydown", onAccessKey, true);
    return () => window.removeEventListener("keydown", onAccessKey, true);
  }, [menu]);

  if (!menu) return null;
  const hasAccessKeys = menu.items.some(item => item !== "-" && !!item.accessKey);
  const onMenuKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const button = target.closest<HTMLButtonElement>(".ctxmenu-entry > button");
    if (!button) return;
    if (event.code === "NumpadEnter") {
      event.preventDefault();
      event.stopPropagation();
      button.click();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.stopPropagation();
      return;
    }
    const entry = button.parentElement;
    const parent = entry?.parentElement;
    if (!entry || !parent) return;
    if (event.key === "ArrowRight") {
      const firstChild = entry.querySelector<HTMLButtonElement>(":scope > .ctxmenu-submenu .ctxmenu-entry > button:not(:disabled)");
      if (firstChild) {
        event.preventDefault();
        setSubmenuState({ menu, path: entry.dataset.path ?? null });
        queueMicrotask(() => { if (firstChild.isConnected) firstChild.focus(); });
      }
      return;
    }
    if (event.key === "ArrowLeft" && parent.classList.contains("ctxmenu-submenu")) {
      event.preventDefault();
      const submenuOwner = parent.parentElement;
      const ownerPath = submenuOwner?.getAttribute("data-path") ?? "";
      submenuOwner?.querySelector<HTMLButtonElement>(":scope > button")?.focus();
      const separator = ownerPath.lastIndexOf("/");
      setSubmenuState({ menu, path: separator > 0 ? ownerPath.slice(0, separator) : null });
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const siblings = [...parent.querySelectorAll<HTMLButtonElement>(":scope > .ctxmenu-entry > button:not(:disabled)")];
    const index = siblings.indexOf(button);
    if (index < 0 || !siblings.length) return;
    event.preventDefault();
    if (!parent.classList.contains("ctxmenu-submenu")) setSubmenuState({ menu, path: null });
    siblings[(index + (event.key === "ArrowDown" ? 1 : -1) + siblings.length) % siblings.length].focus();
  };
  const renderItems = (items: typeof menu.items, parentPath = "") => items.map((it, i) => {
    if (it === "-") return <div className="sep" key={"sep" + i} />;
    const path = `${parentPath}/${i}`;
    const submenuOpen = openPath === path || !!openPath?.startsWith(`${path}/`);
    return <div className={`ctxmenu-entry${submenuOpen ? " submenu-open" : ""}`} key={it.label + i} data-path={path}
        onPointerEnter={() => {
          clearHoverTimer();
          if (it.children) hoverSubmenu(path);
          else if (openPath !== (parentPath || null)) {
            setSubmenuState({ menu, path: parentPath || null });
          }
        }}
        onPointerLeave={() => leaveSubmenu(parentPath)}>
      <button role="menuitem" className={it.danger ? "danger" : undefined} disabled={it.disabled}
        data-access-key={it.accessKey?.toLowerCase()}
        aria-keyshortcuts={it.accessKey?.toUpperCase()}
        aria-haspopup={it.children ? "menu" : undefined}
        aria-expanded={it.children ? submenuOpen : undefined}
        onClick={() => {
          if (it.children) toggleSubmenu(path, parentPath);
          else {
            closeCtx();
            if (it.focusReturnTarget?.isConnected) it.focusReturnTarget.focus();
            it.onClick();
          }
        }}>
        {!hasAccessKeys && <span className="ctxmenu-check" aria-hidden="true">{it.checked ? "✓" : ""}</span>}
        <span className="ctxmenu-label">{it.label}{it.accessKey && <span className="ctxmenu-access-key">({it.accessKey.toUpperCase()})</span>}</span>
        {it.children ? <span className="ctxmenu-chevron" aria-hidden="true">›</span>
          : it.shortcut && <kbd className="ctxmenu-shortcut">{it.shortcut}</kbd>}
      </button>
      {it.children && <div className="ctxmenu-submenu" role="menu">{renderItems(it.children, path)}</div>}
    </div>;
  });
  return (
    <div className={`ctxmenu${hasAccessKeys ? " ctxmenu-has-access-keys" : ""}`} ref={ref} role="menu" onKeyDown={onMenuKey}>
      {renderItems(menu.items)}
    </div>
  );
}
