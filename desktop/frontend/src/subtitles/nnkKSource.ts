/** Ensure explicitly edited NNK K data has a stable source identity for ASS revalidation. */
export function ensureKaraokeSourceSegmentID(
  segment: { id?: string },
  documentSegments: readonly { id?: string }[],
): string {
  if (segment.id) return segment.id;
  const existing = new Set(documentSegments.map(item => item.id).filter((id): id is string => !!id));
  let id = "";
  do {
    id = `nnk-k-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`;
  } while (existing.has(id));
  segment.id = id;
  return id;
}

/** Preserve the raw ASS K tags that accompanied an NNK source when its evidence was recorded. */
export function nnkKaraokeTagSignature(text: string): string {
  const tags: string[] = [];
  for (const block of text.matchAll(/\{([^{}]*)\}/g)) {
    for (const tag of block[1].matchAll(/\\(kf|ko|K|k)(\d+)/g)) tags.push(`${tag[1]}:${tag[2]}`);
  }
  return JSON.stringify(tags);
}

/** Capture source tags once; Aeg edits leave this value untouched so newly authored K stays external. */
export function captureNnkKSourceAssKaraokeTags(
  segment: { ass_event_ids?: Partial<Record<"ja" | "zh", string>>; nnk_k_source_ass_karaoke_tag_signature?: string },
  document: { events: readonly { id: string; text: string }[] } | null,
  overwrite = false,
): boolean {
  if (!document || (!overwrite && typeof segment.nnk_k_source_ass_karaoke_tag_signature === "string")) return false;
  const eventID = segment.ass_event_ids?.ja;
  if (!eventID) return false;
  const matches = document.events.filter(event => event.id === eventID);
  if (matches.length !== 1) return false;
  segment.nnk_k_source_ass_karaoke_tag_signature = nnkKaraokeTagSignature(matches[0].text);
  return true;
}
