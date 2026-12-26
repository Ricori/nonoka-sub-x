import type { EditDocument } from "../../documents/types.ts";
import { desktopWindows } from "../../bridge/windows.ts";
import { documents } from "../../bridge/documents.ts";
import { normalizeEffectBindings } from "../../subtitles/effects.ts";
import { migrateLegacyFadeBindings } from "./legacyEffects.ts";
import { originalSourceEventIDsForRole } from "../../subtitles/outputPolicy.ts";
import { parseAegSourceReference } from "../aegSourceReference.ts";
import { buildAegSharedDocument, commonStylesForAegDocument } from "../aegDocumentFormat.ts";
import type { Seg, Track, TrackMeta } from "../types.ts";
import { beginDocumentLoad, isCurrentEditorSession, setLoadedDocument } from "../session.ts";
import { bumpDoc, docStore } from "../store/docStore.ts";
import { markBackupDraft, resetSaveSession, setLoadedState } from "../store/saveStore.ts";
import { selStore } from "../store/selectionStore.ts";
import { modalStore, toast } from "../store/uiStore.ts";
import { playStore } from "../store/playStore.ts";
import { setDuration, viewStore } from "../store/viewStore.ts";
import { videoStore } from "../store/videoStore.ts";
import { resetHistory } from "./history.ts";
import { setupVideo, showVideoFallback } from "./videoSource.ts";
import { markSubtitlePreviewBootReady } from "./subtitlePreviewStartup.ts";
import { refreshFontMetrics, syncSubs } from "./subtitles.ts";

function mapSegment(value: Seg): Seg {
  const segment = structuredClone(value);
  const reference = parseAegSourceReference(segment.aeg_source_reference);
  if (reference) segment.aeg_source_reference = reference;
  else delete segment.aeg_source_reference;
  return segment;
}

function mapLane(value: TrackMeta["ja"] | undefined, fallbackStyle: string): TrackMeta["ja"] {
  return {
    ...(value ?? {}),
    hidden: !!value?.hidden,
    style: value?.style === undefined ? fallbackStyle : value.style,
    ...(value?.output === undefined ? {} : { output: value.output }),
  };
}

function mapTrack(value: Track, index: number): Track {
  const height = (input: number) => Number.isFinite(Number(input)) ? Math.max(12, Math.min(120, Number(input))) : 30;
  return {
    ...structuredClone(value),
    id: value.id || `aeg-track-${index + 1}`,
    name: value.name || `轨道 ${index + 1}`,
    ja: mapLane(value.ja, "JP"),
    zh: mapLane(value.zh, "CN"),
    hja: height(value.hja),
    hzh: height(value.hzh),
    segs: (value.segs ?? []).map(mapSegment),
  };
}

export function documentState(data: EditDocument, mediaID: string, sourceAss?: string) {
  const segs = (data.subtitles ?? []).map(mapSegment);
  const tracks = (data.tracks ?? []).map(mapTrack);
  const savedMeta = data.track_meta;
  const trackMeta: TrackMeta = {
    ...(savedMeta ?? {}),
    name: savedMeta?.name || "默认轨",
    ja: mapLane(savedMeta?.ja, "JP"),
    zh: mapLane(savedMeta?.zh, "CN"),
  };
  const effects = migrateLegacyFadeBindings(normalizeEffectBindings(data.effects), { trackMeta, tracks });
  const sharedInput = { ...data, subtitles: segs, tracks, track_meta: trackMeta };
  const assDocument = buildAegSharedDocument(sharedInput, sourceAss).document;
  return {
    rev: data.rev,
    title: data.title || mediaID,
    videoFp: data.fp ?? null,
    segs,
    tracks,
    trackMeta,
    effects,
    assDocument,
    legacyOriginalOutputEnabled: data.original_output_enabled,
    originalSourceEventIDs: originalSourceEventIDsForRole(data.import_role,
      data.edit_baseline?.ass_document?.events, assDocument?.events),
    styles: typeof data.styles === "string" ? data.styles : commonStylesForAegDocument(assDocument),
  };
}

export async function runAegBootSequence(onError: (error: unknown) => void, signal?: AbortSignal) {
  const identity = beginDocumentLoad();
  resetHistory();
  resetSaveSession();
  selStore.set({ curTrack: -1, sel: -1, selSet: new Set(), preview: null });
  playStore.set({ t: 0, playing: false, rate: 1, source: "media" });
  viewStore.set({ duration: 60, t0: 0, t1: 60, pps: 46, blkWin: null });
  modalStore.set({ bootDone: false, closeOpen: false, styleManagerOpen: false, aegShortcutOpen: false });
  videoStore.set({ src: "", audioOnly: false, fallbackOpen: false, collapsed: false, retrieving: false, retrievePct: "",
    transcoding: false, transcodePct: "", canTranscode: false, fbMsg: "", warn: "", usePath: null, badge: null, subBusy: null });
  void setupVideo();

  try {
    const [readOutcome, peaks] = await Promise.all([
      documents.readSaved(identity.documentID, signal),
      documents.peaks(identity.mediaID),
    ]);
    if (!isCurrentEditorSession(identity) || signal?.aborted) return;
    if (readOutcome.kind === "cancelled") return;
    if (readOutcome.kind === "failed") throw readOutcome.error;

    const draft = typeof window !== "undefined" && window.location?.hash === "#backup"
      ? await desktopWindows.takeAegDraft(identity.mediaID) as typeof readOutcome.document | null : null;
    if (!isCurrentEditorSession(identity) || signal?.aborted) return;
    if (draft) window.history.replaceState(null, "", window.location.search);
    const data = structuredClone(draft ?? readOutcome.document);
    const sourceAss = data.ass_import && !data.aeg_document && !data.ass_document
      ? (await documents.assSource(data.video_id, data.ass_import.sha)).text
      : undefined;
    if (!isCurrentEditorSession(identity) || signal?.aborted) return;
    const state = documentState(data, identity.mediaID, sourceAss);
    docStore.set({ ...state, peaks });
    if (!setLoadedDocument(data, true, identity)) return;
    const loadedState = docStore.get();
    const lastSubtitleTime = [...loadedState.segs, ...loadedState.tracks.flatMap(track => track.segs)]
      .reduce((latest, segment) => Math.max(latest, segment.t1), 0);
    setDuration(peaks?.duration || (lastSubtitleTime ? lastSubtitleTime + 2 : 60));
    setLoadedState();
    if (draft) {
      const current = readOutcome.document;
      const currentSource = current.ass_import?.sha === data.ass_import?.sha ? sourceAss : undefined;
      markBackupDraft(current, draft, () => documentState(structuredClone(current), identity.mediaID, currentSource));
    }
    bumpDoc();
    modalStore.set({ bootDone: true });
    markSubtitlePreviewBootReady();
    syncSubs();
    void refreshFontMetrics();
  } catch (error) {
    if (!isCurrentEditorSession(identity)) return;
    toast("打开字幕失败：" + (error instanceof Error ? error.message : String(error)), true);
    showVideoFallback(false);
    onError(error);
  }
}
