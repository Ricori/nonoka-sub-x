import { useState, type ReactNode } from "react";
import type { RuntimeLayerOverview } from "../bridge/runtime.ts";
import { InfoTip } from "./InfoTip.tsx";
import { Mark } from "./Mark.tsx";
import { formatStorageBytes } from "./StorageRelocation.tsx";

interface OptionalLayerRowProps {
  label: string;
  tip: string;
  /** 名字后面的小标签（「推荐」）。 */
  tag?: ReactNode;
  layer: RuntimeLayerOverview;
  working: boolean;
  /** 非空时不能下载，写着原因。 */
  blocked: string;
  /** 非空时不能删除，写着原因。 */
  removeBlocked: string;
  offlineTitle: string;
  onInstall: () => void;
  onInstallOffline?: () => void;
  onRemove: () => void;
}

/** 设置页「运行环境」里一个可选层：不装也不影响任何引擎，装了功能更全。 */
export function OptionalLayerRow(props: OptionalLayerRowProps) {
  const { label, tip, tag, layer, working, blocked, removeBlocked, offlineTitle, onInstall, onInstallOffline, onRemove } = props;
  const [confirming, setConfirming] = useState(false);
  const ready = layer.state === "ready";
  const action = layer.state === "damaged" ? "修复" : layer.state === "outdated" ? "更新" : "下载";
  const size = layer.bytes > 0 ? formatStorageBytes(layer.bytes) : layer.archive_bytes > 0 ? `下载约 ${formatStorageBytes(layer.archive_bytes)}` : "";
  return (
    <div className="runtime-layer-row">
      <div className="runtime-layer-info">
        <span className={ready ? "layer-dot ready" : "layer-dot"} aria-hidden="true">{ready ? "✓" : "↓"}</span>
        <strong>{label}</strong>
        {tag}
        <InfoTip text={tip} label={label} />
      </div>
      <div className="runtime-layer-actions">
        {size && <span className="runtime-layer-size">{size}</span>}
        {layer.current !== null && (
          <button
            className={confirming ? "runtime-remove-button runtime-compact-btn confirming" : "runtime-remove-button runtime-compact-btn"}
            disabled={removeBlocked !== ""}
            onBlur={() => setConfirming(false)}
            onClick={() => {
              if (!confirming) {
                setConfirming(true);
                return;
              }
              setConfirming(false);
              onRemove();
            }}
            title={removeBlocked || "只删这个组件，字幕和设置不受影响"}
            type="button"
          >
            {confirming ? "确认删除" : "删除"}
          </button>
        )}
        {!ready && onInstallOffline && (
          <button type="button" className="quiet-button runtime-compact-btn" disabled={blocked !== ""} title={offlineTitle} onClick={onInstallOffline}>
            离线安装…
          </button>
        )}
        {!ready && (
          <button className="primary-button runtime-compact-btn" disabled={blocked !== ""} onClick={onInstall} title={blocked || action} type="button">
            {working ? "下载中…" : action}
          </button>
        )}
        {(working || !ready) && (
          <Mark tone={working ? "accent" : layer.state === "missing" ? "neutral" : "caution"}>
            {working ? "处理中" : layer.state === "outdated" ? "需更新" : layer.state === "damaged" ? "需修复" : "未安装"}
          </Mark>
        )}
      </div>
    </div>
  );
}
