import type { TaskProjectionPolicy } from "../providers/types.ts";

export type SubtitleResultChoice = "update" | "cancel";

export type SubtitleResultTargetPolicy = Omit<TaskProjectionPolicy, "resultMode">;

export type AcceptedSubtitleResultPolicy = TaskProjectionPolicy & { resultMode: "replace" };

/** Keep the existing atomic snapshot-and-update commit protocol behind the unified UI action. */
export function resolveSubtitleResultChoice(
  choice: SubtitleResultChoice,
  policy: SubtitleResultTargetPolicy,
  rememberIntent: () => void,
): AcceptedSubtitleResultPolicy | null {
  if (choice === "cancel") return null;
  rememberIntent();
  return { ...policy, resultMode: "replace" };
}
