import { Service as CloudService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/cloud/index.js";
import type { AdminUser as CloudAdminUser, AdminUserPatch, Entry as CloudEntry, Session as CloudSession } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/cloud/models.js";

export type { CloudAdminUser, CloudEntry, CloudSession };
/** Only the fields being changed. */
export type CloudAdminUserPatch = Partial<AdminUserPatch>;

// Whether a cloud entry has subtitles to hand back, which is not the same
// question as whether its newest attempt succeeded. Re-transcribing media
// reuses the library id, so `status` follows the new run while the previous
// run's artifacts stay in place until a completing run replaces them --
// reading the status instead made a finished subtitle set unreachable for as
// long as the retry was queued, running, or failed. Mirrors `Entry.HasSubtitles`
// on the Go side; both ends have to agree or the button and the call disagree.
//
// A type predicate, so a card guarding on it gets the entry narrowed the way
// the `status === "completed"` comparison it replaced used to.
export function hasCloudSubtitles(entry: CloudEntry | null | undefined): entry is CloudEntry {
  return (entry?.artifactNames?.length ?? 0) > 0;
}

export const DEFAULT_CLOUD_BACKEND = "https://cloud.nonoka.online";

/** What went wrong, in the backend's words without the status the Go side puts before them. */
export function cloudErrorText(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value ?? "操作失败");
  if (text.includes("call cloud backend:")) return "连不上云端，请检查网络后再试。";
  return text.replace(/^.*?cloud HTTP \d+: /s, "");
}

/** Why new subtitles stay on this machine; empty while they sync. */
export function syncBlockedText(blocked: string | undefined): string {
  if (blocked === "sync_full") return "云端同步空间已满，新字幕只保存在本机。删除一些云端字幕后会继续同步。";
  if (blocked === "sync_disabled") return "云端同步已被管理员停用，新字幕只保存在本机。";
  return "";
}

export const cloudAccount = {
  session: CloudService.Session,
  refreshSession: CloudService.RefreshSession,
  sendCode: CloudService.SendCode,
  register: CloudService.Register,
  login: CloudService.Login,
  resetPassword: CloudService.ResetPassword,
  changePassword: CloudService.ChangePassword,
  logout: CloudService.Logout,
  async library(): Promise<CloudEntry[]> {
    return (await CloudService.Library()) ?? [];
  },
  deleteLibraryEntry: CloudService.DeleteLibraryEntry,
  thumbnail: CloudService.ThumbnailDataURL,
  adoptLibraryEntry: CloudService.AdoptLibraryEntry,
  adoptCloudEntry: CloudService.AdoptCloudEntry,
  syncLocalTask: CloudService.SyncLocalTask,
  /** Fingerprints the user switched 同步到云端 off for. */
  async syncDisabled(): Promise<string[]> {
    return (await CloudService.SyncDisabled()) ?? [];
  },
  setSyncEnabled: CloudService.SetSyncEnabled,
  capabilities: CloudService.Capabilities,
  listTasks: CloudService.ListTasks,
  startTask: CloudService.StartTask,
  taskStatus: CloudService.TaskStatus,
  taskEvents: CloudService.TaskEvents,
  cancelTask: CloudService.CancelTask,
  retryTask: CloudService.RetryTask,
  resumeTask: CloudService.ResumeTask,
  taskArtifacts: CloudService.TaskArtifacts,
  async adminUsers(query: string, limit: number, offset: number): Promise<{ users: CloudAdminUser[]; total: number }> {
    const page = await CloudService.AdminUsers(query, limit, offset);
    return { users: page.users ?? [], total: page.total };
  },
  updateAdminUser: (id: string, patch: CloudAdminUserPatch): Promise<CloudAdminUser> => CloudService.UpdateAdminUser(id, patch as AdminUserPatch),
  deleteAdminUser: CloudService.DeleteAdminUser,
};

// The library as of a session response. `/v1/session` returns it beside the
// session fields now, because opening the app asked for the same records three
// times over -- the session, the library to render, and the library again
// inside the sync check -- each one a separate authentication and walk.
//
// `null` is a backend older than that field, not an empty library: the Go
// struct declares `videos` without omitempty precisely so the two stay
// distinguishable, and only the former still costs a request.
export async function cloudLibraryOf(session: CloudSession): Promise<CloudEntry[]> {
  return session.videos ?? (await cloudAccount.library());
}
