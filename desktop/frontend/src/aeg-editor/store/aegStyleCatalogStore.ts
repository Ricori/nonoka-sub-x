import { desktopPreferences } from "../../bridge/preferences.ts";
import { createStore } from "../../common/createStore.ts";
import { createAegStyleDefinition } from "../aegStyleManager.ts";
import { exportAssDocument, importAssDocument } from "../../subtitles/sharedDocument.ts";

export interface AegStyleCatalogState {
  /** Current in-memory catalogs, including Style Editor Apply operations not yet saved. */
  catalogs: Record<string, string>;
  /** Last catalog map committed to preferences. A catalog switch reloads from this snapshot. */
  savedCatalogs: Record<string, string>;
  selected: string;
  loaded: boolean;
}

export const aegStyleCatalogStore = createStore<AegStyleCatalogState>({
  catalogs: {}, savedCatalogs: {}, selected: "", loaded: false,
});

let loading: Promise<AegStyleCatalogState> | null = null;
let catalogSaveQueue: Promise<void> = Promise.resolve();

export function loadAegStyleCatalogs(): Promise<AegStyleCatalogState> {
  if (loading) return loading;
  const pending = (async () => {
    const preferences = await desktopPreferences.get();
    let catalogs: Record<string, string> = Object.fromEntries(
      Object.entries(preferences.aegStyleCatalogs ?? {}).filter((entry): entry is [string, string] =>
        typeof entry[1] === "string"),
    );
    if (!Object.keys(catalogs).length) {
      catalogs = { Default: exportAssDocument(createAegStyleDefinition(importAssDocument(""))) };
    }
    const defaultCatalog = Object.keys(catalogs).sort()[0] ?? "Default";
    const selected = preferences.aegStyleCatalog && Object.hasOwn(catalogs, preferences.aegStyleCatalog)
      ? preferences.aegStyleCatalog
      : Object.hasOwn(catalogs, "Default") ? "Default" : defaultCatalog;
    const changed = !preferences.aegStyleCatalogs || !Object.keys(preferences.aegStyleCatalogs).length
      || preferences.aegStyleCatalog !== selected;
    if (changed) await desktopPreferences.save({ aegStyleCatalogs: catalogs, aegStyleCatalog: selected });
    const state = { catalogs, savedCatalogs: { ...catalogs }, selected, loaded: true };
    aegStyleCatalogStore.set(state);
    return state;
  })();
  const result = pending.finally(() => { loading = null; });
  loading = result;
  return result;
}

/** Style Editor Apply mutates the live Store without committing catalog preferences. */
export function applyAegStyleCatalogInMemory(name: string, ass: string) {
  const state = aegStyleCatalogStore.get();
  if (!Object.hasOwn(state.catalogs, name)) throw new Error(`找不到样式仓库「${name}」`);
  aegStyleCatalogStore.set({ ...state, catalogs: { ...state.catalogs, [name]: ass } });
}

/** Native OnChangeCatalog reloads the selected catalog from disk, discarding uncommitted Apply state. */
export function reloadAegStyleCatalogFromSaved(name: string): Record<string, string> {
  const state = aegStyleCatalogStore.get();
  if (!Object.hasOwn(state.savedCatalogs, name)) throw new Error(`找不到样式仓库「${name}」`);
  const catalogs = { ...state.savedCatalogs };
  aegStyleCatalogStore.set({ ...state, catalogs, selected: name });
  return catalogs;
}

export async function saveAegStyleCatalogs(catalogs: Record<string, string>, selected: string) {
  const snapshot = { ...catalogs };
  if (!Object.hasOwn(snapshot, selected)) throw new Error(`找不到样式仓库「${selected}」`);
  const save = catalogSaveQueue.then(async () => {
    await desktopPreferences.save({ aegStyleCatalogs: snapshot, aegStyleCatalog: selected });
    const persistedCatalogs = { ...snapshot };
    const state = { catalogs: persistedCatalogs, savedCatalogs: { ...persistedCatalogs }, selected, loaded: true };
    aegStyleCatalogStore.set(state);
    return state;
  });
  catalogSaveQueue = save.then(() => undefined, () => undefined);
  return save;
}

export function waitForAegStyleCatalogSaves(): Promise<void> {
  return catalogSaveQueue;
}

/** Persist a document-derived catalog selection without committing live, possibly cancelled edits. */
export async function persistAegStyleCatalogSelection(selected: string) {
  const save = catalogSaveQueue.then(async () => {
    const catalogs = { ...aegStyleCatalogStore.get().savedCatalogs };
    if (!Object.hasOwn(catalogs, selected)) throw new Error(`找不到样式仓库「${selected}」`);
    await desktopPreferences.save({ aegStyleCatalogs: catalogs, aegStyleCatalog: selected });
    const state = { catalogs, savedCatalogs: { ...catalogs }, selected, loaded: true };
    aegStyleCatalogStore.set(state);
    return state;
  });
  catalogSaveQueue = save.then(() => undefined, () => undefined);
  return save;
}
