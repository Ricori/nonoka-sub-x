import { documents } from "../bridge/documents.ts";
import { prepareAegDirectAssImport } from "../aeg-editor/aegDocumentFormat.ts";
import type { AxisSource } from "../components/AssImportDialog.tsx";
import { startProviderTask } from "../home/pipelineController.ts";
import { taskAxisForRequest } from "../subtitles/assAxis.ts";
import type { TaskAxis, TaskRequest, TaskSnapshot, ExecutionProvider } from "../providers/types.ts";
import type { EditorMode } from "../editor/mode.ts";

export function prepareWorkbenchTask(request: TaskRequest, axis: TaskAxis | null, aeg?: AxisSource["aeg"]) {
  if (!aeg || !axis) return { request, axis };
  if (axis.kind === "empty" && axis.ass)
    return { request, axis: { ...axis, aeg_source: true } satisfies TaskAxis };
  if (axis.kind !== "ja") return { request, axis };
  const sourceRows = aeg.axis.forKind("ja").rows;
  const complete = prepareAegDirectAssImport(aeg.document, sourceRows);
  return {
    request: { ...request, axis: taskAxisForRequest({ ...axis, rows: sourceRows }, { nativeAssEventOrder: true }) },
    axis: {
      kind: axis.kind, filename: axis.filename, rows: complete.rows,
      aeg_source: true, aeg_import: true, source_styles: complete.styles, aeg_document: complete.aegDocument,
    } satisfies TaskAxis,
  };
}

/** Store the local projection input, then start the provider through the production task route. */
export async function startTranscriptionTask(
  provider: ExecutionProvider,
  request: TaskRequest,
  videoID: string,
  axis: TaskAxis | null,
  reportStartFailure?: (provider: string, code: string) => void,
  submittedEditorMode: EditorMode = "nnk",
): Promise<TaskSnapshot> {
  const projectionPolicy = submittedEditorMode === "aeg"
    ? await documents.replacementTaskPolicy(videoID, { preserveUserState: false })
    : undefined;
  const cloud = request.provider === "cloud";
  if (axis || projectionPolicy || cloud) await documents.setAxis(videoID, axis, projectionPolicy);
  else await documents.setAxis(videoID, null).catch(() => undefined);
  return startProviderTask(provider, request, reportStartFailure, cloud ? { bindDocumentAxis: true } : undefined);
}
