import type { EditDocument } from "../documents/types.ts";
import { karaokeGlyphs, karaokeMatches, normalizeWords } from "./karaoke.ts";
import { hasConflictingAssTextAlignment, hasConflictingAssTextRotation, hasPostTextAssRotation, nonUniformAssTextOverrideTags, parseAssOverrideBody, parseAssTextPosition, projectAssTextForNnk, uniformAssTextOverrides } from "./assTextProjection.ts";
import { parseAssTextOverrideTag } from "./assTextOverrides.ts";
import { NOTE_STYLES, normalizeAssAxisText } from "./assAxis.ts";
import { assTextProjectionOptionsForEvent, findUniqueAssEvent, isGeneratedAssEffect, parseAssDialogueMargin, parseAssTime, type SharedAssEvent, type SharedSubtitleDocument } from "./sharedDocument.ts";
import { captureNnkKSourceAssKaraokeTags, nnkKaraokeTagSignature } from "./nnkKSource.ts";

type AssAxisProjectionStatus = "allowed" | "needs-confirmation" | "requires-aeg" | "invalid-source";

type AssAxisProjectionIssueCode =
  | "old-ssa" | "missing-section" | "missing-format" | "missing-column" | "invalid-field" | "invalid-time" | "invalid-layer" | "invalid-margin"
  | "cross-layer-overlap" | "active-effect" | "note-style" | "inline-note" | "encoding-override"
  | "same-start" | "unsupported-line-break" | "local-formatting" | "layout-override" | "effect-tag"
  | "unknown-tag" | "language-role" | "invalid-event-identity";

interface AssAxisProjectionIssue {
  code: AssAxisProjectionIssueCode;
  status: Exclude<AssAxisProjectionStatus, "allowed">;
  message: string;
  assTag?: string;
  line?: number;
  eventID?: string;
  eventIDs?: string[];
  normalization?: "remove-note-event" | "remove-inline-notes" | "remove-encoding-override";
}

interface AssAxisProjectionReport {
  status: AssAxisProjectionStatus;
  issues: AssAxisProjectionIssue[];
}

type AssAxisProjectionEvidence = Pick<EditDocument, "subtitles" | "tracks" | "effects" | "nnk_k_source_segment_ids">
  & { sourceFormat?: string; import_role?: EditDocument["import_role"] };

type SegmentEvidence = EditDocument["subtitles"][number];

interface ScannedIssue {
  code: AssAxisProjectionIssueCode;
  status: AssAxisProjectionIssue["status"];
  message: string;
  assTag?: string;
  normalization?: AssAxisProjectionIssue["normalization"];
}

const LOCAL_TAGS = new Set(["b", "i", "u", "s", "c", "1c", "2c", "3c", "4c", "alpha", "1a", "2a", "3a", "4a", "fs", "fn", "fsc", "fscx", "fscy", "fsp", "bord", "xbord", "ybord", "shad", "xshad", "yshad", "fe", "r"]);
const EFFECT_TAGS = new Set(["k", "K", "kf", "ko", "kt", "t", "move", "clip", "iclip", "blur", "be", "p", "frx", "fry", "fax", "fay", "fad", "fade"]);

function lineForEvent(document: SharedSubtitleDocument, eventID: string): number | undefined {
  const index = document.nodes.findIndex(node => node.kind === "event" && node.eventId === eventID);
  return index >= 0 ? index + 1 : undefined;
}

function formatField(event: SharedAssEvent, name: string): boolean {
  return Array.isArray(event.format)
    && event.format.some(field => typeof field === "string" && field.trim().toLowerCase() === name);
}

function normalizedMargins(event: SharedAssEvent): number[] | null {
  const parsed = ["marginl", "marginr", "marginv"]
    .filter(name => formatField(event, name))
    .map(name => parseAssDialogueMargin(event.fields[name]?.trim() ?? ""));
  return parsed.every((value): value is number => value !== null) ? parsed : null;
}

function evidenceSegments(evidence?: AssAxisProjectionEvidence) {
  const rows: Array<{ segment: SegmentEvidence; trackID: string }> = [];
  for (const segment of evidence?.subtitles ?? []) rows.push({ segment, trackID: "default" });
  for (const track of evidence?.tracks ?? []) {
    for (const segment of track.segs) rows.push({ segment, trackID: track.id });
  }
  return rows;
}

function uniqueNnkKSourceBinding(
  eventID: string,
  sourceIDs: Set<string>,
  rows: ReturnType<typeof evidenceSegments>,
): { segment: SegmentEvidence; trackID: string } | null {
  const linked = rows.flatMap(({ segment, trackID }) => (["ja", "zh"] as const)
    .filter(lang => segment.ass_event_ids?.[lang] === eventID)
    .map(lang => ({ segment, trackID, lang })));
  if (linked.length !== 1 || linked[0].lang !== "ja") return null;
  const { segment, trackID } = linked[0];
  if (!segment.id || !sourceIDs.has(segment.id)
    || rows.filter(({ segment: candidate }) => candidate.id === segment.id).length !== 1) return null;
  return { segment, trackID };
}

function sameStartGroupAlreadyProjected(
  rows: readonly { event: SharedAssEvent; t0: number; t1: number }[],
  document: SharedSubtitleDocument,
  evidence?: AssAxisProjectionEvidence,
): boolean {
  // A direct ASS import records the user's role only after the import screen has
  // shown its same-start warning. That document field carries the completed
  // decision into the first NNK boot, before its projected Event bindings exist.
  if (evidence?.import_role) return true;
  const projected = evidenceSegments(evidence);
  return rows.every(({ event, t0, t1 }) => {
    const owners = projected.flatMap(({ segment }) => (["ja", "zh"] as const)
      .filter(side => segment.ass_event_ids?.[side] === event.id)
      .map(side => ({ segment, side })));
    if (owners.length !== 1 || findUniqueAssEvent(document, event.id) !== event) return false;
    const [{ segment, side }] = owners;
    const start = parseAssTime(event.fields.start ?? "");
    const end = parseAssTime(event.fields.end ?? "");
    const projection = projectAssTextForNnk(event.text, assTextProjectionOptionsForEvent(document, event));
    return Number.isFinite(start) && Number.isFinite(end)
      && Math.abs(start - t0) < 0.011 && Math.abs(end - t1) < 0.011
      && Math.abs(segment.t0 - t0) < 0.011 && Math.abs(segment.t1 - t1) < 0.011
      && projection.displayable && projection.editable
      && normalizeAssAxisText(projection.text) === normalizeAssAxisText(segment[side]);
  });
}

interface AssKaraokeUnit { t0: number; t1: number; text: string }

function targetsLegacyNnkKaraoke(binding: NonNullable<AssAxisProjectionEvidence["effects"]>[number], trackID: string): boolean {
  if (!binding.enabled || binding.templateId !== "karaoke-particle") return false;
  if (binding.target.scope === "all") return true;
  if (binding.target.scope === "track") return binding.target.trackId === trackID;
  return binding.target.trackId === trackID && binding.target.lang === "ja";
}

/** Parse trusted simple K blocks while allowing one uniform set of supported static style tags. */
function parseAssKaraokeUnits(event: SharedAssEvent, start: number): AssKaraokeUnit[] | null {
  const units: AssKaraokeUnit[] = [];
  let cursor = 0;
  let time = start;
  let duration: number | null = null;
  let positionCount = 0;
  let currentText = "";
  const finish = () => {
    if (duration === null || !karaokeGlyphs(currentText).length) return false;
    units.push({ t0: time, t1: time + duration, text: currentText });
    time += duration;
    duration = null;
    currentText = "";
    return true;
  };
  while (cursor < event.text.length) {
    if (event.text[cursor] === "{") {
      const close = event.text.indexOf("}", cursor + 1);
      if (close < 0) return null;
      const tags = parseAssOverrideBody(event.text.slice(cursor + 1, close));
      if (!tags) return null;
      let nextDuration: number | null = null;
      for (const tag of tags) {
        if (["kf", "ko", "k", "K"].includes(tag.name)) {
          if (nextDuration !== null || !/^\d+$/.test(tag.value)) return null;
          nextDuration = Number(tag.value) / 100;
          if (!Number.isFinite(nextDuration)) return null;
        } else if (tag.name === "pos") {
          if (!parseAssTextPosition(tag.value) || ++positionCount > 1) return null;
        } else if (!parseAssTextOverrideTag(tag.name, tag.value)) return null;
      }
      if (nextDuration !== null) {
        if (duration !== null && !finish()) return null;
        duration = nextDuration;
      }
      cursor = close + 1;
      continue;
    }
    const nextBlock = event.text.indexOf("{", cursor + 1);
    const end = nextBlock < 0 ? event.text.length : nextBlock;
    const rawText = event.text.slice(cursor, end);
    if (/\\(?:n|h)/.test(rawText)) return null;
    const projection = projectAssTextForNnk(rawText);
    if (!projection.displayable || projection.scope !== "plain") return null;
    if (duration === null && projection.text.trim()) return null;
    currentText += projection.text;
    cursor = end;
  }
  if (duration !== null && !finish()) return null;
  return units.length ? units : null;
}

function sameKaraokeGlyphs(left: string, right: string): boolean {
  return karaokeGlyphs(left).join("").replace(/\s+/gu, "")
    === karaokeGlyphs(right).join("").replace(/\s+/gu, "");
}

/**
 * Raw K tags are trusted only when the exact Event is bound to a stable NNK source segment,
 * and its K axis still matches its words/text. K data is independent from optional NNK Effects.
 * Persistent effect_ownership and filename are deliberately ignored.
 */
export function isReliableNnkKSource(
  event: SharedAssEvent,
  evidence: AssAxisProjectionEvidence | undefined,
  document: SharedSubtitleDocument,
  rows = evidenceSegments(evidence),
): boolean {
  if (!evidence || !evidence.nnk_k_source_segment_ids?.length) return false;
  if (findUniqueAssEvent(document, event.id) !== event) return false;
  const sourceIDs = new Set(evidence.nnk_k_source_segment_ids);
  const binding = uniqueNnkKSourceBinding(event.id, sourceIDs, rows);
  if (!binding) return false;
  const { segment, trackID } = binding;
  const signature = nnkKaraokeTagSignature(event.text);
  if ((segment.nnk_k_source_ass_karaoke_tag_signature !== undefined
      && segment.nnk_k_source_ass_karaoke_tag_signature !== signature)
    || (segment.nnk_k_source_ass_karaoke_tag_signature === undefined && signature !== "[]"
      && !evidence.effects?.some(binding => targetsLegacyNnkKaraoke(binding, trackID)))
    || !segment.k?.length || !Array.isArray(segment.words)
    || !segment.words.length || !karaokeMatches(segment.k, segment.ja)) return false;
  const rotationOptions = assTextProjectionOptionsForEvent(document, event);
  if (uniformAssTextOverrides(event.text, rotationOptions) === null) return false;
  const words = normalizeWords(segment.words);
  const sourceGlyphs = karaokeGlyphs(segment.ja).join("").replace(/\s+/gu, "");
  const wordGlyphs = karaokeGlyphs(words.map(word => word.text).join("")).join("").replace(/\s+/gu, "");
  const savedKaraoke = segment.k;
  const eventStart = parseAssTime(event.fields.start ?? "");
  const eventEnd = parseAssTime(event.fields.end ?? "");
  const sourceKaraoke = Number.isFinite(eventStart) ? parseAssKaraokeUnits(event, eventStart) : null;
  if (!words.length || wordGlyphs !== sourceGlyphs || !sourceKaraoke
    || sourceKaraoke.length !== savedKaraoke.length
    || sourceKaraoke.some((unit, index) => {
      const saved = savedKaraoke[index];
      return !sameKaraokeGlyphs(unit.text, saved.text)
        || Math.abs(unit.t0 - saved.t0) >= 0.011 || Math.abs(unit.t1 - saved.t1) >= 0.011;
    })
    || projectAssTextForNnk(event.text, rotationOptions).text !== segment.ja)
    return false;
  if (!Number.isFinite(eventStart) || !Number.isFinite(eventEnd)
    || Math.abs(eventStart - segment.t0) >= 0.011 || Math.abs(eventEnd - segment.t1) >= 0.011) return false;
  return true;
}

/** Record the raw-tag baseline for each uniquely bound legacy source, even if its current K is stale. */
export function captureLegacyNnkKSourceSignatures(
  evidence: AssAxisProjectionEvidence | undefined,
  document: SharedSubtitleDocument | null,
): number {
  if (!evidence || !document || !evidence.nnk_k_source_segment_ids?.length) return 0;
  const sourceIDs = new Set(evidence.nnk_k_source_segment_ids);
  const rows = evidenceSegments(evidence);
  let captured = 0;
  for (const { segment } of rows) {
    if (!segment.id || !sourceIDs.has(segment.id)
      || segment.nnk_k_source_ass_karaoke_tag_signature !== undefined) continue;
    const eventID = segment.ass_event_ids?.ja;
    const event = eventID ? findUniqueAssEvent(document, eventID) : null;
    const binding = event && uniqueNnkKSourceBinding(event.id, sourceIDs, rows);
    if (!event || !binding || binding.segment !== segment || !segment.k?.length) continue;
    const hasNoKTags = nnkKaraokeTagSignature(event.text) === "[]";
    if (!hasNoKTags && !evidence.effects?.some(effect => targetsLegacyNnkKaraoke(effect, binding.trackID))) continue;
    if (captureNnkKSourceAssKaraokeTags(segment, document)) captured++;
  }
  return captured;
}

function scanText(
  event: SharedAssEvent,
  evidence: AssAxisProjectionEvidence | undefined,
  document: SharedSubtitleDocument,
  rows: ReturnType<typeof evidenceSegments>,
): ScannedIssue[] {
  const issues: ScannedIssue[] = [];
  const raw = event.text;
  const rotationOptions = assTextProjectionOptionsForEvent(document, event);
  if (hasConflictingAssTextAlignment(raw)) {
    issues.push({ code: "layout-override", status: "requires-aeg", assTag: "an",
      message: "字幕里有互相冲突的对齐标记（\\an），NNK 无法确定整句对齐方式；请用 Aeg 打开。" });
  }
  let cursor = 0;
  let hasVisibleText = false;
  let positionCount = 0;
  while (cursor < raw.length) {
    if (raw[cursor] === "{") {
      const end = raw.indexOf("}", cursor + 1);
      if (end < 0) {
        issues.push({ code: "unknown-tag", status: "requires-aeg", message: "字幕里有一段没有结束的花括号标记，NNK 无法判断其中内容；请用 Aeg 打开。" });
        break;
      }
      const body = raw.slice(cursor + 1, end);
      if (!body.trim()) {
        issues.push({ code: "unknown-tag", status: "requires-aeg", message: "字幕里有空的花括号标记，NNK 无法判断它的用途；请用 Aeg 打开。" });
      } else if (body.includes("{")) {
        issues.push({ code: "unknown-tag", status: "requires-aeg", message: "字幕里有嵌套的花括号标记，NNK 无法判断其中内容；请用 Aeg 打开。" });
      } else if (!body.includes("\\")) {
        issues.push({ code: "inline-note", status: "needs-confirmation", message: "这条字幕中有花括号备注。继续用 NNK 会删除备注文字，保留其他字幕文字。", normalization: "remove-inline-notes" });
      } else {
        const encoding = /^\\fe-?\d+$/.test(body) && cursor === 0 && !hasVisibleText;
        if (encoding) {
          issues.push({ code: "encoding-override", status: "needs-confirmation", message: "这条字幕开头有编码标记。继续用 NNK 会删除这个标记，保留后面的字幕文字。", normalization: "remove-encoding-override" });
        } else {
          const tags = parseAssOverrideBody(body);
          if (!tags) {
            issues.push({ code: "unknown-tag", status: "requires-aeg", message: "字幕里的花括号标记包含 NNK 无法识别的内容；请用 Aeg 打开。" });
          } else {
            let hasStyleTag = false;
            for (const { name, value } of tags) {
              if (["k", "K", "kf", "ko"].includes(name) && isReliableNnkKSource(event, evidence, document, rows)) continue;
              if (parseAssTextOverrideTag(name, value)) {
                hasStyleTag = true;
                continue;
              }
              const lower = name.toLowerCase();
              if (lower === "pos") {
                if (!parseAssTextPosition(value) || ++positionCount > 1) {
                  issues.push({ code: "layout-override", status: "requires-aeg", assTag: name,
                    message: "字幕的位置标记（\\pos）无效或重复，NNK 无法安全编辑；请用 Aeg 打开。" });
                }
              } else if (lower === "an") {
                issues.push({ code: "layout-override", status: "requires-aeg", assTag: name,
                  message: `字幕的对齐标记（\\${name}）无效，NNK 无法确定整句布局；请用 Aeg 打开。` });
              } else if (EFFECT_TAGS.has(name) || EFFECT_TAGS.has(lower)) {
                issues.push({ code: "effect-tag", status: "requires-aeg", message: `字幕带有动画、卡拉 OK、绘图或特效标记（\\${name}），NNK 暂不支持；请用 Aeg 打开。` });
              } else if (LOCAL_TAGS.has(name) || LOCAL_TAGS.has(lower)) {
                issues.push({ code: "local-formatting", status: "requires-aeg", assTag: name, message: `字幕包含文字格式标记（\\${name}），当前版本的 NNK 暂不支持编辑这类标记；请用 Aeg 打开。` });
              } else {
                issues.push({ code: "unknown-tag", status: "requires-aeg", message: `字幕有 NNK 无法识别的标记（\\${name}）；请用 Aeg 打开。` });
              }
            }
            if (hasStyleTag) {
              const nonUniformTags = new Set(nonUniformAssTextOverrideTags(raw, rotationOptions));
              for (const { name, value } of tags) {
                const tag = parseAssTextOverrideTag(name, value);
                if (!tag || tag.field === "angle" || !nonUniformTags.has(tag.name)) continue;
                issues.push({ code: "local-formatting", status: "requires-aeg", assTag: tag.name,
                  message: `字幕包含文字格式标记（\\${tag.name}），当前版本的 NNK 暂不支持编辑这类标记；请用 Aeg 打开。` });
              }
            }
          }
        }
      }
      cursor = end + 1;
      continue;
    }
    if (raw[cursor] === "\\") {
      const escape = raw[cursor + 1];
      if (escape === "N") { cursor += 2; continue; }
      if (escape === "n" || escape === "h") {
        issues.push({ code: "unsupported-line-break", status: "requires-aeg", message: escape === "n" ? "字幕里有小写 \\n 换行标记，NNK 暂不支持；请用 Aeg 打开。" : "字幕里有硬空格标记 \\h，NNK 暂不支持；请用 Aeg 打开。" });
        cursor += 2;
        hasVisibleText = true;
        continue;
      }
      issues.push({ code: "unknown-tag", status: "requires-aeg", message: "字幕中有 NNK 无法识别的 ASS 标记；请用 Aeg 打开。" });
    }
    if (!/\s/.test(raw[cursor])) hasVisibleText = true;
    cursor++;
  }
  if (hasPostTextAssRotation(raw)) {
    issues.push({ code: "local-formatting", status: "requires-aeg", assTag: "frz",
      message: "NNK 只支持首个可见字符或硬换行 \\N 前的整句静态 Z 旋转；正文或硬换行后的标签请用 Aeg 打开。" });
  } else if (hasConflictingAssTextRotation(raw, rotationOptions)) {
    issues.push({ code: "local-formatting", status: "requires-aeg", assTag: "frz",
      message: "字幕在可见文字中使用了不同的有效 Z 轴旋转值；NNK 只支持整句统一的静态旋转，请用 Aeg 打开。" });
  }
  return issues;
}

function rawSections(document: SharedSubtitleDocument): { sections: Set<string>; eventFormats: string[][]; scriptTypes: string[] } {
  const sections = new Set<string>();
  const eventFormats: string[][] = [];
  const scriptTypes: string[] = [];
  let section = "";
  for (const node of document.nodes) {
    if (node.kind !== "raw") continue;
    const heading = /^\s*\[([^\]]+)]\s*$/.exec(node.text);
    if (heading) {
      section = heading[1].trim().toLowerCase();
      sections.add(section);
      continue;
    }
    const type = /^\s*scripttype\s*:\s*(.*?)\s*$/i.exec(node.text);
    if (section === "script info" && type) scriptTypes.push(type[1]);
    const format = /^\s*format\s*:\s*(.*)$/i.exec(node.text);
    if (section === "events" && format) eventFormats.push(format[1].split(",").map(field => field.trim().toLowerCase()).filter(Boolean));
  }
  return { sections, eventFormats, scriptTypes };
}

function assessAssAxisProjection(
  document: SharedSubtitleDocument,
  evidence?: AssAxisProjectionEvidence,
): AssAxisProjectionReport {
  const issues: AssAxisProjectionIssue[] = [];
  const sourceFormat = evidence?.sourceFormat ?? document.sourceFormat;
  const raw = rawSections(document);
  const add = (issue: AssAxisProjectionIssue) => issues.push(issue);
  if (sourceFormat?.toLowerCase() === "ssa" || raw.scriptTypes.some(type => /^v4\.00$/i.test(type))
    || raw.sections.has("v4 styles")) {
    add({ code: "old-ssa", status: "invalid-source", message: "这是旧版 SSA 格式，NNK 无法直接打开；可用 Aeg 打开后另存为 ASS，再导入。" });
  }
  if (!raw.sections.has("events"))
    add({ code: "missing-section", status: "invalid-source", message: "文件中找不到字幕内容区（[Events]），NNK 无法读取字幕。" });
  const format = raw.eventFormats.at(-1);
  if (!format?.length) add({ code: "missing-format", status: "invalid-source", message: "文件没有说明字幕各列的含义，NNK 无法安全读取。" });
  else for (const required of ["start", "end", "style", "text"]) {
    if (!format.includes(required)) add({ code: "missing-column", status: "invalid-source", message: `字幕格式说明缺少 ${required} 列，NNK 无法完整读取。` });
  }

  const active: Array<{ event: SharedAssEvent; line?: number; t0: number; t1: number; layer: number }> = [];
  const reliableRows = evidenceSegments(evidence);
  for (const event of document.events) {
    if (event.kind !== "Dialogue") continue;
    const line = lineForEvent(document, event.id);
    if (findUniqueAssEvent(document, event.id) !== event) {
      add({ code: "invalid-event-identity", status: "invalid-source", message: "文件中有重复或无法区分的字幕行，NNK 无法保证正确保存。", line, eventID: event.id });
      continue;
    }
    if (!Array.isArray(event.format) || event.format.some(field => typeof field !== "string")
      || !event.fields || typeof event.fields !== "object"
      || Object.values(event.fields).some(value => typeof value !== "string")
      || typeof event.text !== "string") {
      add({ code: "invalid-field", status: "invalid-source", message: "这条字幕含有无法读取的 ASS 字段，NNK 无法安全编辑。", line, eventID: event.id });
      continue;
    }
    const noteStyle = NOTE_STYLES.has((event.fields.style ?? "").trim().toLowerCase());
    if (noteStyle) {
      add({ code: "note-style", status: "needs-confirmation", message: `这条字幕使用了备注样式「${event.fields.style}」。继续用 NNK 会删除整条字幕。`, line, eventID: event.id, normalization: "remove-note-event" });
      continue;
    }
    if (!["start", "end", "style", "text"].every(field => formatField(event, field))) {
      add({ code: "missing-column", status: "invalid-source", message: "这条字幕缺少开始或结束时间、样式或正文，NNK 无法完整读取。", line, eventID: event.id });
      continue;
    }
    const t0 = parseAssTime(event.fields.start ?? "");
    const t1 = parseAssTime(event.fields.end ?? "");
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) {
      add({ code: "invalid-time", status: "invalid-source", message: "这条字幕的开始或结束时间无法识别。", line, eventID: event.id });
      continue;
    }
    const rawLayer = event.fields.layer?.trim() || "0";
    const layer = Number(rawLayer);
    if (!Number.isInteger(layer)) {
      add({ code: "invalid-layer", status: "invalid-source", message: "这条字幕的显示层级无效，NNK 无法判断它与其他字幕的显示顺序。", line, eventID: event.id });
      continue;
    }
    active.push({ event, line, t0, t1, layer });

    const effect = event.fields.effect?.trim();
    if (effect) add({ code: "active-effect", status: "requires-aeg", message: `这条字幕带有特效（${effect}），NNK 无法保留；请用 Aeg 打开。`, line, eventID: event.id });

    const margins = normalizedMargins(event);
    if (margins === null) add({ code: "invalid-margin", status: "invalid-source", message: "这条字幕的显示边距无效，NNK 无法正确显示。", line, eventID: event.id });

    for (const scanned of scanText(event, evidence, document, reliableRows))
      add({ ...scanned, line, eventID: event.id });
  }

  const byStart = new Map<number, typeof active>();
  for (const item of active) {
    const rows = byStart.get(item.t0) ?? [];
    rows.push(item);
    byStart.set(item.t0, rows);
  }
  for (const rows of byStart.values()) if (rows.length > 1 && !sameStartGroupAlreadyProjected(rows, document, evidence)) {
    add({ code: "same-start", status: "needs-confirmation", message: `有 ${rows.length} 条字幕同时开始播放。继续后，NNK 会按文件中的先后顺序排列。`, line: rows[0].line, eventIDs: rows.map(row => row.event.id) });
  }

  for (let left = 0; left < active.length; left++) for (let right = left + 1; right < active.length; right++) {
    const a = active[left], b = active[right];
    if (a.layer !== b.layer && Math.max(a.t0, b.t0) < Math.min(a.t1, b.t1)) {
      add({ code: "cross-layer-overlap", status: "requires-aeg", message: "这条字幕与另一条字幕同时播放，且显示层级不同。NNK 暂不支持这种显示方式；请用 Aeg 打开。", line: b.line, eventIDs: [a.event.id, b.event.id] });
    }
  }

  if (!evidence?.import_role) {
    const visible = active.filter(({ event }) => !NOTE_STYLES.has((event.fields.style ?? "").trim().toLowerCase())
      && !isGeneratedAssEffect(event.fields.effect)
      && !!event.text.replace(/\{[^}]*\}/g, "").replace(/\\N/g, "\n").trim());
    const unresolved = visible.filter(({ event }) => {
      if (findUniqueAssEvent(document, event.id) !== event)
        return true;
      const bindings = reliableRows.flatMap(({ segment }) => (["ja", "zh"] as const)
        .filter(lang => segment.ass_event_ids?.[lang] === event.id)
        .map(lang => ({ segment, lang })));
      if (bindings.length !== 1) return true;
      const [{ segment, lang }] = bindings;
      const start = parseAssTime(event.fields.start ?? "");
      const end = parseAssTime(event.fields.end ?? "");
      const projection = projectAssTextForNnk(event.text, assTextProjectionOptionsForEvent(document, event));
      return !segment.id || !Number.isFinite(start) || !Number.isFinite(end)
        || Math.abs(start - segment.t0) >= 0.011 || Math.abs(end - segment.t1) >= 0.011
        || !projection.displayable || !projection.editable
        || normalizeAssAxisText(projection.text) !== normalizeAssAxisText(segment[lang]);
    });
    if (unresolved.length) {
      add({ code: "language-role", status: "needs-confirmation", message: "请告诉 NNK 这份字幕属于原文还是译文；NNK 不会根据字幕内容猜测。", line: unresolved[0].line, eventIDs: unresolved.map(row => row.event.id) });
    }
  }

  const status: AssAxisProjectionStatus = issues.some(issue => issue.status === "invalid-source") ? "invalid-source"
    : issues.some(issue => issue.status === "requires-aeg") ? "requires-aeg"
      : issues.some(issue => issue.status === "needs-confirmation") ? "needs-confirmation" : "allowed";
  return { status, issues };
}

/**
 * Aeg-only lossless import routing: once the user has selected Aeg, keep complete
 * ASS documents out of the text-axis/task projection when that projection would
 * discard information. This private assessment does not gate native NNK import or open.
 */
export function requiresLosslessAegImport(document: SharedSubtitleDocument): boolean {
  const report = assessAssAxisProjection(document);
  return report.status === "requires-aeg" || report.status === "invalid-source";
}
