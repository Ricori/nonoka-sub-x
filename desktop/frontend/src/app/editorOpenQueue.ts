/** Serialize current-draft editor opens and coalesce repeated requests per media item. */
export function createEditorOpenQueue(open: (mediaID: string) => Promise<void>) {
  let tail: Promise<void> = Promise.resolve();
  const pending = new Map<string, Promise<void>>();

  return (mediaID: string): Promise<void> => {
    const existing = pending.get(mediaID);
    if (existing) return existing;

    const request = tail.then(() => open(mediaID));
    pending.set(mediaID, request);
    tail = request.then(() => undefined, () => undefined);
    const clear = () => {
      if (pending.get(mediaID) === request) pending.delete(mediaID);
    };
    void request.then(clear, clear);
    return request;
  };
}

/** Keep the opening request pending until Wails confirms the matching editor is ready. */
export function openEditorAndWaitForReady(
  open: () => Promise<void>,
  subscribe: (ready: () => void, closed: (error?: unknown) => void) => () => void,
  timeoutMs = 30_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};
    const timer = setTimeout(() => finish(new Error("编辑器窗口未能就绪，请稍后重试。")), timeoutMs);
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      if (error !== undefined) reject(error);
      else resolve();
    };
    try {
      unsubscribe = subscribe(() => finish(), error => finish(error));
      if (settled) unsubscribe();
      void Promise.resolve(open()).catch(finish);
    } catch (error) {
      finish(error);
    }
  });
}
