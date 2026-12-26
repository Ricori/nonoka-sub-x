import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { mediaLibrary, type AudioSpectrumResult, type AudioWaveformResult } from "../../bridge/library.ts";
import { chooseAegAudioClipDestination, saveAegAudioClip } from "../../bridge/aegAudio.ts";
import { aegAudioVisiblePlayhead, aegAudioVisualStateAt, buildAegAudioRenderPlan } from "../lib/aegAudioLayers.ts";
import {
  aegVerticalGain,
} from "../../audio/aegAudioRendering.ts";
import { createAegAudioSpectrumBuffer } from "../lib/aegAudioSpectrumBuffer.ts";
import { formatAegAudioOutputGainPercent, setAegAudioOutputVolume } from "../lib/aegAudioOutput.ts";
import { playAegAudioFixedRange, registerAegAudioPlaybackBoundaryHandler, seek, seekAegAudioCompletion,
  setPlaying, updateAegAudioFixedPlaybackEnd } from "../lib/playback.ts";
import { aegPresentedVideoFrameStore, aegVideoFrameTimesStore, getAegVideoFrameTimes, video } from "../lib/media.ts";
import { aegVideoFrameTimingAtIndex } from "../aegVideoTransport.ts";
import { editorSession } from "../session.ts";
import { videoStore } from "../store/videoStore.ts";
import { playStore } from "../store/playStore.ts";
import { docStore } from "../store/docStore.ts";
import { viewStore } from "../store/viewStore.ts";
import { aegAudioOptionsStore, setAegAudioOptions } from "../aegAudioOptions.ts";
import { shallowEqual } from "../../common/createStore.ts";
import {
  AEG_COMMANDS, aegCommandContextItems, aegCommandShortcutHint, aegCommandState, aegCommandStore, executeAegCommand, registerAegCommandHandler,
  type AegCommandID,
} from "../aegCommands.ts";
import { registerAegAudioClipCommand } from "../aegAudioClip.ts";
import { aegShortcutStore } from "../aegShortcuts.ts";
import {
  aegAudioPlaybackCommandHandlers, aegAudioSelectionPreviewRanges,
  clipAegAudioPlaybackRange, createAegAudioPlaybackController,
  type AegAudioPlaybackRange,
} from "../aegAudioPlayback.ts";
import { adjustAegDialogueTiming, adjustAegKaraokeTiming } from "../aegAudioFineTiming.ts";
import {
  aegKaraokeStripGlyphs, createAegKaraokeDraft, insertAegKaraokeEmptySyllable,
  mergeAegKaraokeSyllable, moveAegKaraokeBoundary, serializeAegKaraokeDraft,
  setAegKaraokeLineTimes, setAegKaraokeTagType, splitAegKaraokeSyllable,
  type AegKaraokeDraft,
} from "../aegKaraoke.ts";
import { drawAegSpectrum, drawAegWaveform } from "../../audio/aegAudioRendering.ts";
import {
  aegAudioSnapDistanceSeconds, aegAudioWheelPixels, aegAudioWheelZoomTransition,
  aegHorizontalZoomFactor, aegHorizontalZoomSliderValue,
  aegHorizontalZoomSliderAfterSteps,
  aegAudioPointerGuideFraction, aegAudioZoomAnchorFraction, applyAegAudioDraft, applyAegAudioLead, beginAegAudioPointerGesture,
  aegAudioEventsInRange, cancelAegAudioDraft, createAegAudioWorkspace, formatAegAssTime,
  hasAegAudioDraftChanges, hitAegAudioBoundary, moveAegAudioPointerGesture, moveAegAudioWorkspace, pinAegAudioViewport,
  clipAegAudioViewRange, isAegAudioDragMarkerOutsideViewport, resolveAegAudioViewport, revealAegAudioDragMarker,
  scrollAegAudioRangeInView, reconcileAegAudioLeadSyncOptIn,
  scrollAegAudioViewportTo, timeRulerTicks, zoomAegAudioViewport,
  type AegAudioPointerDrag,
  type AegAudioSnapTargetProvider,
  parseAegAssTime, prepareAegAudioDraftCommit, rebaseAegAudioActiveDraftIfUnchanged, scrollAegAudioToActiveLine, setAegAudioActiveLine, setAegAudioEditingRange,
  type AegAudioWorkspace,
} from "../aegWorkspace.ts";
import type { SharedAssEvent, SharedSubtitleDocument } from "../../subtitles/sharedDocument.ts";
import { showCtx, toast } from "../store/uiStore.ts";

const spectrumFFTSize = 1024;
const audioRulerHeight = 21;

type AegAudioIconName = "prev" | "next" | "selection" | "line" | "to-end" | "preview-before" | "preview-after" | "preview-begin" | "preview-end"
  | "stop" | "lead-in" | "lead-out" | "commit" | "locate" | "spectrum" | "karaoke" | "close" | "zoom-x" | "zoom-y" | "speaker"
  | "auto-check" | "next-auto" | "scroll-auto";

const audioToolbarOverflowCommands: (AegCommandID | "-")[] = [
  "audio/play/selection/before", "audio/play/selection/after", "audio/play/selection/begin",
  "audio/play/selection/end", "audio/play/to_end",
];
const audioToolbarOverflowAutoOptions: (AegCommandID | "-")[] = [
  "-", "audio/opt/autocommit", "audio/opt/autonext", "audio/opt/autoscroll",
];

function AegAudioIcon({ name, className }: { name: AegAudioIconName; className?: string }) {
  return <svg className={className ? `aeg-audio-icon ${className}` : "aeg-audio-icon"} viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === "prev" && <><path d="M4 5v10" /><path d="M15 4v12L6 10z" fill="currentColor" stroke="none" /></>}
    {name === "next" && <><path d="M16 5v10" /><path d="M5 4v12l9-6z" fill="currentColor" stroke="none" /></>}
    {name === "selection" && <><path d="M5 4H2v12h3m10-12h3v12h-3" /><path d="M7 5v10l7-5z" fill="currentColor" stroke="none" /></>}
    {name === "line" && <><path d="M3 4v12m14-12v12" /><path d="M7 4v12l8-6z" fill="currentColor" stroke="none" /></>}
    {name === "to-end" && <><path d="M2 5v10l7-5zm6 0v10l7-5z" fill="currentColor" stroke="none" /><path d="M17 5v10" /></>}
    {name === "preview-before" && <><path d="M19 4h-3v12h3M4 8v4" /><path d="M6 5v10l7-5z" fill="currentColor" stroke="none" /></>}
    {name === "preview-after" && <><path d="M2 4h3v12H2M16 8v4" /><path d="M7 5v10l7-5z" fill="currentColor" stroke="none" /></>}
    {name === "preview-begin" && <><path d="M5 4H2v12h3m11-8v4" /><path d="M6 5v10l8-5z" fill="currentColor" stroke="none" /></>}
    {name === "preview-end" && <><path d="M15 4h3v12h-3M4 8v4" /><path d="M7 5v10l8-5z" fill="currentColor" stroke="none" /></>}
    {name === "stop" && <rect x="5" y="5" width="10" height="10" rx="1.5" fill="currentColor" stroke="none" />}
    {name === "lead-in" && <><path d="M15 4h-3v12h3M3 10h6m-3-3-3 3 3 3" /></>}
    {name === "lead-out" && <><path d="M5 4h3v12H5m6-6h6m-3-3 3 3-3 3" /></>}
    {name === "commit" && <path d="m4 10 4 4 8-8" />}
    {name === "locate" && <><circle cx="10" cy="10" r="5" /><path d="M10 2v3m0 10v3M2 10h3m10 0h3" /></>}
    {name === "spectrum" && <path d="M2.5 16h15M4 13v-3m3 3V6m3 7V4m3 9V8m3 5v-2" />}
    {name === "auto-check" && <path d="M15.5 7A6 6 0 1 0 16 12M15.5 3.7V7h-3.3m-5 3 2 2 3-3" />}
    {name === "next-auto" && <path d="m14 5 3 3-3 3M5 14H3V8h14m-8 6h5" />}
    {name === "scroll-auto" && <path d="M3 6h14M3 14h14m-7-6 3 2-3 2m-3-2h6" />}
    {name === "zoom-x" && <path d="M3 10h14M6 7l-3 3 3 3m8-6 3 3-3 3" />}
    {name === "zoom-y" && <path d="M10 3v14M7 6l3-3 3 3m-6 8 3 3 3-3" />}
    {name === "speaker" && <><path d="M3 8h3l4-3v10l-4-3H3z" /><path d="M13 7a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10" /></>}
    {name === "karaoke" && <><rect x="5" y="2.5" width="5" height="9" rx="2.5" /><path d="M3 8.5v1a4.5 4.5 0 0 0 9 0M7.5 14v3m-2.5 0h5m4-7V4l3-1v5.5l-3 1" /></>}
    {name === "close" && <path d="M5 5l10 10M15 5 5 15" />}
  </svg>;
}

interface Props {
  document: SharedSubtitleDocument;
  activeEventID: string | null;
  selectedEventIDs: ReadonlySet<string>;
  visibleEventIDs: ReadonlySet<string>;
  activeLineFollowRequest: number;
  timingResetRevision: number;
  onActive(event: SharedAssEvent): void;
  onBeforeCommit(): void;
  onCommitted(events: SharedAssEvent[], pairedTimeSyncEventIDs: ReadonlySet<string>): void;
  audioTimingCommitRef: { current: () => boolean };
  onNextLine(): void;
  karaokeText?: string;
  karaokeWordTimings?: unknown[];
  karaokeTargetEditable?: boolean;
  onKaraokeCommit?(eventID: string, text: string, options?: { historyAlreadyRecorded?: boolean }): boolean;
}

interface AegAudioTimingCommitResult {
  ok: boolean;
  historyRecorded: boolean;
}

interface AegKaraokeStripLineGeometry {
  hitX: number;
  lineX: number;
  lineTop: number;
  lineHeight: number;
}

type AegKaraokeStripHit =
  | ({ kind: "split"; syllableIndex: number; characterIndex: number } & AegKaraokeStripLineGeometry)
  | ({ kind: "merge"; rightSyllableIndex: number } & AegKaraokeStripLineGeometry)
  | ({ kind: "empty"; rightSyllableIndex: number } & AegKaraokeStripLineGeometry);

/** Aeg 音频区只管理瞬态选区；时间和播放头仍由共享会话驱动。 */
export function AegAudioWorkspace({ document, activeEventID, selectedEventIDs, visibleEventIDs, activeLineFollowRequest, timingResetRevision, onActive, onBeforeCommit, onCommitted, audioTimingCommitRef, onNextLine, karaokeText, karaokeWordTimings, karaokeTargetEditable = true, onKaraokeCommit }: Props) {
  const workspace = useRef<AegAudioWorkspace | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const scrollbarRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<AegAudioPointerDrag | null>(null);
  const scrollbarDragRef = useRef<number | null>(null);
  const autoScrollTimerRef = useRef<number | null>(null);
  const wheelZoomRemainderRef = useRef(0);
  const canvasPointerIDRef = useRef<number | null>(null);
  const middleSeekPointerIDRef = useRef<number | null>(null);
  const rulerDragRef = useRef<{ pointerID: number; clientX: number; start: number; duration: number; target: HTMLDivElement } | null>(null);
  const karaokeBoundaryDragRef = useRef<{ pointerID: number; leftSyllableIndex: number; shiftFollowing: boolean } | null>(null);
  const suppressKaraokeStripClickRef = useRef(false);
  const pendingKaraokeNavigationRef = useRef<{ eventID: string; edge: "first" | "last" } | null>(null);
  const autoCommitGestureRef = useRef(false);
  const autoCommitTimingHistoryRef = useRef(false);
  const autoCommitKaraokeHistoryRef = useRef(false);
  const audioAvailableRef = useRef(false);
  const audioTimingAvailableRef = useRef(false);
  const primaryPlaybackRangeRef = useRef<AegAudioPlaybackRange | null>(null);
  const primaryPreviewRangeRef = useRef<AegAudioPlaybackRange | null>(null);
  const activeLinePlaybackRangeRef = useRef<AegAudioPlaybackRange | null>(null);
  const audioPlaybackControllerRef = useRef<ReturnType<typeof createAegAudioPlaybackController> | null>(null);
  if (!audioPlaybackControllerRef.current) {
    audioPlaybackControllerRef.current = createAegAudioPlaybackController({
      stopSharedPlayback: () => {
        if (!executeAegCommand("video/stop")) setPlaying(false);
      },
      seek: time => seek(time, { alignToAegFrame: false, clampToView: false }),
      seekAudioCompletion: seekAegAudioCompletion,
      playAudio: (source, range) => {
        if (source === "aeg-audio-fixed") playAegAudioFixedRange(range, viewStore.get().duration);
        else setPlaying(true, source);
      },
      updatePrimaryRangeEnd: updateAegAudioFixedPlaybackEnd,
    });
  }
  const audioPlaybackController = audioPlaybackControllerRef.current;
  const [revision, redraw] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [pointerHover, setPointerHover] = useState<{ time: number; boundary: boolean } | null>(null);
  const [karaokeMode, setKaraokeMode] = useState(false);
  const [karaokeDraft, setKaraokeDraft] = useState<AegKaraokeDraft | null>(null);
  const karaokeModeRef = useRef(karaokeMode);
  const karaokeDraftRef = useRef(karaokeDraft);
  karaokeModeRef.current = karaokeMode;
  karaokeDraftRef.current = karaokeDraft;
  const [karaokeTargetEventID, setKaraokeTargetEventID] = useState<string | null>(null);
  const [karaokeSelectedIndex, setKaraokeSelectedIndex] = useState(0);
  const [karaokeDirty, setKaraokeDirty] = useState(false);
  const karaokeSelectedIndexRef = useRef(karaokeSelectedIndex);
  karaokeSelectedIndexRef.current = karaokeSelectedIndex;
  const [karaokeTagMenu, setKaraokeTagMenu] = useState<{ left: number; top: number } | null>(null);
  const [karaokeStripHover, setKaraokeStripHover] = useState<{
    clientX: number;
    clientY: number;
    left: number;
    top: number;
    height: number;
    hit: AegKaraokeStripHit;
  } | null>(null);
  const karaokeTagMenuRef = useRef<HTMLDivElement>(null);
  const karaokeLyricsRef = useRef<HTMLDivElement>(null);
  const karaokeDividerCanvasRef = useRef<HTMLCanvasElement>(null);
  const karaokeDividerDeviceSizeRef = useRef<{ width: number; height: number; deviceScale: number } | null>(null);
  const clearKaraokeDraft = useCallback(() => {
    setKaraokeDraft(null);
    setKaraokeTargetEventID(null);
    setKaraokeSelectedIndex(0);
    setKaraokeDirty(false);
  }, []);
  const [view, setView] = useState<"wave" | "spectrum">("spectrum");
  const lastActiveLineFollowRequest = useRef(activeLineFollowRequest);
  const lastObservedPrimaryScrollRange = useRef<AegAudioPlaybackRange | null>(null);
  const [horizontalZoom, setHorizontalZoom] = useState(() => aegAudioOptionsStore.get().horizontalZoom);
  const [verticalZoom, setVerticalZoom] = useState(() => aegAudioOptionsStore.get().verticalZoom);
  const [volume, setVolume] = useState(() => aegAudioOptionsStore.get().volume);
  const volumeDisplay = formatAegAudioOutputGainPercent(volume);
  const [width, setWidth] = useState(1);
  const [plotHeight, setPlotHeight] = useState(0);
  const [wave, setWave] = useState<{ mediaID: string; sourceRevision: number; data: AudioWaveformResult | null } | null>(null);
  const [audioProviderReadyKey, setAudioProviderReadyKey] = useState<string | null>(null);
  const [spectrum, setSpectrum] = useState<{ mediaID: string; sourceRevision: number; data: AudioSpectrumResult | null } | null>(null);
  const [karaokeBoundaryDragging, setKaraokeBoundaryDragging] = useState(false);
  const mediaID = editorSession.use(state => state.media?.id ?? "");
  const audioClipSelectionRef = useRef({ mediaID, events: document.events, selectedEventIDs, visibleEventIDs });
  audioClipSelectionRef.current = { mediaID, events: document.events, selectedEventIDs, visibleEventIDs };
  const sourceRevision = videoStore.use(state => state.sourceRevision);
  const hasVideoSource = videoStore.use(state => Boolean(state.src) && !state.audioOnly);
  const currentWave = wave?.mediaID === mediaID && wave.sourceRevision === sourceRevision ? wave.data : null;
  const currentSpectrum = spectrum?.mediaID === mediaID && spectrum.sourceRevision === sourceRevision ? spectrum.data : null;
  const { duration, t0, t1 } = viewStore.use(state => ({ duration: state.duration, t0: state.t0, t1: state.t1 }), shallowEqual);
  const editingBounds = { start: t0, end: t1 };
  const { t: playhead, playing, source: playbackSource } = playStore.use(
    state => ({ t: state.t, playing: state.playing, source: state.source }), shallowEqual,
  );
  const presentedFrame = aegPresentedVideoFrameStore.use(state => state, shallowEqual);
  const frameIndex = aegVideoFrameTimesStore.use(state => state, shallowEqual);
  const frameTimesReady = frameIndex.ready;
  const audioOptions = aegAudioOptionsStore.use(state => state, shallowEqual);
  const shortcuts = aegShortcutStore.use(state => state.shortcuts);
  aegCommandStore.use(state => state.revision);
  const documentVersion = docStore.use(state => state.version);
  const selectedEventKey = [...selectedEventIDs].sort().join("\u0000");

  useEffect(() => setHorizontalZoom(audioOptions.horizontalZoom), [audioOptions.horizontalZoom]);
  useEffect(() => setVerticalZoom(audioOptions.verticalZoom), [audioOptions.verticalZoom]);
  useEffect(() => setVolume(audioOptions.volume), [audioOptions.volume]);
  useEffect(() => {
    void setAegAudioOutputVolume(video(), audioOptions.volume, message => toast(message));
  }, [audioOptions.volume, mediaID, sourceRevision]);

  useEffect(() => {
    const element = areaRef.current;
    if (!element) return;
    const measure = () => {
      setWidth(Math.max(1, Math.round(element.clientWidth)));
      setPlotHeight(Math.max(0, element.clientHeight - audioRulerHeight));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  if (!workspace.current) workspace.current = createAegAudioWorkspace(document, activeEventID);
  const state = workspace.current;
  const activeKaraokeEvent = document.events.find(event => event.id === activeEventID) ?? null;
  const currentKaraokeSourceText = karaokeText ?? activeKaraokeEvent?.text ?? "";
  const initializeKaraokeDraft = useCallback(() => {
    if (!activeKaraokeEvent || !karaokeTargetEditable) {
      clearKaraokeDraft();
      return;
    }
    const draft = createAegKaraokeDraft(currentKaraokeSourceText, state.draft.start, state.draft.end, karaokeWordTimings);
    setKaraokeDraft(draft);
    setKaraokeTargetEventID(activeKaraokeEvent.id);
    setKaraokeSelectedIndex(0);
    setKaraokeDirty(serializeAegKaraokeDraft(draft) !== currentKaraokeSourceText);
  }, [activeKaraokeEvent, clearKaraokeDraft, currentKaraokeSourceText, karaokeTargetEditable, karaokeWordTimings, state]);
  const toggleKaraoke = useCallback(() => {
    // Replacing Aeg's dialogue/Karaoke timing controller discards its pending timing draft without saving it.
    cancelAegAudioDraft(document, state);
    setKaraokeTagMenu(null);
    if (karaokeMode) {
      pendingKaraokeNavigationRef.current = null;
      setKaraokeMode(false);
      clearKaraokeDraft();
      return;
    }
    if (!activeKaraokeEvent || !karaokeTargetEditable) return;
    initializeKaraokeDraft();
    setKaraokeMode(true);
  }, [activeKaraokeEvent, clearKaraokeDraft, document, initializeKaraokeDraft, karaokeMode, karaokeTargetEditable, state]);

  useEffect(() => registerAegCommandHandler("audio/karaoke", {
    execute: toggleKaraoke,
    enabled: () => karaokeMode || (!!activeEventID && karaokeTargetEditable),
    checked: () => karaokeMode,
  }), [activeEventID, karaokeMode, karaokeTargetEditable, toggleKaraoke]);
  useEffect(() => {
    if (!karaokeTagMenu) return;
    const browserDocument = globalThis.document;
    if (!browserDocument?.addEventListener) return;
    const dismiss = (event: PointerEvent) => {
      if (globalThis.Element && event.target instanceof globalThis.Element
        && event.target.closest(".aeg-karaoke-tag-menu")) return;
      setKaraokeTagMenu(null);
    };
    browserDocument.addEventListener("pointerdown", dismiss);
    return () => {
      browserDocument.removeEventListener("pointerdown", dismiss);
    };
  }, [karaokeTagMenu]);
  useLayoutEffect(() => {
    if (!karaokeTagMenu) return;
    const menu = karaokeTagMenuRef.current;
    if (!menu || !globalThis.window) return;
    const bounds = menu.getBoundingClientRect();
    const left = Math.max(6, Math.min(karaokeTagMenu.left, globalThis.window.innerWidth - bounds.width - 6));
    const top = Math.max(6, Math.min(karaokeTagMenu.top, globalThis.window.innerHeight - bounds.height - 6));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.querySelector<HTMLButtonElement>("[role=\"menuitemradio\"]")?.focus();
  }, [karaokeTagMenu]);
  const frameTableMatches = frameIndex.mediaID === mediaID && frameIndex.sourceRevision === sourceRevision;
  const keyframes = frameTableMatches ? frameIndex.audioKeyframeMarkers : [];
  setAegAudioEditingRange(document, state, editingBounds, visibleEventIDs);
  state.subtitleBoundaries = aegAudioEventsInRange(document, editingBounds, visibleEventIDs)
    .filter(event => event.id !== state.activeEventID && (event.kind === "Dialogue" || selectedEventIDs.has(event.id)))
    .flatMap(event => [parseAegAssTime(event.fields.start), parseAegAssTime(event.fields.end)])
    .filter(Number.isFinite);
  if (state.activeEventID !== activeEventID) {
    const visibleBeforeFollow = resolveAegAudioViewport(state, duration, aegHorizontalZoomFactor(horizontalZoom),
      { viewportWidth: width, bounds: editingBounds });
    setAegAudioActiveLine(document, state, activeEventID, visibleBeforeFollow);
  }
  useEffect(() => {
    if (!karaokeMode) return;
    if (!activeKaraokeEvent || !karaokeTargetEditable) {
      clearKaraokeDraft();
      return;
    }
    if (karaokeTargetEventID !== activeEventID || karaokeDraft?.sourceText !== currentKaraokeSourceText
      || karaokeDraft.startTime !== state.draft.start || karaokeDraft.endTime !== state.draft.end)
      initializeKaraokeDraft();
  }, [activeEventID, activeKaraokeEvent, clearKaraokeDraft, currentKaraokeSourceText, initializeKaraokeDraft, karaokeDraft?.sourceText,
    karaokeDraft?.startTime, karaokeDraft?.endTime, karaokeMode, karaokeTargetEditable, karaokeTargetEventID,
    state.draft.start, state.draft.end]);
  // The audio draft is the timing controller's live marker range, including changes not yet committed to ASS.
  // Reading event.fields here would make audio/play/line ignore the active range being edited.
  const currentAudioMarkers = state.activeEventID ? state.draft : null;
  const visibleKaraokeDraft = karaokeMode && karaokeTargetEventID === activeEventID && karaokeTargetEditable
    ? karaokeDraft : null;
  const selectedKaraokeSyllable = visibleKaraokeDraft?.syllables[karaokeSelectedIndex] ?? null;
  const karaokeTagTypeSelection = visibleKaraokeDraft?.syllables.length
    ? visibleKaraokeDraft.syllables.every(syllable => syllable.tagType === visibleKaraokeDraft.syllables[0].tagType)
      ? visibleKaraokeDraft.syllables[0].tagType : "mixed"
    : "\\k";
  const karaokeSyllableOffsets: number[] = [];
  const karaokeBoundaryOffsets = new Map<number, number[]>();
  if (visibleKaraokeDraft) {
    let textOffset = 0;
    for (let index = 0; index < visibleKaraokeDraft.syllables.length; index++) {
      karaokeSyllableOffsets.push(textOffset);
      textOffset += aegKaraokeStripGlyphs(visibleKaraokeDraft.syllables[index].text).length;
      if (index < visibleKaraokeDraft.syllables.length - 1) {
        const boundaries = karaokeBoundaryOffsets.get(textOffset) ?? [];
        boundaries.push(index + 1);
        karaokeBoundaryOffsets.set(textOffset, boundaries);
      }
    }
  }
  const primaryAudioRange = karaokeMode && visibleKaraokeDraft && selectedKaraokeSyllable
    ? { start: selectedKaraokeSyllable.startTime, end: selectedKaraokeSyllable.endTime }
    : karaokeMode && visibleKaraokeDraft ? null : currentAudioMarkers;
  const primaryPlaybackRange = clipAegAudioPlaybackRange(primaryAudioRange, editingBounds, duration);
  const primaryScrollRange = clipAegAudioViewRange(primaryAudioRange, editingBounds, duration);
  const previewSelection = karaokeMode && visibleKaraokeDraft && selectedKaraokeSyllable
    ? { start: selectedKaraokeSyllable.startTime, end: selectedKaraokeSyllable.endTime }
    : currentAudioMarkers;
  const primaryPreviewRange = previewSelection && Number.isFinite(previewSelection.start)
    && Number.isFinite(previewSelection.end) && previewSelection.end >= previewSelection.start
    ? { start: previewSelection.start, end: previewSelection.end }
    : activeEventID ? null : { start: 0, end: 0 };
  const activeLinePlaybackRange = clipAegAudioPlaybackRange(currentAudioMarkers, editingBounds, duration);
  const audioMedia = video();
  const audioTimingCandidate = !!mediaID && !!audioMedia && audioMedia.readyState >= 1 && duration > 0;
  const audioProviderKey = `${mediaID}\u0000${sourceRevision}`;
  const audioTimingAvailable = audioTimingCandidate && audioProviderReadyKey === audioProviderKey;
  const audioAvailable = audioTimingAvailable && (!hasVideoSource || frameTimesReady);
  audioAvailableRef.current = audioAvailable;
  audioTimingAvailableRef.current = audioTimingAvailable;
  primaryPlaybackRangeRef.current = primaryPlaybackRange;
  primaryPreviewRangeRef.current = primaryPreviewRange;
  activeLinePlaybackRangeRef.current = activeLinePlaybackRange;

  useEffect(() => registerAegAudioClipCommand({
    getSelection: () => ({ ...audioClipSelectionRef.current, audioReady: audioTimingAvailableRef.current }),
    chooseDestination: chooseAegAudioClipDestination,
    saveAudioClip: saveAegAudioClip,
    reportFailure: error => {
      const detail = error instanceof Error ? error.message : String(error);
      toast(`创建音频剪辑失败：${detail}`);
    },
  }), []);

  useEffect(() => {
    const unregisterPlaybackBoundary = registerAegAudioPlaybackBoundaryHandler(time =>
      audioPlaybackController.onPlaybackClock(time, true, "aeg-audio"));
    const handlers = aegAudioPlaybackCommandHandlers({
      audioAvailable: () => audioAvailableRef.current,
      getPrimaryRange: () => primaryPlaybackRangeRef.current,
      getActiveLineRange: () => activeLinePlaybackRangeRef.current,
      getPlayback: () => {
        const current = playStore.get();
        return { playing: current.playing, source: current.source };
      },
      controller: audioPlaybackController,
    });
    const dispose = [
      registerAegCommandHandler("audio/play/selection", handlers["audio/play/selection"]),
      registerAegCommandHandler("audio/play/line", handlers["audio/play/line"]),
      registerAegCommandHandler("audio/play/toggle", handlers["audio/play/toggle"]),
      registerAegCommandHandler("audio/stop", handlers["audio/stop"]),
    ];
    return () => {
      unregisterPlaybackBoundary();
      dispose.forEach(stop => stop());
    };
  }, [audioPlaybackController]);

  useEffect(() => {
    audioPlaybackController.updatePrimaryRange(primaryPlaybackRangeRef.current);
    audioPlaybackController.updatePrimaryPreviewRange(primaryPreviewRangeRef.current);
    audioPlaybackController.onPlaybackClock(playhead, playing, playbackSource);
  }, [audioPlaybackController, playhead, playing, playbackSource, primaryPlaybackRange?.start, primaryPlaybackRange?.end,
    primaryPreviewRange?.start, primaryPreviewRange?.end]);

  useEffect(() => {
    if (lastActiveLineFollowRequest.current === activeLineFollowRequest) return;
    lastActiveLineFollowRequest.current = activeLineFollowRequest;
    const visible = resolveAegAudioViewport(state, duration, aegHorizontalZoomFactor(horizontalZoom),
      { viewportWidth: width, bounds: editingBounds });
    if (scrollAegAudioToActiveLine(state, visible, duration, editingBounds)) redraw(value => value + 1);
  }, [activeLineFollowRequest, duration, horizontalZoom, state, t0, t1, width]);
  const committedEvent = document.events.find(event => event.id === activeEventID);
  const committedStart = committedEvent?.fields.start;
  const committedEnd = committedEvent?.fields.end;
  const committedTimingRef = useRef({ document, activeEventID, start: committedStart, end: committedEnd });
  useEffect(() => {
    // Selection/document replacement cancels; an external TIME edit keeps the stale baseline so commit can reject it.
    const previousTiming = committedTimingRef.current;
    const activeTimingChanged = previousTiming.activeEventID === activeEventID
      && (previousTiming.start !== committedStart || previousTiming.end !== committedEnd);
    const documentReplaced = previousTiming.document !== document;
    if (documentReplaced || previousTiming.activeEventID !== activeEventID) {
      autoCommitGestureRef.current = false;
      autoCommitTimingHistoryRef.current = false;
      autoCommitKaraokeHistoryRef.current = false;
    }
    committedTimingRef.current = { document, activeEventID, start: committedStart, end: committedEnd };
    const keepAutoCommitGesture = autoCommitGestureRef.current && !documentReplaced
      && previousTiming.activeEventID === activeEventID;
    if (!keepAutoCommitGesture) finishPointerGestures();
    if (!activeTimingChanged || documentReplaced) cancelAegAudioDraft(document, state);
    else rebaseAegAudioActiveDraftIfUnchanged(document, state);
    redraw(value => value + 1);
  }, [activeEventID, committedStart, committedEnd, document, state, t0, t1, timingResetRevision]);
  const horizontalZoomFactor = aegHorizontalZoomFactor(horizontalZoom);
  const range = useMemo(() => resolveAegAudioViewport(state, duration, horizontalZoomFactor,
    { viewportWidth: width, bounds: editingBounds }),
  [activeEventID, revision, duration, horizontalZoomFactor, t0, t1, width]);
  const actualHorizontalZoomFactor = horizontalZoomFactor;
  const actualHorizontalZoomPosition = horizontalZoom;
  const ticks = useMemo(() => timeRulerTicks(range, width, horizontalZoomFactor, duration || range.end),
    [range, width, horizontalZoomFactor, duration]);
  const waveformRange = clipAegAudioViewRange(range, editingBounds, duration);
  const waveformDuration = waveformRange ? Math.max(0, waveformRange.end - waveformRange.start) : 0;
  const waveformRequestColumns = waveformDuration > 0
    ? Math.max(1, Math.min(4096, Math.ceil(width * waveformDuration / Math.max(Number.EPSILON, range.duration))))
    : 0;
  const rangeRef = useRef(range);
  const durationRef = useRef(duration);
  const spectrumBuffer = useMemo(() => createAegAudioSpectrumBuffer((start, requestDuration, columns) => {
    if (!mediaID) return Promise.reject(new Error("音频媒体不可用"));
    return mediaLibrary.audioSpectrum(mediaID, start, requestDuration, columns, spectrumFFTSize);
  }, data => setSpectrum({ mediaID, sourceRevision, data })), [mediaID, sourceRevision]);
  rangeRef.current = range;
  durationRef.current = duration;

  useEffect(() => {
    if (!audioTimingAvailableRef.current) return;
    const previous = lastObservedPrimaryScrollRange.current;
    const next = primaryScrollRange;
    lastObservedPrimaryScrollRange.current = next;
    if (!next || next.end === 0 || !audioOptions.autoScroll) return;
    const changed = !previous || previous.start !== next.start || previous.end !== next.end;
    if (!changed || canvasPointerIDRef.current !== null || karaokeBoundaryDragRef.current !== null) return;
    if (scrollAegAudioRangeInView(state, rangeRef.current, durationRef.current, next, editingBounds))
      redraw(value => value + 1);
  }, [audioOptions.autoScroll, audioTimingAvailable, editingBounds.start, editingBounds.end,
    primaryScrollRange?.start, primaryScrollRange?.end, state]);

  const commitKaraokeDraft = useCallback((draft: AegKaraokeDraft, historyAlreadyRecorded = false): boolean => {
    if (!karaokeTargetEventID || karaokeTargetEventID !== activeEventID || !karaokeTargetEditable || !onKaraokeCommit) return false;
    const text = serializeAegKaraokeDraft(draft);
    if (!onKaraokeCommit(karaokeTargetEventID, text, { historyAlreadyRecorded })) return false;
    setKaraokeDraft({ ...draft, sourceText: text });
    setKaraokeDirty(false);
    return true;
  }, [activeEventID, karaokeTargetEditable, karaokeTargetEventID, onKaraokeCommit]);
  const updateKaraokeDraft = (transform: (draft: AegKaraokeDraft) => AegKaraokeDraft) => {
    if (!visibleKaraokeDraft) return;
    const next = transform(visibleKaraokeDraft);
    if (next === visibleKaraokeDraft) return;
    setKaraokeDraft(next);
    setKaraokeDirty(true);
    if (aegAudioOptionsStore.get().autoCommit) {
      const gestureActive = karaokeBoundaryDragRef.current !== null;
      const historyAlreadyRecorded = gestureActive && autoCommitKaraokeHistoryRef.current;
      if (commitKaraokeDraft(next, historyAlreadyRecorded) && gestureActive)
        autoCommitKaraokeHistoryRef.current = true;
    }
  };
  const karaokeSyllableAt = (time: number, draft = visibleKaraokeDraft): number => {
    if (!draft?.syllables.length) return -1;
    const index = draft.syllables.findIndex((syllable, syllableIndex) =>
      time >= syllable.startTime && (time < syllable.endTime
        || (syllableIndex === draft.syllables.length - 1 && time <= syllable.endTime)));
    if (index >= 0) return index;
    return draft.syllables.reduce((closest, syllable, syllableIndex, syllables) => {
      const distance = time < syllable.startTime ? syllable.startTime - time
        : time > syllable.endTime ? time - syllable.endTime : 0;
      const current = syllables[closest];
      const currentDistance = time < current.startTime ? current.startTime - time
        : time > current.endTime ? time - current.endTime : 0;
      return distance < currentDistance ? syllableIndex : closest;
    }, 0);
  };
  const karaokeBoundaryAt = (time: number, draft = visibleKaraokeDraft): number | null => {
    if (!draft || draft.syllables.length < 2 || range.duration <= 0) return null;
    const pixelsPerSecond = (areaRef.current?.getBoundingClientRect().width ?? width) / range.duration;
    let closest: number | null = null;
    let distance = 8;
    for (let index = 0; index < draft.syllables.length - 1; index++) {
      const boundary = draft.syllables[index].endTime;
      const currentDistance = Math.abs(boundary - time) * pixelsPerSecond;
      if (currentDistance <= distance) { closest = index; distance = currentDistance; }
    }
    return closest;
  };
  const karaokeStripHitAt = (clientX: number, clientY: number): AegKaraokeStripHit | null => {
    const strip = karaokeLyricsRef.current;
    if (!strip || !visibleKaraokeDraft) return null;
    const bounds = strip.getBoundingClientRect();
    const viewportBottom = bounds.top + strip.clientHeight;
    if (clientX < bounds.left || clientX > bounds.right || clientY < bounds.top || clientY >= viewportBottom) return null;
    const linePlacement = (button: HTMLButtonElement): AegKaraokeStripLineGeometry => {
      const rect = button.getBoundingClientRect();
      const line = getComputedStyle(button, "::before");
      return { lineX: (rect.left + rect.right) / 2, lineTop: rect.top + parseFloat(line.top),
        lineHeight: parseFloat(line.height), hitX: (rect.left + rect.right) / 2 };
    };

    let closestBoundary: { distance: number; rightSyllableIndex: number; line: ReturnType<typeof linePlacement> } | null = null;
    for (const boundary of strip.querySelectorAll<HTMLButtonElement>(".aeg-karaoke-gap.is-split[data-boundary-index]")) {
      const line = linePlacement(boundary);
      const distance = Math.abs(clientX - line.lineX);
      if (!closestBoundary || distance < closestBoundary.distance)
        closestBoundary = { distance, rightSyllableIndex: Number(boundary.dataset.boundaryIndex), line };
    }
    if (closestBoundary && closestBoundary.distance <= 3)
      return { kind: "merge", rightSyllableIndex: closestBoundary.rightSyllableIndex, ...closestBoundary.line };

    const insertions: { distance: number; hit: AegKaraokeStripHit }[] = [];
    for (const insertion of strip.querySelectorAll<HTMLButtonElement>("button[data-karaoke-split]")) {
      const line = linePlacement(insertion);
      const hitX = insertion.getBoundingClientRect().left;
      insertions.push({ distance: Math.abs(clientX - hitX), hit: {
        kind: "split", syllableIndex: Number(insertion.dataset.syllableIndex),
        characterIndex: Number(insertion.dataset.characterIndex), ...line, hitX,
      } });
    }
    for (const insertion of strip.querySelectorAll<HTMLButtonElement>("button[data-empty-boundary-index]")) {
      const line = linePlacement(insertion);
      insertions.push({ distance: Math.abs(clientX - line.lineX), hit: {
        kind: "empty", rightSyllableIndex: Number(insertion.dataset.emptyBoundaryIndex),
        ...line,
      } });
    }
    return insertions.reduce<{ distance: number; hit: AegKaraokeStripHit } | null>(
      (closest, candidate) => !closest || candidate.distance < closest.distance ? candidate : closest, null)?.hit ?? null;
  };
  const drawKaraokeDividers = useCallback(() => {
    const strip = karaokeLyricsRef.current;
    const canvas = karaokeDividerCanvasRef.current;
    const viewport = canvas?.parentElement;
    if (!strip || !canvas || !viewport) return;

    const viewportRect = viewport.getBoundingClientRect();
    if (!viewportRect.width || !viewportRect.height) return;
    const deviceScale = globalThis.window?.devicePixelRatio || 1;
    const observedDeviceSize = karaokeDividerDeviceSizeRef.current;
    const expectedPixelWidth = Math.round(viewportRect.width * deviceScale);
    const expectedPixelHeight = Math.round(viewportRect.height * deviceScale);
    const deviceSize = observedDeviceSize?.deviceScale === deviceScale
      && Math.abs(observedDeviceSize.width - expectedPixelWidth) <= .51
      && Math.abs(observedDeviceSize.height - expectedPixelHeight) <= .51
      ? observedDeviceSize : null;
    const pixelWidth = deviceSize?.width ?? expectedPixelWidth;
    const pixelHeight = deviceSize?.height ?? expectedPixelHeight;
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const canvasCssWidth = `${pixelWidth / deviceScale}px`;
    const canvasCssHeight = `${pixelHeight / deviceScale}px`;
    if (canvas.style.width !== canvasCssWidth) canvas.style.width = canvasCssWidth;
    if (canvas.style.height !== canvasCssHeight) canvas.style.height = canvasCssHeight;

    const offsetX = (Math.ceil(viewportRect.left * deviceScale - 1e-7) - viewportRect.left * deviceScale) / deviceScale;
    const offsetY = (Math.ceil(viewportRect.top * deviceScale - 1e-7) - viewportRect.top * deviceScale) / deviceScale;
    canvas.style.transform = `translate(${offsetX}px, ${offsetY}px)`;
    const canvasRect = canvas.getBoundingClientRect();

    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = globalThis.window!.getComputedStyle(canvas).color;

    const drawScaleX = canvas.width / canvasRect.width;
    const drawScaleY = canvas.height / canvasRect.height;
    for (const boundary of strip.querySelectorAll<HTMLButtonElement>(".aeg-karaoke-gap.is-split[data-boundary-index]")) {
      const rect = boundary.getBoundingClientRect();
      const centerX = (rect.left + rect.right) / 2;
      const left = Math.round((centerX - canvasRect.left) * drawScaleX - .5);
      const top = Math.round((rect.top + 1 - canvasRect.top) * drawScaleY);
      const bottom = Math.round((rect.bottom - 1 - canvasRect.top) * drawScaleY);
      if (bottom > top) context.fillRect(left, top, 1, bottom - top);
    }
  }, []);
  useLayoutEffect(() => {
    const canvas = karaokeDividerCanvasRef.current;
    const viewport = canvas?.parentElement;
    const browserWindow = globalThis.window;
    if (!canvas || !viewport) return;

    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(entries => {
      const entry = entries.find(candidate => candidate.target === viewport);
      const deviceBox = entry?.devicePixelContentBoxSize?.[0];
      karaokeDividerDeviceSizeRef.current = deviceBox
        ? { width: deviceBox.inlineSize, height: deviceBox.blockSize,
            deviceScale: globalThis.window?.devicePixelRatio || 1 }
        : null;
      drawKaraokeDividers();
    }) : null;
    let scaleQuery: MediaQueryList | null = null;
    const watchDeviceScale = () => {
      scaleQuery?.removeEventListener("change", onDeviceScaleChange);
      scaleQuery = browserWindow?.matchMedia(`(resolution: ${browserWindow.devicePixelRatio}dppx)`) ?? null;
      scaleQuery?.addEventListener("change", onDeviceScaleChange, { once: true });
    };
    const onDeviceScaleChange = () => {
      karaokeDividerDeviceSizeRef.current = null;
      watchDeviceScale();
      drawKaraokeDividers();
    };
    const onResize = () => {
      const observed = karaokeDividerDeviceSizeRef.current;
      if (observed && observed.deviceScale !== (browserWindow?.devicePixelRatio || 1))
        karaokeDividerDeviceSizeRef.current = null;
      drawKaraokeDividers();
    };
    const themeObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver(drawKaraokeDividers) : null;
    themeObserver?.observe(globalThis.document.documentElement, { attributes: true, attributeFilter: ["class"] });
    themeObserver?.observe(globalThis.document.body, { attributes: true, attributeFilter: ["class"] });
    if (observer) {
      try {
        observer.observe(viewport, { box: "device-pixel-content-box" });
      } catch {
        observer.observe(viewport);
      }
    }
    watchDeviceScale();
    drawKaraokeDividers();
    browserWindow?.addEventListener("resize", onResize);
    return () => {
      observer?.disconnect();
      themeObserver?.disconnect();
      browserWindow?.removeEventListener("resize", onResize);
      scaleQuery?.removeEventListener("change", onDeviceScaleChange);
      karaokeDividerDeviceSizeRef.current = null;
    };
  }, [drawKaraokeDividers, karaokeMode, visibleKaraokeDraft]);
  const updateKaraokeStripHoverAt = (clientX: number, clientY: number) => {
    const strip = karaokeLyricsRef.current;
    const hit = karaokeStripHitAt(clientX, clientY);
    if (!strip || !hit) {
      setKaraokeStripHover(null);
      return;
    }
    const bounds = strip.getBoundingClientRect();
    setKaraokeStripHover({ clientX, clientY,
      left: clientX - bounds.left + strip.scrollLeft,
      top: hit.lineTop - bounds.top, height: hit.lineHeight, hit });
  };
  const performKaraokeStripHit = (hit: AegKaraokeStripHit) => {
    if (hit.kind === "merge") mergeKaraokeBoundary(hit.rightSyllableIndex);
    else if (hit.kind === "empty") addEmptyKaraokeSyllable(hit.rightSyllableIndex);
    else splitKaraokeSyllableAt(hit.syllableIndex, hit.characterIndex);
  };
  const selectKaraokeSyllable = useCallback((index: number, play = false) => {
    const syllable = visibleKaraokeDraft?.syllables[index];
    if (!syllable) return;
    setKaraokeSelectedIndex(index);
    if (play && audioAvailable) {
      audioPlaybackController.playPrimaryRange(clipAegAudioPlaybackRange(
        { start: syllable.startTime, end: syllable.endTime }, editingBounds, duration));
    }
  }, [audioAvailable, audioPlaybackController, duration, t0, t1, visibleKaraokeDraft]);
  useEffect(() => {
    const pending = pendingKaraokeNavigationRef.current;
    if (!pending) return;
    if (state.activeEventID !== pending.eventID) {
      pendingKaraokeNavigationRef.current = null;
      return;
    }
    if (activeEventID !== pending.eventID || karaokeTargetEventID !== pending.eventID || !visibleKaraokeDraft) return;
    pendingKaraokeNavigationRef.current = null;
    const index = pending.edge === "last" ? visibleKaraokeDraft.syllables.length - 1 : 0;
    selectKaraokeSyllable(index, true);
  }, [activeEventID, karaokeTargetEventID, selectKaraokeSyllable, state.activeEventID, visibleKaraokeDraft]);
  const canCommitKaraoke = useCallback((): boolean => !karaokeDirty || (!!visibleKaraokeDraft && !!karaokeTargetEventID
    && karaokeTargetEventID === activeEventID && karaokeTargetEditable && !!onKaraokeCommit),
  [activeEventID, karaokeDirty, karaokeTargetEditable, karaokeTargetEventID, onKaraokeCommit, visibleKaraokeDraft]);
  const commitKaraoke = useCallback((historyAlreadyRecorded = false): boolean => {
    if (!karaokeDirty) return true;
    if (!canCommitKaraoke() || !visibleKaraokeDraft || !karaokeTargetEventID || !onKaraokeCommit) return false;
    if (!onKaraokeCommit(karaokeTargetEventID, serializeAegKaraokeDraft(visibleKaraokeDraft), { historyAlreadyRecorded })) return false;
    setKaraokeDraft(null);
    setKaraokeDirty(false);
    return true;
  }, [canCommitKaraoke, karaokeDirty, karaokeTargetEventID, onKaraokeCommit, visibleKaraokeDraft]);
  useEffect(() => {
    let cancelled = false;
    if (!mediaID) {
      setWave({ mediaID, sourceRevision, data: null });
      return () => { cancelled = true; };
    }
    if (!waveformRange || waveformRequestColumns < 1) {
      setWave({ mediaID, sourceRevision, data: null });
      return () => { cancelled = true; };
    }
    const timer = window.setTimeout(() => {
      void mediaLibrary.audioWaveform(mediaID, waveformRange.start, waveformDuration, waveformRequestColumns).then(data => {
        if (!cancelled) {
          setWave({ mediaID, sourceRevision, data });
          setAudioProviderReadyKey(audioProviderKey);
        }
      }).catch(() => { if (!cancelled) setWave({ mediaID, sourceRevision, data: null }); });
    }, 80);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [audioProviderKey, mediaID, sourceRevision, waveformRange?.start, waveformDuration, waveformRequestColumns, state]);

  useEffect(() => {
    spectrumBuffer.update({ start: range.start, end: range.start + range.duration },
      durationRef.current, width, view === "spectrum" && !!mediaID, editingBounds);
  }, [mediaID, sourceRevision, range.start, range.duration, view, width, t0, t1]);
  useEffect(() => () => spectrumBuffer.dispose(), [spectrumBuffer]);

  const renderPlan = useMemo(() => buildAegAudioRenderPlan(document, state.activeEventID, selectedEventIDs,
    range, keyframes, state.draft, state.draftByEventID),
  [document, documentVersion, state.activeEventID, selectedEventKey, range.start, range.end, revision,
    frameIndex.revision, mediaID, sourceRevision]);
  const videoPosition = hasVideoSource && frameTableMatches && audioOptions.showVideoPosition ? presentedFrame.time : null;
  const physicalVideoStart = Math.max(0, t0);
  const physicalVideoEnd = Math.min(duration, t1);
  const physicalVideoPosition = videoPosition !== null && videoPosition >= physicalVideoStart && videoPosition < physicalVideoEnd
    ? videoPosition : null;
  const frameTimes = physicalVideoPosition === null ? null : getAegVideoFrameTimes();
  const videoFrame = frameTimes && presentedFrame.index !== null
    ? aegVideoFrameTimingAtIndex(frameTimes, presentedFrame.index, duration) : null;
  const visibleVideoPosition = physicalVideoPosition !== null && physicalVideoPosition >= range.start && physicalVideoPosition < range.end
    ? physicalVideoPosition : null;
  const videoFrameRanges = videoFrame ? [
    { kind: "previous", start: videoFrame.previous, end: videoFrame.current },
    { kind: "current", start: videoFrame.current, end: videoFrame.next },
  ] : [];
  const visiblePlayhead = playing ? aegAudioVisiblePlayhead(playhead, range) : null;
  const pointerGuideFraction = pointerHover && !dragging && !playing
    ? aegAudioPointerGuideFraction(pointerHover.time, range) : null;
  useEffect(() => {
    setPointerHover(null);
  }, [playing]);
  const audioStateAtColumn = useCallback((column: number) => aegAudioVisualStateAt(renderPlan.ranges,
    range.start + (column + 0.5) * range.duration / Math.max(1, width)), [renderPlan, range.start, range.duration, width]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || plotHeight < 1) return;
    const gain = aegVerticalGain(verticalZoom);
    if (view === "wave") drawAegWaveform(canvas, width, plotHeight, currentWave, gain, "peak", audioStateAtColumn, "aeg", range);
    else drawAegSpectrum(canvas, width, plotHeight, currentSpectrum, gain, audioStateAtColumn, "aeg",
      { start: range.start, end: range.start + range.duration });
  }, [currentWave, currentSpectrum, view, range.start, range.duration, revision, sourceRevision, mediaID, width,
    plotHeight, verticalZoom, audioStateAtColumn]);

  const timeAt = (clientX: number, clampToViewport = true) => {
    const rect = areaRef.current?.getBoundingClientRect();
    if (!rect) return range.start;
    const fraction = (clientX - rect.left) / Math.max(1, rect.width);
    return range.start + (clampToViewport ? Math.min(1, Math.max(0, fraction)) : fraction) * range.duration;
  };
  // AudioDisplay compares video snap candidates at integer-millisecond pointer positions and radii.
  const videoTimingPrecision = (seconds: number) => hasVideoSource
    ? Math.trunc(seconds * 1000 + Math.sign(seconds) * 1e-7) / 1000 : seconds;
  const snapDistance = () => videoTimingPrecision(aegAudioSnapDistanceSeconds(rangeRef.current.duration,
    areaRef.current?.getBoundingClientRect().width ?? width, audioOptions.snapDistancePixels));
  const snapTargets: AegAudioSnapTargetProvider = (moving, mode) => {
    const moved = new Set(moving.map(marker => marker.eventID + ":" + marker.edge));
    const selection = new Set(selectedEventIDs);
    if (state.activeEventID) selection.add(state.activeEventID);
    const lineMarkers = aegAudioEventsInRange(document, editingBounds, visibleEventIDs)
      .filter(event => event.id === state.activeEventID || event.kind === "Dialogue" || selection.has(event.id))
      .filter(event => mode !== "translate" || !selection.has(event.id))
      .flatMap(event => {
        const draft = event.id === state.activeEventID ? state.draft : state.draftByEventID.get(event.id);
        const start = draft?.start ?? parseAegAssTime(event.fields.start);
        const end = draft?.end ?? parseAegAssTime(event.fields.end);
        return [
          ...(moved.has(event.id + ":start") ? [] : [start]),
          ...(moved.has(event.id + ":end") ? [] : [end]),
        ];
      });
    if (!hasVideoSource) return [...keyframes, playhead, ...lineMarkers];
    const videoMidpoints = videoFrame ? [videoFrame.startMs / 1000, videoFrame.endMs / 1000]
      // A native first-frame START may precede zero. The gesture clamps the timed result.
      .filter(time => (physicalVideoStart === 0 || time >= physicalVideoStart) && time <= physicalVideoEnd)
      .map(time => ({ time, source: "video" as const })) : [];
    return [
      ...keyframes.map(time => ({ time, source: "keyframe" as const })),
      ...videoMidpoints,
      ...lineMarkers.map(time => ({ time, source: "subtitle" as const })),
    ];
  };
  const zoomTo = (sliderPosition: number, anchorFraction: number) => {
    const nextPosition = Math.max(-50, Math.min(30, Math.round(sliderPosition)));
    if (nextPosition === horizontalZoom && nextPosition === actualHorizontalZoomPosition) return;
    zoomAegAudioViewport(state, rangeRef.current, durationRef.current,
      horizontalZoomFactor, aegHorizontalZoomFactor(nextPosition), anchorFraction, editingBounds);
    setHorizontalZoom(nextPosition);
    setAegAudioOptions({ ...aegAudioOptionsStore.get(), horizontalZoom: nextPosition });
    redraw(value => value + 1);
  };
  const stopAutoScroll = () => {
    if (autoScrollTimerRef.current !== null) window.clearTimeout(autoScrollTimerRef.current);
    autoScrollTimerRef.current = null;
  };
  const finishTimingGesture = (pointerID?: number, releaseCapture = true) => {
    const activePointerID = canvasPointerIDRef.current;
    if (activePointerID === null || (pointerID !== undefined && activePointerID !== pointerID)) return;
    canvasPointerIDRef.current = null;
    draggingRef.current = null;
    autoCommitGestureRef.current = false;
    autoCommitTimingHistoryRef.current = false;
    stopAutoScroll();
    setDragging(false);
    if (releaseCapture && areaRef.current?.hasPointerCapture(activePointerID))
      areaRef.current.releasePointerCapture(activePointerID);
  };
  const finishMiddleSeek = (pointerID?: number, releaseCapture = true) => {
    const activePointerID = middleSeekPointerIDRef.current;
    if (activePointerID === null || (pointerID !== undefined && activePointerID !== pointerID)) return;
    middleSeekPointerIDRef.current = null;
    if (releaseCapture && areaRef.current?.hasPointerCapture(activePointerID))
      areaRef.current.releasePointerCapture(activePointerID);
  };
  const finishKaraokeBoundaryDrag = (pointerID?: number, releaseCapture = true) => {
    const activePointerID = karaokeBoundaryDragRef.current?.pointerID ?? null;
    if (activePointerID === null || (pointerID !== undefined && activePointerID !== pointerID)) return;
    karaokeBoundaryDragRef.current = null;
    autoCommitGestureRef.current = false;
    autoCommitKaraokeHistoryRef.current = false;
    setKaraokeBoundaryDragging(false);
    setPointerHover(null);
    if (releaseCapture && areaRef.current?.hasPointerCapture(activePointerID))
      areaRef.current.releasePointerCapture(activePointerID);
  };
  const finishRulerPan = (pointerID?: number, releaseCapture = true) => {
    const drag = rulerDragRef.current;
    if (!drag || (pointerID !== undefined && drag.pointerID !== pointerID)) return;
    rulerDragRef.current = null;
    if (releaseCapture && drag.target.hasPointerCapture(drag.pointerID))
      drag.target.releasePointerCapture(drag.pointerID);
  };
  const finishPointerGestures = () => {
    finishTimingGesture();
    finishMiddleSeek();
    finishKaraokeBoundaryDrag();
    finishRulerPan();
  };
  const autoScroll = () => {
    const drag = draggingRef.current;
    if (!drag || !isAegAudioDragMarkerOutsideViewport(document, state, drag, rangeRef.current, editingBounds)) {
      stopAutoScroll();
      return;
    }
    if (autoScrollTimerRef.current !== null) return;
    // Aeg's one-shot timer reveals the marker's current absolute time without
    // turning a stationary screen coordinate into another timing edit.
    autoScrollTimerRef.current = window.setTimeout(() => {
      autoScrollTimerRef.current = null;
      const currentDrag = draggingRef.current;
      if (!currentDrag || !isAegAudioDragMarkerOutsideViewport(document, state, currentDrag, rangeRef.current, editingBounds)) return;
      const visible = rangeRef.current;
      const next = revealAegAudioDragMarker(document, state, currentDrag, visible,
        durationRef.current || Infinity, editingBounds);
      if (next.start === visible.start) return;
      redraw(value => value + 1);
    }, 50);
  };

  useEffect(() => () => stopAutoScroll(), []);
  const moveAudioLine = useCallback((delta: number, karaokeEdge?: "first" | "last"): boolean => {
    const previousEventID = state.activeEventID;
    const visibleBeforeMove = rangeRef.current;
    const event = moveAegAudioWorkspace(document, state, delta);
    if (!event || event.id === previousEventID) {
      pendingKaraokeNavigationRef.current = null;
      return false;
    }
    pinAegAudioViewport(state, visibleBeforeMove);
    if (aegAudioOptionsStore.get().autoScroll)
      scrollAegAudioToActiveLine(state, visibleBeforeMove, durationRef.current, editingBounds);
    pendingKaraokeNavigationRef.current = karaokeEdge ? { eventID: event.id, edge: karaokeEdge } : null;
    onActive(event);
    redraw(value => value + 1);
    return true;
  }, [document, editingBounds.start, editingBounds.end, onActive, state]);
  const choose = useCallback((delta: number) => moveAudioLine(delta), [moveAudioLine]);
  const navigateAudioUnit = useCallback((delta: number) => {
    if (karaokeMode && visibleKaraokeDraft) {
      const nextSyllable = karaokeSelectedIndex + delta;
      if (nextSyllable >= 0 && nextSyllable < visibleKaraokeDraft.syllables.length) {
        selectKaraokeSyllable(nextSyllable, true);
        return;
      }
      if (!moveAudioLine(delta, delta < 0 ? "last" : "first"))
        selectKaraokeSyllable(karaokeSelectedIndex, true);
      return;
    }
    choose(delta);
  }, [choose, karaokeMode, karaokeSelectedIndex, moveAudioLine, selectKaraokeSyllable, visibleKaraokeDraft]);
  const hasVisibleEvents = aegAudioEventsInRange(document, state.editingRange, state.visibleEventIDs).length > 0;
  useEffect(() => {
    const dispose = [
      registerAegCommandHandler("time/prev", { execute: () => navigateAudioUnit(-1), enabled: () => hasVisibleEvents }),
      registerAegCommandHandler("time/next", { execute: () => navigateAudioUnit(1), enabled: () => hasVisibleEvents }),
    ];
    return () => dispose.forEach(stop => stop());
  }, [hasVisibleEvents, navigateAudioUnit]);
  const pendingTimingChanges = hasAegAudioDraftChanges(document, state);
  const commitTiming = useCallback((historyAlreadyRecorded = false, silent = false): AegAudioTimingCommitResult => {
    const prepared = prepareAegAudioDraftCommit(document, state);
    if (!prepared.ok) {
      toast(prepared.message, true);
      return { ok: false, historyRecorded: false };
    }
    const historyRecorded = prepared.updates.length > 0;
    if (historyRecorded && !historyAlreadyRecorded) onBeforeCommit();
    const pairedTimeSyncEventIDs = new Set(state.pairedTimeSyncEventIDs);
    const events = applyAegAudioDraft(document, state, prepared);
    if (events.length) {
      const event = events.find(candidate => candidate.id === state.activeEventID) ?? events[0];
      onCommitted(events, new Set(events.map(candidate => candidate.id).filter(id => pairedTimeSyncEventIDs.has(id))));
      if (!silent) toast(`已提交当前 Event 的时间：${event.fields.start} — ${event.fields.end}`);
    }
    redraw(value => value + 1);
    return { ok: true, historyRecorded };
  }, [document, onBeforeCommit, onCommitted, state]);
  const autoCommitTiming = useCallback((): boolean => {
    const gestureActive = canvasPointerIDRef.current !== null;
    const result = commitTiming(gestureActive && autoCommitTimingHistoryRef.current, true);
    if (gestureActive && result.ok && result.historyRecorded) autoCommitTimingHistoryRef.current = true;
    else if (!gestureActive) autoCommitTimingHistoryRef.current = false;
    return result.ok;
  }, [commitTiming]);
  audioTimingCommitRef.current = () => commitTiming().ok;
  const commit = useCallback(() => {
    if (!audioTimingAvailableRef.current || !canCommitKaraoke()) return false;
    const autoAdvance = aegAudioOptionsStore.get().nextLineOnCommit;
    const replayFinalAfterRebuild = autoAdvance && karaokeMode && karaokeDirty
      && !!activeEventID && !!visibleKaraokeDraft?.syllables.length;
    if (replayFinalAfterRebuild)
      pendingKaraokeNavigationRef.current = { eventID: activeEventID, edge: "last" };
    const timingCommit = commitTiming();
    if (!timingCommit.ok || !commitKaraoke(timingCommit.historyRecorded)) {
      if (replayFinalAfterRebuild) pendingKaraokeNavigationRef.current = null;
      return false;
    }
    if (autoAdvance) {
      if (karaokeMode) {
        const moved = moveAudioLine(1, "first");
        if (!moved && visibleKaraokeDraft?.syllables.length) {
          if (replayFinalAfterRebuild && activeEventID)
            pendingKaraokeNavigationRef.current = { eventID: activeEventID, edge: "last" };
          else selectKaraokeSyllable(visibleKaraokeDraft.syllables.length - 1, true);
        }
      } else onNextLine();
    }
    return true;
  }, [canCommitKaraoke, commitKaraoke, commitTiming, karaokeMode, moveAudioLine, onNextLine,
    activeEventID, karaokeDirty, selectKaraokeSyllable, visibleKaraokeDraft]);
  const submitKaraoke = useCallback((): boolean => {
    if (!karaokeDirty || !canCommitKaraoke()) return false;
    let historyAlreadyRecorded = false;
    if (pendingTimingChanges) {
      if (!audioTimingAvailableRef.current) return false;
      const timingCommit = commitTiming();
      if (!timingCommit.ok) return false;
      historyAlreadyRecorded = timingCommit.historyRecorded;
    }
    return commitKaraoke(historyAlreadyRecorded);
  }, [canCommitKaraoke, commitKaraoke, commitTiming, karaokeDirty, pendingTimingChanges]);
  useEffect(() => registerAegCommandHandler("audio/commit", {
    execute: () => { commit(); },
    enabled: () => audioTimingAvailableRef.current,
  }), [commit]);
  useEffect(() => {
    const currentPreviewRanges = () => aegAudioSelectionPreviewRanges(
      primaryPreviewRangeRef.current, durationRef.current);
    const playPreview = (kind: "before" | "after" | "begin" | "end" | "toEnd") => {
      if (!audioAvailableRef.current) return;
      const range = currentPreviewRanges()[kind];
      if (kind === "end") audioPlaybackController.playPrimaryPreviewRange(range);
      else audioPlaybackController.playFixedRange(range);
    };
    const canPreview = (kind: "before" | "after" | "begin" | "end" | "toEnd") =>
      audioAvailableRef.current && !!currentPreviewRanges()[kind];
    const canEditActiveLine = () => audioTimingAvailableRef.current && !!state.activeEventID
      && document.events.some(event => event.id === state.activeEventID);
    const locateSelection = () => {
      if (scrollAegAudioToActiveLine(state, rangeRef.current, durationRef.current, editingBounds))
        redraw(value => value + 1);
    };
    const scrollAudio = (direction: -1 | 1) => {
      const visible = rangeRef.current;
      const pixels = areaRef.current?.getBoundingClientRect().width ?? width;
      const requestedStart = visible.start + direction * 128 * visible.duration / Math.max(1, pixels);
      scrollAegAudioViewportTo(state, visible, durationRef.current,
        requestedStart, editingBounds);
      redraw(value => value + 1);
    };
    const toggleOption = (key: "autoScroll" | "autoCommit" | "nextLineOnCommit") => {
      const current = aegAudioOptionsStore.get();
      setAegAudioOptions({ ...current, [key]: !current[key] });
    };
    const fineCommands: AegCommandID[] = [
      "time/length/decrease", "time/length/decrease/shift", "time/length/increase", "time/length/increase/shift",
      "time/start/decrease", "time/start/increase",
    ];
    const adjustTiming = (id: AegCommandID) => {
      const decreasing = id.includes("decrease");
      const delta = decreasing ? -1 : 1;
      if (karaokeModeRef.current) {
        const draft = karaokeDraftRef.current;
        if (!draft) return;
        const length = id.startsWith("time/length/");
        const next = adjustAegKaraokeTiming(draft, karaokeSelectedIndexRef.current,
          length ? "length" : "start", delta, id.endsWith("/shift"));
        if (next === draft) return;
        setKaraokeDraft(next);
        setKaraokeDirty(true);
        if (aegAudioOptionsStore.get().autoCommit) {
          const gestureActive = karaokeBoundaryDragRef.current !== null;
          if (gestureActive) autoCommitGestureRef.current = true;
          const historyAlreadyRecorded = gestureActive && autoCommitKaraokeHistoryRef.current;
          if (commitKaraokeDraft(next, historyAlreadyRecorded) && gestureActive)
            autoCommitKaraokeHistoryRef.current = true;
        }
      } else {
        state.draft = adjustAegDialogueTiming(state.draft,
          id.startsWith("time/start/") ? "start" : "end", delta);
        reconcileAegAudioLeadSyncOptIn(state);
        redraw(value => value + 1);
        if (aegAudioOptionsStore.get().autoCommit) {
          autoCommitGestureRef.current = canvasPointerIDRef.current !== null;
          autoCommitTiming();
        }
      }
    };
    const canAdjust = (id: AegCommandID) => {
      if (!canEditActiveLine()) return false;
      if (!karaokeModeRef.current) return true;
      const draft = karaokeDraftRef.current;
      if (!draft?.syllables.length) return false;
      const selected = karaokeSelectedIndexRef.current;
      return id.startsWith("time/start/") ? selected > 0 : selected < draft.syllables.length - 1;
    };
    const dispose = [
      registerAegCommandHandler("audio/play/selection/before", {
        execute: () => playPreview("before"), enabled: () => canPreview("before"),
      }),
      registerAegCommandHandler("audio/play/selection/after", {
        execute: () => playPreview("after"), enabled: () => canPreview("after"),
      }),
      registerAegCommandHandler("audio/play/selection/begin", {
        execute: () => playPreview("begin"), enabled: () => canPreview("begin"),
      }),
      registerAegCommandHandler("audio/play/selection/end", {
        execute: () => playPreview("end"), enabled: () => canPreview("end"),
      }),
      registerAegCommandHandler("audio/play/to_end", {
        execute: () => playPreview("toEnd"), enabled: () => canPreview("toEnd"),
      }),
      registerAegCommandHandler("audio/go_to", { execute: locateSelection, enabled: canEditActiveLine }),
      registerAegCommandHandler("audio/scroll/left", {
        execute: () => scrollAudio(-1), enabled: () => audioTimingAvailableRef.current,
      }),
      registerAegCommandHandler("audio/scroll/right", {
        execute: () => scrollAudio(1), enabled: () => audioTimingAvailableRef.current,
      }),
      registerAegCommandHandler("audio/opt/autoscroll", {
        execute: () => toggleOption("autoScroll"), checked: () => aegAudioOptionsStore.get().autoScroll,
      }),
      registerAegCommandHandler("audio/opt/autocommit", {
        execute: () => toggleOption("autoCommit"), checked: () => aegAudioOptionsStore.get().autoCommit,
      }),
      registerAegCommandHandler("audio/opt/autonext", {
        execute: () => toggleOption("nextLineOnCommit"), checked: () => aegAudioOptionsStore.get().nextLineOnCommit,
      }),
      ...fineCommands.map(id => registerAegCommandHandler(id, {
        execute: () => adjustTiming(id), enabled: () => canAdjust(id),
      })),
    ];
    return () => dispose.forEach(stop => stop());
  }, [activeEventID, audioPlaybackController, audioTimingAvailable, autoCommitTiming, commitKaraokeDraft,
    document, editingBounds.start, editingBounds.end, karaokeTargetEditable, state, width]);
  useEffect(() => {
    const canEditActiveLine = () => audioTimingAvailableRef.current && !!state.activeEventID
      && document.events.some(event => event.id === state.activeEventID);
    const adjust = (edge: "in" | "out" | "both") => {
      const options = aegAudioOptionsStore.get();
      if (!applyAegAudioLead(state, edge, options.leadInMs, options.leadOutMs)) return;
      const currentKaraokeDraft = karaokeDraftRef.current;
      if (karaokeModeRef.current && currentKaraokeDraft) {
        const adjustsStart = edge === "in" || edge === "both";
        const adjustsEnd = edge === "out" || edge === "both";
        const startTime = adjustsStart ? state.draft.start : currentKaraokeDraft.startTime;
        const endTime = adjustsEnd ? state.draft.end : currentKaraokeDraft.endTime;
        // Native ApplyLead calls Karaoke::SetLineTimes: keep internal boundaries and clip to the new outer range.
        const nextKaraokeDraft = setAegKaraokeLineTimes(currentKaraokeDraft, startTime, endTime);
        setKaraokeDraft(nextKaraokeDraft);
        if (currentKaraokeDraft.syllables.length) {
          setKaraokeDirty(true);
          if (aegAudioOptionsStore.get().autoCommit) {
            const timingCommit = commitTiming(false, true);
            if (timingCommit.ok) commitKaraokeDraft(nextKaraokeDraft, timingCommit.historyRecorded);
          }
        } else if (aegAudioOptionsStore.get().autoCommit) autoCommitTiming();
      } else if (aegAudioOptionsStore.get().autoCommit) {
        autoCommitTiming();
      }
      redraw(value => value + 1);
    };
    const dispose = [
      registerAegCommandHandler("time/lead/in", { execute: () => adjust("in"), enabled: canEditActiveLine }),
      registerAegCommandHandler("time/lead/out", { execute: () => adjust("out"), enabled: canEditActiveLine }),
      registerAegCommandHandler("time/lead/both", { execute: () => adjust("both"), enabled: canEditActiveLine }),
    ];
    return () => dispose.forEach(stop => stop());
  }, [autoCommitTiming, commitKaraokeDraft, commitTiming, document, state]);
  useEffect(() => {
    const dispose = [
      registerAegCommandHandler("audio/view/waveform", {
        execute: () => setView("wave"),
        checked: () => view === "wave",
      }),
      registerAegCommandHandler("audio/view/spectrum", {
        execute: () => setView("spectrum"),
        checked: () => view === "spectrum",
      }),
      registerAegCommandHandler("audio/opt/spectrum", {
        execute: () => setView(current => current === "spectrum" ? "wave" : "spectrum"),
        checked: () => view === "spectrum",
      }),
    ];
    return () => dispose.forEach(stop => stop());
  }, [view]);
  const pct = (time: number) => `${Math.max(0, Math.min(100, (time - range.start) / range.duration * 100))}%`;
  const unclippedPct = (time: number) => (time - range.start) / range.duration * 100;
  const selectionVisible = state.draft.start <= state.draft.end
    && state.draft.end >= range.start && state.draft.start <= range.end;
  const selectionStart = Math.max(state.draft.start, range.start);
  const selectionEnd = Math.min(state.draft.end, range.end);
  const selectionStartVisible = state.draft.start >= range.start && state.draft.start <= range.end;
  const selectionEndVisible = state.draft.end >= range.start && state.draft.end <= range.end;
  // The primary event marker owns an endpoint when it coincides with the selection.
  const hasPrimaryBoundary = (edge: "start" | "end", time: number) => renderPlan.lineMarkers.some(marker =>
    marker.eventID === state.activeEventID && marker.edge === edge && marker.state === "primary" && marker.time === time);
  const selectionStartChromeVisible = selectionStartVisible && !hasPrimaryBoundary("start", state.draft.start);
  const selectionEndChromeVisible = selectionEndVisible && !hasPrimaryBoundary("end", state.draft.end);
  const selectionClassName = [
    "aeg-audio-selection",
    selectionStartChromeVisible && "has-start",
    selectionEndChromeVisible && "has-end",
  ].filter(Boolean).join(" ");
  const totalDuration = duration > 0 && Number.isFinite(duration) ? duration : Math.max(range.end, range.duration);
  const scopeDuration = Math.max(range.duration, t1 - t0);
  const maximumScrollOffset = Math.max(0, scopeDuration - range.duration);
  const maximumScrollStart = Math.max(t0, t1 - range.duration);
  const scrollbarThumbWidthAt = (trackWidth: number) =>
    Math.min(trackWidth, Math.max(10, trackWidth * range.duration / scopeDuration));
  const scrollbarThumbWidth = scrollbarThumbWidthAt(width);
  const scrollbarThumbLeft = maximumScrollOffset > 0
    ? Math.max(0, Math.min(width - scrollbarThumbWidth,
      (range.start - t0) / maximumScrollOffset * (width - scrollbarThumbWidth)))
    : 0;
  const scrollScrollbarToPointer = (clientX: number) => {
    const track = scrollbarRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    const trackWidth = Math.max(1, rect.width);
    const thumbWidth = scrollbarThumbWidthAt(trackWidth);
    const travel = Math.max(0, trackWidth - thumbWidth);
    const fraction = travel > 0 ? (clientX - rect.left - thumbWidth / 2) / travel : 0;
    scrollAegAudioViewportTo(state, rangeRef.current, durationRef.current || totalDuration,
      t0 + Math.max(0, Math.min(1, fraction)) * maximumScrollOffset, editingBounds);
    redraw(value => value + 1);
  };
  const handleCanvasWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const deltaX = aegAudioWheelPixels(event.deltaX, event.deltaMode, rect.width);
    const deltaY = aegAudioWheelPixels(event.deltaY, event.deltaMode, rect.width);
    const horizontal = Math.abs(deltaX) > Math.abs(deltaY);
    const modified = event.ctrlKey;
    event.preventDefault();
    const zoom = aegAudioWheelZoomTransition(-deltaY, wheelZoomRemainderRef.current, modified, horizontal);
    wheelZoomRemainderRef.current = zoom.remainder;
    if (modified) {
      if (horizontal) return;
      if (zoom.steps) {
        const anchor = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
        zoomTo(aegHorizontalZoomSliderAfterSteps(actualHorizontalZoomPosition, zoom.steps), anchor);
      }
      return;
    }
    const pixels = horizontal ? deltaX : deltaY;
    if (!pixels) return;
    scrollAegAudioViewportTo(state, rangeRef.current, durationRef.current || totalDuration,
      rangeRef.current.start + pixels * rangeRef.current.duration / Math.max(1, rect.width), editingBounds);
    redraw(value => value + 1);
  };
  const handleScrollbarKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = range.start - range.duration * .1;
    else if (event.key === "ArrowRight") next = range.start + range.duration * .1;
    else if (event.key === "PageUp") next = range.start - range.duration * .9;
    else if (event.key === "PageDown") next = range.start + range.duration * .9;
    else if (event.key === "Home") next = t0;
    else if (event.key === "End") next = maximumScrollStart;
    if (next === null) return;
    event.preventDefault();
    scrollAegAudioViewportTo(state, range, duration || totalDuration, next, editingBounds);
    redraw(value => value + 1);
  };

  const playbackButton = (id: AegCommandID, label: string, content: React.ReactNode) => {
    const command = AEG_COMMANDS.find(candidate => candidate.id === id);
    const shortcut = command ? aegCommandShortcutHint(command, shortcuts) : "";
    return <button type="button" className="aeg-audio-playback-command" key={id}
      aria-label={label} title={shortcut ? `${label} (${shortcut})` : label}
      disabled={!aegCommandState(id).enabled}
      onClick={() => executeAegCommand(id)}>{content}</button>;
  };
  const autoOptionButton = (id: AegCommandID, label: string, icon: Extract<AegAudioIconName, "auto-check" | "next-auto" | "scroll-auto">) => {
    const state = aegCommandState(id);
    return <button type="button" className="aeg-audio-playback-command aeg-audio-icon-button aeg-audio-auto-option" key={id}
      aria-label={label} aria-pressed={state.checked} title={label} disabled={!state.enabled}
      onClick={() => executeAegCommand(id)}><AegAudioIcon name={icon} /></button>;
  };
  const cancelKaraoke = () => {
    setKaraokeTagMenu(null);
    initializeKaraokeDraft();
  };
  const splitKaraokeSyllableAt = (syllableIndex: number, characterIndex: number) => {
    const syllable = visibleKaraokeDraft?.syllables[syllableIndex];
    if (!syllable) return;
    const glyphCount = aegKaraokeStripGlyphs(syllable.text).length;
    if (characterIndex < 0 || characterIndex > glyphCount) return;
    updateKaraokeDraft(draft => splitAegKaraokeSyllable(draft, syllableIndex, characterIndex));
    setKaraokeSelectedIndex(syllableIndex + 1);
  };
  const mergeKaraokeBoundary = (rightSyllableIndex: number) => {
    if (!visibleKaraokeDraft) return;
    updateKaraokeDraft(draft => mergeAegKaraokeSyllable(draft, rightSyllableIndex));
    setKaraokeSelectedIndex(Math.max(0, rightSyllableIndex - 1));
  };
  const addEmptyKaraokeSyllable = (rightSyllableIndex: number) => {
    if (!visibleKaraokeDraft) return;
    updateKaraokeDraft(draft => insertAegKaraokeEmptySyllable(draft, rightSyllableIndex));
    setKaraokeSelectedIndex(rightSyllableIndex);
  };
  const karaokeButtonEnabled = karaokeMode || (!!activeEventID && karaokeTargetEditable);

  return <section className="aeg-audio-pane" aria-label="Aeg 音频工作区">
    <div className="aeg-audio-main">
      <div className="aeg-audio-view">
    <div className={"aeg-audio-canvas" + (dragging ? " is-dragging" : "")
      + ((pointerHover?.boundary && !dragging) || karaokeBoundaryDragging ? " is-boundary-hover" : "")}
      role="group" aria-label="音频时间选区"
      ref={areaRef} tabIndex={0} onContextMenu={event => event.preventDefault()} onWheel={handleCanvasWheel}
      onPointerEnter={event => {
        if (audioOptions.autoFocus && event.pointerType !== "touch") event.currentTarget.focus({ preventScroll: true });
      }}
      onPointerLeave={() => setPointerHover(null)}
      onPointerDown={event => {
        event.currentTarget.focus();
        if (event.button === 1) {
          event.preventDefault();
          finishTimingGesture();
          finishRulerPan();
          finishMiddleSeek();
          middleSeekPointerIDRef.current = event.pointerId;
          event.currentTarget.setPointerCapture(event.pointerId);
          seek(timeAt(event.clientX));
          return;
        }
        if (event.button !== 0 && event.button !== 2) return;
        finishMiddleSeek();
        finishRulerPan();
        const pointerTime = timeAt(event.clientX);
        if (karaokeMode && visibleKaraokeDraft) {
          event.preventDefault();
          finishTimingGesture();
          if (event.button === 2) {
            selectKaraokeSyllable(karaokeSyllableAt(pointerTime), true);
            redraw(value => value + 1);
            return;
          }
          const boundary = karaokeBoundaryAt(pointerTime);
          if (boundary !== null) {
            autoCommitGestureRef.current = audioOptions.autoCommit;
            autoCommitKaraokeHistoryRef.current = false;
            karaokeBoundaryDragRef.current = {
              pointerID: event.pointerId, leftSyllableIndex: boundary,
              shiftFollowing: event.ctrlKey || event.metaKey,
            };
            setKaraokeBoundaryDragging(true);
            setKaraokeSelectedIndex(boundary);
            setPointerHover(null);
            event.currentTarget.setPointerCapture(event.pointerId);
            return;
          }
          selectKaraokeSyllable(karaokeSyllableAt(pointerTime));
          redraw(value => value + 1);
          return;
        }
        pinAegAudioViewport(state, range);
        const rect = event.currentTarget.getBoundingClientRect();
        const distance = snapDistance();
        autoCommitGestureRef.current = audioOptions.autoCommit;
        autoCommitTimingHistoryRef.current = false;
        const drag = beginAegAudioPointerGesture(document, state, {
          button: event.button === 2 ? "right" : "left",
          time: videoTimingPrecision(pointerTime),
          hitDistance: aegAudioSnapDistanceSeconds(rangeRef.current.duration, rect.width, 8),
          snapEnabled: audioOptions.snapEnabled,
          selectedEventIDs,
          ctrlKey: event.ctrlKey || event.metaKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          getSnapTargets: snapTargets,
          snapDistance: distance,
        });
        draggingRef.current = drag;
        if (drag) {
          canvasPointerIDRef.current = event.pointerId;
          setPointerHover(null);
          event.currentTarget.setPointerCapture(event.pointerId);
          if (audioOptions.autoCommit) autoCommitTiming();
        } else {
          autoCommitGestureRef.current = false;
        }
        setDragging(!!drag);
        redraw(value => value + 1);
      }}
      onPointerMove={event => {
        if (middleSeekPointerIDRef.current === event.pointerId) {
          if (event.buttons & 4) seek(timeAt(event.clientX));
          else finishMiddleSeek(event.pointerId);
          return;
        }
        const karaokeDrag = karaokeBoundaryDragRef.current;
        if (karaokeDrag?.pointerID === event.pointerId) {
          updateKaraokeDraft(draft => moveAegKaraokeBoundary(
            draft, karaokeDrag.leftSyllableIndex, timeAt(event.clientX, false), karaokeDrag.shiftFollowing));
          redraw(value => value + 1);
          return;
        }
        if (canvasPointerIDRef.current !== null && canvasPointerIDRef.current !== event.pointerId) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const drag = draggingRef.current;
        if (!drag) {
          const time = timeAt(event.clientX);
          if (karaokeMode && visibleKaraokeDraft) {
            setPointerHover({ time, boundary: karaokeBoundaryAt(time) !== null });
            return;
          }
          setPointerHover({
            time,
            boundary: event.altKey || hitAegAudioBoundary(time, state.draft,
              aegAudioSnapDistanceSeconds(rangeRef.current.duration, rect.width, 8)) !== null,
          });
          return;
        }
        moveAegAudioPointerGesture(document, state, drag, {
          time: videoTimingPrecision(timeAt(event.clientX, false)),
          getSnapTargets: snapTargets,
          snapDistance: snapDistance(),
          snapEnabled: audioOptions.snapEnabled,
          shiftKey: event.shiftKey,
        });
        if (aegAudioOptionsStore.get().autoCommit) autoCommitTiming();
        autoScroll();
        redraw(value => value + 1);
      }}
      onPointerUp={event => {
        if (middleSeekPointerIDRef.current === event.pointerId) finishMiddleSeek(event.pointerId);
        else {
          const karaokeBoundaryWasDragging = karaokeBoundaryDragRef.current?.pointerID === event.pointerId;
          finishKaraokeBoundaryDrag(event.pointerId);
          finishTimingGesture(event.pointerId);
          if (karaokeBoundaryWasDragging) {
            const bounds = event.currentTarget.getBoundingClientRect();
            if (event.clientX >= bounds.left && event.clientX <= bounds.right
              && event.clientY >= bounds.top && event.clientY <= bounds.bottom) {
              const time = timeAt(event.clientX);
              setPointerHover({ time, boundary: karaokeBoundaryAt(time) !== null });
            } else setPointerHover(null);
          }
        }
      }}
      onPointerCancel={event => {
        finishMiddleSeek(event.pointerId);
        finishKaraokeBoundaryDrag(event.pointerId);
        finishTimingGesture(event.pointerId);
        setPointerHover(null);
      }}
      onLostPointerCapture={event => {
        finishMiddleSeek(event.pointerId, false);
        finishKaraokeBoundaryDrag(event.pointerId, false);
        finishTimingGesture(event.pointerId, false);
      }}>
      <canvas ref={canvasRef} />
      {pointerGuideFraction !== null && <i aria-hidden="true" className="aeg-audio-pointer-guide"
        style={{ left: `${pointerGuideFraction * 100}%` }} />}
      {pointerGuideFraction !== null && pointerHover && <output aria-label="指针时间" className="aeg-audio-pointer-time"
        style={{ left: `clamp(32px, ${pointerGuideFraction * 100}%, calc(100% - 32px))` }}>
        {formatAegAssTime(pointerHover.time)}
      </output>}
      {renderPlan.secondMarkers.map(time => <i key={`second:${time}`} aria-hidden="true" className="aeg-audio-second-marker"
        style={{ left: pct(time) }} />)}
      {renderPlan.lineMarkers.map(marker => <i key={`${marker.eventID}:${marker.edge}`} aria-hidden="true"
        className={`aeg-audio-event-boundary ${marker.edge} ${marker.state}${marker.comment ? " comment" : ""}`}
        style={{ left: pct(marker.time) }} />)}
      {videoFrameRanges.map(frame => {
        const start = Math.max(range.start, physicalVideoStart, frame.start);
        const end = Math.min(range.end, physicalVideoEnd, frame.end);
        return end > start && <i key={frame.kind} aria-hidden="true" className={`aeg-audio-video-frame-range ${frame.kind}`}
          style={{ left: pct(start), width: `${(end - start) / range.duration * 100}%` }} />;
      })}
      {visibleVideoPosition !== null && <i aria-hidden="true" className="aeg-audio-video-position-marker"
        style={{ left: pct(visibleVideoPosition) }} />}
      {renderPlan.keyframes.map(time => <i key={`keyframe:${time}`} aria-hidden="true" className="aeg-audio-keyframe"
        style={{ left: pct(time) }} />)}
      <div className="aeg-audio-ruler" aria-label="音频时间刻度"
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          finishTimingGesture();
          finishMiddleSeek();
          finishRulerPan();
          const visible = rangeRef.current;
          pinAegAudioViewport(state, visible);
          rulerDragRef.current = { pointerID: event.pointerId, clientX: event.clientX,
            start: visible.start, duration: visible.duration, target: event.currentTarget };
          areaRef.current?.focus();
          setPointerHover(null);
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const drag = rulerDragRef.current;
          if (!drag || drag.pointerID !== event.pointerId) return;
          event.preventDefault();
          event.stopPropagation();
          const rect = areaRef.current?.getBoundingClientRect();
          if (!rect) return;
          const duration = durationRef.current || totalDuration;
          const visible = scrollAegAudioViewportTo(state,
            { start: drag.start, end: drag.start + drag.duration }, duration,
            drag.start - (event.clientX - drag.clientX) * drag.duration / Math.max(1, rect.width), editingBounds);
          drag.start = visible.start;
          drag.clientX = event.clientX;
          redraw(value => value + 1);
        }}
        onPointerUp={event => {
          if (rulerDragRef.current?.pointerID !== event.pointerId) return;
          event.preventDefault();
          event.stopPropagation();
          finishRulerPan(event.pointerId);
        }}
        onPointerCancel={event => finishRulerPan(event.pointerId)}
        onLostPointerCapture={event => finishRulerPan(event.pointerId, false)}>
        {ticks.map(tick => <span key={tick.time} className={tick.major ? "major" : "minor"} style={{ left: pct(tick.time) }}>{tick.label}</span>)}
      </div>
      {selectionVisible && <div className={selectionClassName} style={{ left: pct(selectionStart), width: `calc(${pct(selectionEnd)} - ${pct(selectionStart)})` }}>
        {selectionStartChromeVisible && <i className="start" />}{selectionEndChromeVisible && <i className="end" />}
      </div>}
      {visiblePlayhead !== null && <button type="button" className="aeg-audio-playhead" aria-label="跳到播放头" style={{ left: pct(visiblePlayhead) }}
        onClick={() => { seek(visiblePlayhead); setPlaying(!playStore.get().playing); }} />}
      {visibleKaraokeDraft && <div className="aeg-karaoke-overlay" aria-label="卡拉 OK 音节时间">
        {visibleKaraokeDraft.syllables.map((syllable, index) => {
          if (syllable.endTime <= range.start || syllable.startTime >= range.end
            || syllable.endTime <= syllable.startTime) return null;
          return <button key={`syllable:${index}:${syllable.startTime}`} type="button"
            className={index === karaokeSelectedIndex ? "aeg-karaoke-wave-syllable is-selected" : "aeg-karaoke-wave-syllable"}
            // Keep the label anchored to its full timed syllable; the audio canvas clips the off-screen portion.
            style={{ left: `${unclippedPct(syllable.startTime)}%`,
              width: `${(syllable.endTime - syllable.startTime) / range.duration * 100}%` }}
            aria-label={`选择音节 ${index + 1}：${syllable.text || "空音节"}`}
            aria-pressed={index === karaokeSelectedIndex} title={`${syllable.text || "空音节"} · ${formatAegAssTime(syllable.startTime)} — ${formatAegAssTime(syllable.endTime)}`}
            onClick={() => selectKaraokeSyllable(index)}>{syllable.text}</button>;
        })}
        {visibleKaraokeDraft.syllables.slice(0, -1).map((syllable, index) => {
          const boundary = syllable.endTime;
          return boundary >= range.start && boundary <= range.end
            ? <i key={`boundary:${index}:${boundary}`} aria-hidden="true" className="aeg-karaoke-boundary"
              style={{ left: pct(boundary) }} />
            : null;
        })}
      </div>}
    </div>
      <div ref={scrollbarRef} className="aeg-audio-scrollbar" role="scrollbar" tabIndex={0}
        aria-label="音频水平滚动条" aria-orientation="horizontal"
        aria-valuemin={0} aria-valuemax={Math.round(maximumScrollStart * 1000)}
        aria-valuenow={Math.round(range.start * 1000)} aria-valuetext={formatAegAssTime(range.start)}
        onKeyDown={handleScrollbarKey}
        onPointerDown={event => {
          if (event.button !== 0) return;
          scrollbarDragRef.current = event.pointerId;
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          scrollScrollbarToPointer(event.clientX);
        }}
        onPointerMove={event => {
          if (scrollbarDragRef.current === event.pointerId) scrollScrollbarToPointer(event.clientX);
        }}
        onPointerUp={event => {
          scrollbarDragRef.current = null;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => { scrollbarDragRef.current = null; }}>
        <span aria-hidden="true" className="aeg-audio-scrollbar-thumb"
          style={{ left: scrollbarThumbLeft, width: scrollbarThumbWidth }} />
      </div>
      </div>
      <div className="aeg-audio-slider-rail">
        <label title="水平缩放" className="aeg-audio-slider horizontal">
          <AegAudioIcon name="zoom-x" className="aeg-audio-slider-icon" />
          <input aria-label="水平缩放" type="range" min="-50" max="30" value={aegHorizontalZoomSliderValue(actualHorizontalZoomPosition)}
            onChange={event => zoomTo(aegHorizontalZoomSliderValue(Number(event.target.value)),
              aegAudioZoomAnchorFraction(pointerHover?.time ?? null, rangeRef.current))} />
          <output>{Math.round(actualHorizontalZoomFactor)}%</output>
        </label>
        <div className="aeg-audio-slider-pair">
          <label title="垂直缩放" className="aeg-audio-slider inverse">
            <AegAudioIcon name="zoom-y" className="aeg-audio-slider-icon" />
            <input aria-label="垂直缩放" type="range" min="0" max="100" value={verticalZoom}
              onChange={event => {
                const position = Number(event.target.value);
                setVerticalZoom(position);
                setAegAudioOptions({ ...aegAudioOptionsStore.get(), verticalZoom: position });
              }} />
            <output>{verticalZoom}</output>
          </label>
          <label title="音量" className="aeg-audio-slider inverse">
            <AegAudioIcon name="speaker" className="aeg-audio-slider-icon" />
            <input aria-label="音量" aria-valuetext={`正常音量的 ${volumeDisplay}`} type="range" min="0" max="100" value={volume}
              onChange={event => {
                const position = Number(event.target.value);
                setVolume(position);
                setAegAudioOptions({ ...aegAudioOptionsStore.get(), volume: position });
              }} />
            <output>{volumeDisplay}</output>
          </label>
        </div>
      </div>
    </div>
    <div className="aeg-audio-toolbar" role="group" aria-label="音频工具栏">
      <div className="aeg-audio-toolbar-group" aria-label="行导航和播放">
        {playbackButton("time/prev", karaokeMode ? "上一音节" : "上一行", <AegAudioIcon name="prev" />)}
        {playbackButton("time/next", karaokeMode ? "下一音节" : "下一行", <AegAudioIcon name="next" />)}
        {playbackButton("audio/play/selection", "播放选区", <AegAudioIcon name="selection" />)}
        {playbackButton("audio/play/line", "播放当前行", <AegAudioIcon name="line" />)}
        {playbackButton("audio/stop", "停止音频播放", <AegAudioIcon name="stop" />)}
      </div>
      <div className="aeg-audio-toolbar-group extra-playback" aria-label="选区附近试听">
        {playbackButton("audio/play/selection/before", "播放选区前 500 毫秒", <AegAudioIcon name="preview-before" />)}
        {playbackButton("audio/play/selection/after", "播放选区后 500 毫秒", <AegAudioIcon name="preview-after" />)}
        {playbackButton("audio/play/selection/begin", "播放选区开头 500 毫秒", <AegAudioIcon name="preview-begin" />)}
        {playbackButton("audio/play/selection/end", "播放选区结尾 500 毫秒", <AegAudioIcon name="preview-end" />)}
        {playbackButton("audio/play/to_end", "从选区起点播放到文件结尾", <AegAudioIcon name="to-end" />)}
      </div>
      <div className="aeg-audio-toolbar-group aeg-audio-lead-group" aria-label="开始提前与结束延后">
        {playbackButton("time/lead/in", `添加开始提前（${audioOptions.leadInMs} 毫秒）`, <AegAudioIcon name="lead-in" />)}
        {playbackButton("time/lead/out", `添加结束延后（${audioOptions.leadOutMs} 毫秒）`, <AegAudioIcon name="lead-out" />)}
      </div>
      <div className="aeg-audio-toolbar-group" aria-label="提交与定位">
        <button type="button" className="btn primary aeg-audio-playback-command aeg-audio-icon-button"
          aria-label="提交当前音频时间" disabled={!aegCommandState("audio/commit").enabled}
          title={pendingTimingChanges
            ? "提交当前音频选区的开始/结束时间；是否前进由自动下一行设置决定"
            : "无改动时仍执行音频提交命令；是否前进由自动下一行设置决定"}
          onClick={() => executeAegCommand("audio/commit")}><AegAudioIcon name="commit" /></button>
        {playbackButton("audio/go_to", "定位到当前选区", <AegAudioIcon name="locate" />)}
      </div>
      <div className="aeg-audio-toolbar-group aeg-audio-auto-group" aria-label="自动选项">
        {autoOptionButton("audio/opt/autocommit", "自动提交", "auto-check")}
        {autoOptionButton("audio/opt/autonext", "提交后下一行", "next-auto")}
        {autoOptionButton("audio/opt/autoscroll", "自动滚动", "scroll-auto")}
      </div>
      <div className="aeg-audio-toolbar-group" aria-label="显示模式">
        <button type="button" className="aeg-audio-playback-command aeg-audio-icon-button"
          aria-label="频谱" aria-pressed={view === "spectrum"}
          title={view === "spectrum" ? "切换为波形" : "切换为频谱"}
          onClick={() => executeAegCommand("audio/opt/spectrum")}><AegAudioIcon name="spectrum" /></button>
      </div>
      <button type="button" className="aeg-audio-toolbar-more" aria-label="更多音频操作" title="更多音频操作"
        aria-haspopup="menu" onClick={event => {
          const autoOptionGroup = event.currentTarget.parentElement?.querySelector(".aeg-audio-auto-group");
          const narrowOptionsHidden = !!autoOptionGroup && getComputedStyle(autoOptionGroup).display === "none";
          const commands = narrowOptionsHidden
            ? [...audioToolbarOverflowCommands, ...audioToolbarOverflowAutoOptions] : audioToolbarOverflowCommands;
          const trigger = event.currentTarget;
          const menuItems = aegCommandContextItems(commands, true);
          const firstAction = menuItems.find(item => item !== "-");
          const items = menuItems.map(item => item === "-" ? item : {
            ...item, focusReturnTarget: trigger, focusOnOpen: item === firstAction,
          });
          showCtx(event, items, trigger, "start");
        }}>⋯</button>
      <div className="aeg-audio-toolbar-group aeg-audio-karaoke-group" aria-label="卡拉 OK">
        <button type="button" className="aeg-audio-playback-command aeg-audio-icon-button aeg-audio-karaoke-toggle"
          aria-label="卡拉 OK 模式" aria-pressed={karaokeMode} disabled={!karaokeButtonEnabled}
          title="切换卡拉 OK 模式" onClick={() => executeAegCommand("audio/karaoke")}><AegAudioIcon name="karaoke" /></button>
      </div>
      <div className="aeg-audio-info">
        <output aria-label="当前音频选区时间">{formatAegAssTime(state.draft.start)} — {formatAegAssTime(state.draft.end)}</output>
      </div>
    </div>
    {karaokeMode && <div className="aeg-karaoke-toolbar" aria-label="卡拉 OK 分音条">
        <div className="aeg-karaoke-strip-actions" aria-label="分音草稿操作">
          <button type="button" className="aeg-audio-playback-command aeg-audio-icon-button"
            aria-label="放弃本句未提交的修改" title="放弃本句未提交的修改" disabled={!visibleKaraokeDraft}
            onClick={cancelKaraoke}><AegAudioIcon name="close" /></button>
          <button type="button" className="btn primary aeg-audio-playback-command aeg-audio-icon-button"
            aria-label="提交分割，留在本句" title="提交分割，留在本句"
            disabled={!karaokeDirty || !visibleKaraokeDraft || !karaokeTargetEventID || karaokeTargetEventID !== activeEventID
              || !karaokeTargetEditable || !onKaraokeCommit || (pendingTimingChanges && !audioTimingAvailable)}
            onClick={submitKaraoke}><AegAudioIcon name="commit" /></button>
        </div>
        <div className="aeg-karaoke-lyrics-viewport">
        <div className="aeg-karaoke-lyrics" role="group"
          ref={karaokeLyricsRef} tabIndex={0}
          aria-label="歌词，点击字符间隙分音，点击分隔线合并，右键选标签类型"
          onPointerDown={event => {
            suppressKaraokeStripClickRef.current = false;
            if (event.button !== 0 || !visibleKaraokeDraft) return;
            const hit = karaokeStripHitAt(event.clientX, event.clientY);
            if (!hit) return;
            suppressKaraokeStripClickRef.current = true;
            performKaraokeStripHit(hit);
            setKaraokeStripHover(null);
          }}
          onClickCapture={event => {
            if (event.detail === 0 || !suppressKaraokeStripClickRef.current) return;
            event.preventDefault();
            event.stopPropagation();
            suppressKaraokeStripClickRef.current = false;
          }}
          onPointerMove={event => {
            updateKaraokeStripHoverAt(event.clientX, event.clientY);
          }}
          onPointerLeave={() => setKaraokeStripHover(null)}
          onPointerCancel={() => { suppressKaraokeStripClickRef.current = false; setKaraokeStripHover(null); }}
          onScroll={() => {
            drawKaraokeDividers();
            const hover = karaokeStripHover;
            if (!hover) return;
            updateKaraokeStripHoverAt(hover.clientX, hover.clientY);
          }}
          onContextMenu={event => {
            if (!visibleKaraokeDraft) return;
            event.preventDefault();
            setKaraokeTagMenu({ left: event.clientX, top: event.clientY });
          }}>
        <div className="aeg-karaoke-lyrics-content">
          <button type="button" className="aeg-karaoke-gap aeg-karaoke-edge-gap is-start"
            data-karaoke-split="true" data-syllable-index={0} data-character-index={0}
            aria-label="在音节开头分音" disabled={!visibleKaraokeDraft?.syllables.length}
            onClick={() => splitKaraokeSyllableAt(0, 0)} />
          {visibleKaraokeDraft?.syllables.map((syllable, index) => {
            const glyphs = aegKaraokeStripGlyphs(syllable.text);
            const timeLabel = `${formatAegAssTime(syllable.startTime)} 到 ${formatAegAssTime(syllable.endTime)}`;
            const boundaryOffset = (karaokeSyllableOffsets[index] ?? 0) + glyphs.length;
            const boundariesAtOffset = karaokeBoundaryOffsets.get(boundaryOffset) ?? [];
            const isLastBoundaryAtOffset = boundariesAtOffset.at(-1) === index + 1;
            const whitespaceOnly = /^\s+$/u.test(syllable.text);
            return <span className="aeg-karaoke-strip-unit" key={`syllable:${index}:${syllable.startTime}`}>
              <span className="aeg-karaoke-syllable-chip" data-syllable-index={index} data-tag-type={syllable.tagType}>
                {!glyphs.length && <button type="button" className="aeg-karaoke-empty-syllable"
                  aria-label={`音节 ${index + 1}：空音节，${timeLabel}`} aria-pressed={index === karaokeSelectedIndex}
                  onClick={() => selectKaraokeSyllable(index)} />}
                {glyphs.map((glyph, glyphIndex) => <span className="aeg-karaoke-glyph-wrapper" key={`glyph:${glyphIndex}`}>
                  <button type="button" className={index === karaokeSelectedIndex ? "aeg-karaoke-glyph is-selected" : "aeg-karaoke-glyph"}
                    aria-label={`音节 ${index + 1}：${/^\s+$/u.test(glyph) ? "空格" : glyph}，${timeLabel}`}
                    aria-pressed={index === karaokeSelectedIndex} onClick={() => selectKaraokeSyllable(index)}>{glyph}</button>
                  {!whitespaceOnly && glyphIndex < glyphs.length - 1 && <button type="button" className="aeg-karaoke-gap"
                    data-karaoke-split="true" data-syllable-index={index} data-character-index={glyphIndex + 1}
                    aria-label={`在第 ${glyphIndex + 1} 字后分音`}
                    onClick={() => splitKaraokeSyllableAt(index, glyphIndex + 1)} />}
                </span>)}
              </span>
              {index < visibleKaraokeDraft.syllables.length - 1 && <span className="aeg-karaoke-boundary-cell">
                <button type="button" className="aeg-karaoke-gap is-split" data-boundary-index={index + 1}
                  data-text-offset={boundaryOffset} aria-label={`移除第 ${index + 1} 条分隔线`}
                  onClick={() => mergeKaraokeBoundary(index + 1)} />
                {isLastBoundaryAtOffset && <button type="button" className="aeg-karaoke-gap is-empty"
                  data-empty-boundary-index={index + 1} data-text-offset={boundaryOffset}
                  aria-label="在此添加空音节"
                  onClick={() => addEmptyKaraokeSyllable(index + 1)} />}
              </span>}
            </span>;
          })}
          <button type="button" className="aeg-karaoke-gap aeg-karaoke-edge-gap is-end"
            data-karaoke-split="true" data-syllable-index={(visibleKaraokeDraft?.syllables.length ?? 1) - 1}
            data-character-index={visibleKaraokeDraft ? aegKaraokeStripGlyphs(visibleKaraokeDraft.syllables.at(-1)?.text ?? "").length : 0}
            aria-label="在音节末尾分音" disabled={!visibleKaraokeDraft?.syllables.length}
            onClick={() => {
              const lastIndex = (visibleKaraokeDraft?.syllables.length ?? 0) - 1;
              if (lastIndex >= 0) splitKaraokeSyllableAt(lastIndex,
                aegKaraokeStripGlyphs(visibleKaraokeDraft!.syllables[lastIndex].text).length);
            }} />
        </div>
        {karaokeStripHover && <i aria-hidden="true"
          className={`aeg-karaoke-hit-preview${karaokeStripHover.hit.kind === "merge" ? " is-merge" : ""}`}
          style={{ left: `${karaokeStripHover.left}px`, top: `${karaokeStripHover.top}px`, height: `${karaokeStripHover.height}px` }} />}
        </div>
        <canvas ref={karaokeDividerCanvasRef} className="aeg-karaoke-divider-canvas" aria-hidden="true" />
        </div>
      </div>}
    {karaokeTagMenu && visibleKaraokeDraft && <div ref={karaokeTagMenuRef} className="aeg-karaoke-tag-menu" role="menu"
      aria-label="卡拉 OK 标签类型" style={{ left: karaokeTagMenu.left, top: karaokeTagMenu.top }}
      onBlur={event => {
        const nextFocus = event.relatedTarget;
        if (!(nextFocus instanceof Node) || !event.currentTarget.contains(nextFocus)) setKaraokeTagMenu(null);
      }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          setKaraokeTagMenu(null);
          karaokeLyricsRef.current?.focus();
          return;
        }
        if (event.key === "Enter" || event.key === " " || event.code === "NumpadEnter") {
          event.preventDefault();
          (event.target as HTMLButtonElement).click();
          return;
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=\"menuitemradio\"]:not(:disabled)")];
        if (!items.length) return;
        event.preventDefault();
        const index = items.indexOf(globalThis.document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      }}>
      <div className="aeg-karaoke-tag-menu-title">卡拉 OK 标签</div>
      {(["\\k", "\\kf", "\\ko"] as const).map((tagType, index) => <button key={tagType} type="button"
        role="menuitemradio" data-tag-type={tagType} aria-checked={karaokeTagTypeSelection === tagType}
        aria-label={`选择 ${tagType} 标签`} onClick={() => {
          updateKaraokeDraft(draft => setAegKaraokeTagType(draft, tagType));
          setKaraokeTagMenu(null);
          karaokeLyricsRef.current?.focus();
        }}><span aria-hidden="true" className="check">{karaokeTagTypeSelection === tagType ? "✓" : ""}</span>
        <code>{tagType}</code><span>{["普通", "渐变", "外描边"][index]}</span></button>)}
    </div>}
  </section>;
}
