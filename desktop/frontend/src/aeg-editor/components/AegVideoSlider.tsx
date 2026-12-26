import {
  forwardRef, useRef, type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent,
} from "react";
import { playStore } from "../store/playStore.ts";
import {
  aegFrameIndexAtTime, aegFrameIndexFromSliderX, aegFrameTimeAtIndex,
  aegShiftClickKeyframeIndex, aegStepFrameIndex, aegStepKeyframeIndex, aegVideoSliderKeyDisposition,
  type AegVideoSliderGridKeyEvent,
} from "../aegVideoTransport.ts";
import { handleAegShortcutKeydown } from "../aegCommands.ts";
import { aegHotkeyOptionsStore, aegShortcutStore } from "../aegShortcuts.ts";

interface AegVideoSliderProps {
  frameTimes: readonly number[];
  keyframeIndices: readonly number[];
  onSeekFrame: (frameIndex: number) => void;
  onForwardGridKey: (event: AegVideoSliderGridKeyEvent) => void;
}

/** Aeg's focusable seek bar, backed by decoded presentation timestamps. */
export const AegVideoSlider = forwardRef<HTMLDivElement, AegVideoSliderProps>(function AegVideoSlider(
  { frameTimes, keyframeIndices, onSeekFrame, onForwardGridKey }, forwardedRef,
) {
  const sliderRef = useRef<HTMLDivElement>(null);
  const dragPointer = useRef<number | null>(null);
  const setSliderRef = (node: HTMLDivElement | null) => {
    sliderRef.current = node;
    if (typeof forwardedRef === "function") forwardedRef(node);
    else if (forwardedRef) forwardedRef.current = node;
  };
  const currentTime = playStore.use(state => state.t);
  const currentFrame = aegFrameIndexAtTime(frameTimes, currentTime) ?? 0;
  const currentFrameTime = aegFrameTimeAtIndex(frameTimes, currentFrame) ?? 0;

  const seekAtPointer = (event: ReactPointerEvent<HTMLDivElement>, isFirstPress: boolean) => {
    const slider = sliderRef.current;
    if (!slider) return;
    const bounds = slider.getBoundingClientRect();
    const x = event.clientX - bounds.left - slider.clientLeft;
    const width = slider.clientWidth;
    const frameIndex = aegFrameIndexFromSliderX(x, width, frameTimes.length);
    const maximum = frameTimes.length - 1;
    const thumbX = maximum > 0 ? Math.trunc(currentFrame * (width - 10) / maximum) + 5 : 0;
    if (isFirstPress && Math.abs(x - thumbX) < 4) return;
    const target = event.shiftKey ? aegShiftClickKeyframeIndex(frameIndex, keyframeIndices) : null;
    onSeekFrame(target ?? frameIndex);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const firstPress = document.activeElement !== event.currentTarget;
    event.currentTarget.focus();
    dragPointer.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    seekAtPointer(event, firstPress);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragPointer.current !== event.pointerId) return;
    seekAtPointer(event, false);
  };

  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragPointer.current !== event.pointerId) return;
    dragPointer.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!event.deltaY) return;
    event.preventDefault();
    const direction = event.deltaY < 0 ? -1 : 1;
    const target = event.shiftKey
      ? aegStepKeyframeIndex(currentFrame, keyframeIndices, direction, frameTimes.length)
      : aegStepFrameIndex(frameTimes, currentTime, direction);
    if (target !== null) onSeekFrame(target);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const command = handleAegShortcutKeydown(event.nativeEvent, event.currentTarget,
      aegShortcutStore.get().shortcuts, aegHotkeyOptionsStore.get().medusaTimingHotkeys);
    const disposition = aegVideoSliderKeyDisposition(event.key, command !== null);
    if (disposition === "bubble") return;
    if (disposition === "handled") {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    onForwardGridKey({
      key: event.key, code: event.code, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey,
      altKey: event.altKey, metaKey: event.metaKey, repeat: event.repeat,
    });
  };

  const frameCount = frameTimes.length;
  const thumbPosition = frameCount > 1 ? `${currentFrame / (frameCount - 1) * 100}%` : "0%";
  const valueText = `第 ${currentFrame + 1} 帧，共 ${frameCount} 帧，${currentFrameTime.toFixed(3)} 秒`;

  return <div ref={setSliderRef} className="aeg-video-slider" role="slider" tabIndex={0} aria-label="Aeg 视频帧定位"
    aria-orientation="horizontal" aria-valuemin={0} aria-valuemax={frameCount - 1}
    aria-valuenow={currentFrame} aria-valuetext={valueText}
    onPointerDown={onPointerDown} onPointerMove={onPointerMove}
    onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onWheel={onWheel} onKeyDown={onKeyDown}>
    <div className="aeg-video-slider-rail">
      <span className="aeg-video-slider-track" />
      {keyframeIndices.map(index => <i key={index} className="aeg-video-slider-keyframe"
        aria-hidden="true" style={{ left: frameCount > 1 ? `${index / (frameCount - 1) * 100}%` : "0%" }} />)}
      <span className="aeg-video-slider-thumb" aria-hidden="true" style={{ left: thumbPosition }} />
    </div>
  </div>;
});
