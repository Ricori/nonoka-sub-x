import type { SubtitleImportRole } from "./types.ts";

/** Retain the source identity IDs recorded for an original-role import. */
export function originalSourceEventIDsForRole(
  role: SubtitleImportRole | undefined,
  baselineEvents?: readonly { id: string }[] | null,
  currentEvents?: readonly { id: string }[] | null,
): string[] {
  if (role !== "original") return [];
  return [...(baselineEvents ?? currentEvents ?? [])].map(event => event.id);
}

export function packOutputLane(lane: { hidden: boolean; style: string | null; output?: boolean }) {
  const packed: { hidden: boolean; style: string | null; output?: boolean } = {
    hidden: !!lane.hidden,
    style: lane.style || null,
  };
  // Keep legacy metadata exactly as stored. The field no longer controls output.
  if (lane.output !== undefined) packed.output = lane.output;
  return packed;
}
