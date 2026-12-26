export type AutomationMacroFailureNotice =
  | { kind: "cancelled" }
  | { kind: "failure"; message: string; sticky: false; durationMs: number };

// Keep the native notice-duration budget when the Simplified Chinese prefix is shorter.
const localizedNoticePrefixDurationOffset = 8;

function automationMacroFailureNoticeDuration(message: string) {
  const codePointCount = Array.from(message).length + localizedNoticePrefixDurationOffset;
  return Math.min(10_000, Math.max(5_500, 2_600 + codePointCount * 55));
}

export function automationMacroFailureNotice(error: unknown): AutomationMacroFailureNotice {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.trim().toLowerCase();
  if (normalized === "context canceled" || normalized === "automation macro was cancelled") {
    return { kind: "cancelled" };
  }
  const notice = `自动化宏执行失败：${message}`;
  return {
    kind: "failure", message: notice, sticky: false,
    durationMs: automationMacroFailureNoticeDuration(notice),
  };
}
