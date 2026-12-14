import { Service as CloudService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/cloud/index.js";
import { Service as TaskHistoryService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/taskhistory/index.js";

export interface TaskFilesCleared {
  removed: number;
  freed: number;
  failed: number;
}

/** Processing history lives in its own task-history.json, separate from the
    user settings in preferences.json. */
export const desktopTaskHistory = {
  get: TaskHistoryService.Get,
  save: TaskHistoryService.Save,
  /** Delete the files of every ended task, local and cloud, except those in `keep`. */
  clearFiles: (keep: string[]) => CloudService.ClearTaskFiles(keep) as Promise<unknown> as Promise<TaskFilesCleared>,
};
