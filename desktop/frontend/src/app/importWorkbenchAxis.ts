import { prepareAegDirectAssImport } from "../aeg-editor/aegDocumentFormat.ts";
import { documents } from "../bridge/documents.ts";
import type { MediaEntry } from "../bridge/library.ts";
import { sourceAxis, type AxisSource } from "../components/AssImportDialog.tsx";
import type { EditorMode } from "../editor/mode.ts";
import type { AssOpenPlan } from "../subtitles/ass/opened.ts";

export async function importWorkbenchAxis(media: MediaEntry, source: AxisSource, mode: EditorMode, opened?: AssOpenPlan) {
  const target = {
    videoID: media.id,
    title: media.title,
    sourcePath: media.sourcePath,
    fingerprint: media.fingerprint,
    duration: media.duration,
  };
  const axis = sourceAxis(source);
  if (mode === "aeg" && source.aeg) {
    const { document, axis: aegAxis, completeOnly } = source.aeg;
    const complete = prepareAegDirectAssImport(document, aegAxis.forKind(axis.kind).rows, completeOnly);
    const importRole = axis.kind === "zh" ? "translation" : axis.kind === "ja" ? "original" : undefined;
    const saved = await documents.importAxis({
      ...target, axis: { ...axis, rows: complete.rows, import_role: importRole }, aegDocument: complete.aegDocument,
      styles: complete.styles, preserveUserState: false,
    });
    return { document: saved, count: complete.rows.length };
  }
  if (opened) {
    const document = await documents.importAss({ ...target, ass: opened.ass, document: opened.document });
    return { document, count: opened.imported.stats.editable };
  }
  return { document: await documents.importAxis({ ...target, axis }), count: axis.rows.length };
}
