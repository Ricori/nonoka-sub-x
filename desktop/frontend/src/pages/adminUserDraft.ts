import type { CloudAdminUser, CloudAdminUserPatch } from "../bridge/cloud.ts";

const MB = 1024 * 1024;

/** One account's form: numbers as typed, so a half-entered value is not rewritten. */
export interface AdminUserDraft {
  name: string;
  transcribe: string;
  llm: string;
  llmUnlimited: boolean;
  syncEnabled: boolean;
  maxEntries: string;
  maxMegabytes: string;
  admin: boolean;
}

export const draftOf = (user: CloudAdminUser): AdminUserDraft => ({
  name: user.name,
  transcribe: String(user.transcribeRemaining),
  llm: String(Math.max(0, user.llmRemaining)),
  llmUnlimited: user.llmRemaining === -1,
  syncEnabled: user.syncEnabled,
  maxEntries: String(user.syncMaxEntries),
  maxMegabytes: String(Math.round(user.syncMaxBytes / MB)),
  admin: user.role === "admin",
});

/** What saving would change, or why it cannot be saved. Untouched fields are left out: the balances move while the page is open. */
export function patchOf(user: CloudAdminUser, draft: AdminUserDraft): { patch: CloudAdminUserPatch; error: string } {
  const saved = draftOf(user);
  const patch: CloudAdminUserPatch = {};
  let error = "";
  const whole = (value: string, label: string) => {
    const parsed = Number(value);
    if (!value.trim() || !Number.isInteger(parsed) || parsed < 0 || parsed > 1_000_000) error ||= `${label}需要是 0 到 1000000 的整数。`;
    return parsed;
  };
  if (draft.name.trim() !== saved.name) {
    if (!draft.name.trim()) error = "昵称不能为空。";
    patch.name = draft.name.trim();
  }
  if (draft.transcribe !== saved.transcribe) patch.transcribeRemaining = whole(draft.transcribe, "转写次数");
  if (draft.llmUnlimited !== saved.llmUnlimited || (!draft.llmUnlimited && draft.llm !== saved.llm)) {
    patch.llmRemaining = draft.llmUnlimited ? -1 : whole(draft.llm, "LLM 次数");
  }
  if (draft.syncEnabled !== saved.syncEnabled) patch.syncEnabled = draft.syncEnabled;
  if (draft.maxEntries !== saved.maxEntries) {
    patch.syncMaxEntries = whole(draft.maxEntries, "同步条数");
    if (patch.syncMaxEntries > 100_000) error ||= "同步条数最多 100000。";
  }
  if (draft.maxMegabytes !== saved.maxMegabytes) patch.syncMaxBytes = whole(draft.maxMegabytes, "同步空间") * MB;
  if (draft.admin !== saved.admin) patch.role = draft.admin ? "admin" : "user";
  return { patch, error };
}

/** 「+5」这类按钮：在当前填的数上加，填的不是数就从 0 算。 */
export const addTo = (value: string, amount: number) => String(Math.max(0, Math.trunc(Number(value) || 0)) + amount);
