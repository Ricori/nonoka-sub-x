export interface AegActiveLineFollowActions {
  stopVideo(): void;
  seek(time: number): void;
}

export interface AegPointerClickFollow {
  eventID: string;
  followed: boolean;
}

export function shouldSuppressAegDoubleClickSeek(
  firstClickEventID: string | null,
  firstClickFollowed: boolean,
  doubleClickEventID: string,
): boolean {
  return firstClickFollowed && firstClickEventID === doubleClickEventID;
}

/** Use the native click count, which is available on click but not on pointerdown. */
export function aegDoubleClickSeekSuppressionForClick(
  clickDetail: number,
  previousClick: AegPointerClickFollow | null,
  currentClick: AegPointerClickFollow | null,
  clickedEventID: string | null,
): string | null {
  if (clickDetail < 2 || !previousClick || !currentClick || !clickedEventID
    || currentClick.eventID !== clickedEventID) return null;
  return shouldSuppressAegDoubleClickSeek(previousClick.eventID, previousClick.followed, clickedEventID)
    ? clickedEventID : null;
}

/** Apply Video/Subtitle Sync only when a real active Event change can target a loaded video. */
export function followAegActiveLineChange(
  previousEventID: string | null,
  currentEventID: string | null,
  enabled: boolean,
  videoReady: boolean,
  eventStartTime: number | null,
  actions: AegActiveLineFollowActions,
): boolean {
  if (!enabled || !videoReady || !currentEventID || previousEventID === currentEventID
    || eventStartTime === null || !Number.isFinite(eventStartTime)) return false;
  actions.stopVideo();
  actions.seek(eventStartTime);
  return true;
}
