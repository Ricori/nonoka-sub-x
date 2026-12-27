import type { CloudEntry } from "../bridge/cloud.ts";
import type { MediaEntry } from "../bridge/library.ts";
import type { LibraryItem } from "../app/types.ts";

export interface RemovalPlan {
  /** 要从本机媒体库移除的视频 */
  local: MediaEntry[];
  /** 只在云端的字幕：选中就是永久删除 */
  cloudOnly: CloudEntry[];
  /** 选中的本机视频在云端的字幕，用户另外勾选才删 */
  cloudCopies: CloudEntry[];
}

export interface RemovalHost {
  /** 确认框开着的时候也可能轮到它开始处理，动手前再问一次 */
  busy(id: string): boolean;
  removeMedia(id: string): Promise<unknown>;
  deleteCloud(id: string): Promise<unknown>;
}

export interface RemovalOutcome {
  removedMedia: string[];
  deletedCloud: string[];
  failed: Array<{ key: string; title: string; message: string }>;
}

export const itemKey = (item: LibraryItem): string => `${item.kind}:${item.entry.id}`;

const MEDIA_BUSY = "正在处理，不能移除";
const cloudBusy = (entry: CloudEntry): boolean => entry.status === "queued" || entry.status === "running";

/** 不能移除的原因；空串就是可以。 */
export function removalBlocked(item: LibraryItem, busyMedia: (id: string) => boolean, adoptingCloud: ReadonlySet<string>): string {
  if (item.kind === "local") return busyMedia(item.entry.id) ? MEDIA_BUSY : "";
  return cloudBusy(item.entry) || adoptingCloud.has(item.entry.id) ? "正在处理，不能删除" : "";
}

export function planRemoval(items: readonly LibraryItem[], cloudMedia: readonly CloudEntry[]): RemovalPlan {
  const local = items.flatMap((item) => item.kind === "local" ? [item.entry] : []);
  const fingerprints = new Set(local.map((entry) => entry.fingerprint).filter(Boolean));
  return {
    local,
    cloudOnly: items.flatMap((item) => item.kind === "cloud" ? [item.entry] : []),
    cloudCopies: cloudMedia.filter((entry) => fingerprints.has(entry.fingerprint) && !cloudBusy(entry)),
  };
}

/** 逐个执行；一个失败不影响其他。云端先删，删不掉时本机那份原样留着。 */
export async function runRemoval(plan: RemovalPlan, deleteCloud: boolean, host: RemovalHost): Promise<RemovalOutcome> {
  const outcome: RemovalOutcome = { removedMedia: [], deletedCloud: [], failed: [] };
  const attempt = async (key: string, title: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      outcome.failed.push({ key, title, message: error instanceof Error ? error.message : String(error) });
    }
  };
  const dropCloud = async (id: string) => {
    await host.deleteCloud(id);
    outcome.deletedCloud.push(id);
  };
  for (const entry of plan.cloudOnly) {
    await attempt(`cloud:${entry.id}`, entry.title, () => dropCloud(entry.id));
  }
  for (const entry of plan.local) {
    await attempt(`local:${entry.id}`, entry.title, async () => {
      if (host.busy(entry.id)) throw new Error(MEDIA_BUSY);
      if (deleteCloud && entry.fingerprint) {
        for (const copy of plan.cloudCopies) {
          if (copy.fingerprint === entry.fingerprint && !outcome.deletedCloud.includes(copy.id)) await dropCloud(copy.id);
        }
      }
      await host.removeMedia(entry.id);
      outcome.removedMedia.push(entry.id);
    });
  }
  return outcome;
}
