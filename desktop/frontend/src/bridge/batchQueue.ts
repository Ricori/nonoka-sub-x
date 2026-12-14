import { Service as BatchQueueService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/batchqueue/index.js";

/** The batch page's queue, kept in its own batch-queue.json. */
export const desktopBatchQueue = {
  get: BatchQueueService.Get,
  save: BatchQueueService.Save,
};
