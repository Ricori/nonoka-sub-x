import { Events } from "@wailsio/runtime";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as WindowService from "../../../../bindings/github.com/Ricori/nonoka-x/desktop/internal/app/windowservice.js";
import {
  cssOf, hexOf, hsvToRgb, parseAssColor, parseCssHex, rgbToHsv,
} from "../../../subtitles/color";
import type { Rgba } from "../../../subtitles/color";
import { centerScreenColor, decodeScreenColorPixels, readAegScreenColorPickerEvent } from "./screenColorSample.ts";
import type { ScreenColorSample } from "./screenColorSample.ts";
import { useAegStyleDialogDrag } from "../modals/useAegStyleDialogDrag.ts";

type ScreenFrame = { sample: ScreenColorSample; pixels: Uint8ClampedArray };

const clampByte = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
const clampColor = (color: Rgba): Rgba => ({
  r: clampByte(color.r), g: clampByte(color.g), b: clampByte(color.b),
  a: Math.max(0, Math.min(1, color.a)),
});
const assRgbOf = (color: Rgba) => `&H${[color.b, color.g, color.r]
  .map(value => clampByte(value).toString(16).padStart(2, "0").toUpperCase()).join("")}&`;

export function AegColorPickerDialog({ colour, palette, onInput, onClose }: {
  colour: Rgba;
  palette: string[];
  onInput(colour: Rgba): void;
  onClose(): void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const dragHandle = useAegStyleDialogDrag(dialogRef);
  const rgbFirstInput = useRef<HTMLInputElement>(null);
  const magnifierCanvas = useRef<HTMLCanvasElement>(null);
  const initialColor = useRef<Rgba>({ ...colour });
  const latest = useRef({ onInput, onClose });
  latest.current = { onInput, onClose };
  const colorRef = useRef<Rgba>({ ...colour });
  const sessionID = useRef<string | null>(null);
  const pickingRef = useRef(false);
  const closingRef = useRef(false);
  const ignoreNextCancelUntil = useRef(0);
  const pointerDownOnBackdrop = useRef(false);

  const [draft, setDraft] = useState<Rgba>(() => ({ ...colour }));
  const [hue, setHue] = useState(() => rgbToHsv(colour).h);
  const [hueByteOverride, setHueByteOverride] = useState<number | null>(null);
  const [html, setHtml] = useState(() => hexOf(colour));
  const [ass, setAss] = useState(() => assRgbOf(colour));
  const [isPicking, setIsPicking] = useState(false);
  const [screenFrame, setScreenFrame] = useState<ScreenFrame | null>(null);
  const [message, setMessage] = useState("");

  const hsv = rgbToHsv(draft);
  const displayHue = hsv.s > 0.004 && hsv.v > 0.004 ? hsv.h : hue;
  const hueByte = hueByteOverride ?? (Math.round((displayHue / 360) * 255) % 256);
  const saturationByte = Math.round(hsv.s * 255);
  const valueByte = Math.round(hsv.v * 255);
  const opacityPercent = Math.round(draft.a * 100);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    closingRef.current = false;
    dialog.showModal();
    rgbFirstInput.current?.focus();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  useEffect(() => () => {
    closingRef.current = true;
    const active = sessionID.current;
    sessionID.current = null;
    pickingRef.current = false;
    if (active) void WindowService.StopScreenColorPicker(active).catch(() => undefined);
  }, []);

  useEffect(() => Events.On("aeg:screen-color-picker", event => {
    const payload = readAegScreenColorPickerEvent(event.data);
    if (!payload || payload.sessionId !== sessionID.current) return;
    if (payload.type === "move" || payload.type === "confirm") {
      if (!payload.sample) {
        setMessage("无法读取屏幕预览。");
        stopScreenPick(payload.sessionId);
        return;
      }
      const pixels = decodeScreenColorPixels(payload.sample);
      if (!pixels) {
        setMessage("无法读取屏幕预览。");
        stopScreenPick(payload.sessionId);
        return;
      }
      setScreenFrame({ sample: payload.sample, pixels });
      if (payload.type === "confirm") {
        const picked = centerScreenColor(payload.sample, pixels, colorRef.current.a);
        if (picked) changeColor(picked);
        stopScreenPick(payload.sessionId);
        setMessage("");
      }
      return;
    }
    if (payload.type === "cancel") {
      ignoreNextCancelUntil.current = Date.now() + 300;
      stopScreenPick(payload.sessionId);
      setMessage("屏幕取色已取消。");
      return;
    }
    if (payload.type === "error") {
      stopScreenPick(payload.sessionId);
      setMessage(payload.error || "屏幕取色失败。");
    }
  }), []);

  useEffect(() => {
    if (!screenFrame) return;
    const canvas = magnifierCanvas.current;
    const context = canvas?.getContext("2d", { alpha: false });
    if (!canvas || !context) return;
    canvas.width = screenFrame.sample.width;
    canvas.height = screenFrame.sample.height;
    const image = context.createImageData(canvas.width, canvas.height);
    image.data.set(screenFrame.pixels);
    context.putImageData(image, 0, 0);
  }, [screenFrame]);

  function changeColor(nextColor: Rgba, nextHue?: number, preserveHueByte = false) {
    const next = clampColor(nextColor);
    const nextHsv = rgbToHsv(next);
    if (nextHue !== undefined) setHue(((nextHue % 360) + 360) % 360);
    else if (nextHsv.s > 0.004 && nextHsv.v > 0.004) setHue(nextHsv.h);
    if (!preserveHueByte) setHueByteOverride(null);
    colorRef.current = next;
    setDraft(next);
    setHtml(hexOf(next));
    setAss(assRgbOf(next));
    latest.current.onInput(next);
  }

  function stopScreenPick(id = sessionID.current) {
    if (!id || sessionID.current !== id) return;
    sessionID.current = null;
    pickingRef.current = false;
    setIsPicking(false);
    void WindowService.StopScreenColorPicker(id).catch(() => undefined);
  }

  function cancelScreenPick() {
    const active = sessionID.current;
    if (active) {
      ignoreNextCancelUntil.current = Date.now() + 300;
      stopScreenPick(active);
      setMessage("屏幕取色已取消。");
    }
  }

  function closeDialog(restore: boolean) {
    if (closingRef.current) return;
    closingRef.current = true;
    cancelScreenPick();
    if (restore) {
      colorRef.current = { ...initialColor.current };
      latest.current.onInput({ ...initialColor.current });
    }
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    latest.current.onClose();
  }

  async function startScreenPick() {
    if (sessionID.current) return;
    const id = `aeg-color-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    sessionID.current = id;
    pickingRef.current = true;
    setIsPicking(true);
    setScreenFrame(null);
    setMessage("移动鼠标预览，单击确认；按 Esc 取消。");
    try {
      await WindowService.StartScreenColorPicker(id);
      if (sessionID.current !== id) void WindowService.StopScreenColorPicker(id).catch(() => undefined);
    } catch (error) {
      if (sessionID.current !== id) return;
      sessionID.current = null;
      pickingRef.current = false;
      setIsPicking(false);
      setMessage(`无法启动屏幕取色：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function changeHsv(index: 0 | 1 | 2, value: number) {
    const h = index === 0 ? (value / 255) * 360 : displayHue;
    const s = index === 1 ? value / 255 : hsv.s;
    const v = index === 2 ? value / 255 : hsv.v;
    changeColor(hsvToRgb(h, s, v, draft.a), h, index !== 0);
    if (index === 0) setHueByteOverride(value);
  }

  function changeHtml(value: string) {
    setHtml(value);
    const parsed = parseCssHex(value);
    if (parsed) {
      changeColor({ ...parsed, a: colorRef.current.a });
      setHtml(value);
    }
  }

  function changeAss(value: string) {
    setAss(value);
    const trimmed = value.trim();
    const assLiteral = /^&H((?:[0-9a-f]{2}){3,4})&?$/i.exec(trimmed);
    if (/^&H/i.test(trimmed) && !assLiteral) return;
    const parsed = parseCssHex(value);
    if (parsed) {
      changeColor({ ...parsed, a: assLiteral?.[1].length === 8 ? parsed.a : colorRef.current.a });
      setAss(assRgbOf(colorRef.current));
    }
  }

  function dragTrack(element: HTMLElement, event: React.PointerEvent, read: (ratioX: number, ratioY: number) => void) {
    event.preventDefault();
    element.setPointerCapture(event.pointerId);
    const rect = element.getBoundingClientRect();
    const update = (clientX: number, clientY: number) => read(
      Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    );
    update(event.clientX, event.clientY);
    const move = (moveEvent: PointerEvent) => update(moveEvent.clientX, moveEvent.clientY);
    const done = () => {
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", done);
      element.removeEventListener("pointercancel", done);
      if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
    };
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerup", done);
    element.addEventListener("pointercancel", done);
  }

  function handleCancel(event: React.SyntheticEvent<HTMLDialogElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (pickingRef.current || Date.now() < ignoreNextCancelUntil.current) cancelScreenPick();
    else closeDialog(true);
  }

  return (
    <dialog ref={dialogRef} className="aeg-color-picker-dialog" aria-labelledby="aeg-color-picker-title"
      onCancel={handleCancel}
      onPointerDownCapture={event => { pointerDownOnBackdrop.current = event.target === event.currentTarget; }}
      onClick={event => {
        const startedOnBackdrop = pointerDownOnBackdrop.current;
        pointerDownOnBackdrop.current = false;
        if (event.target === event.currentTarget && startedOnBackdrop && !pickingRef.current) closeDialog(true);
      }}>
      <section className="aeg-color-picker">
        <header data-aeg-style-dialog-drag-handle="" {...dragHandle}>
          <span aria-hidden="true" data-aeg-style-dialog-drag-grip="left" className="aeg-style-dialog-drag-grip left" />
          <h3 id="aeg-color-picker-title" data-aeg-style-dialog-drag-title="">选择颜色</h3>
          <span aria-hidden="true" data-aeg-style-dialog-drag-grip="right" className="aeg-style-dialog-drag-grip right" />
          <button type="button" className="x-close" aria-label="关闭颜色选择器" onClick={() => closeDialog(true)}>✕</button>
        </header>
        <div className="aeg-color-picker-main">
          <section className="aeg-color-picker-left" aria-label="色彩范围">
            <div className="aeg-color-picker-heading">
              <span>当前颜色</span>
              <span className="aeg-color-current" aria-label="当前颜色"><i style={{ backgroundColor: cssOf(draft) }} /></span>
            </div>
            <div className="aeg-color-sv" style={{ backgroundColor: `hsl(${displayHue} 100% 50%)` }}
              onPointerDown={event => dragTrack(event.currentTarget, event, (saturation, vertical) => {
                const value = 1 - vertical;
                changeColor(hsvToRgb(displayHue, saturation, value, draft.a));
              })}>
              <i className="aeg-color-sv-white" /><i className="aeg-color-sv-black" />
              <i className="aeg-color-sv-thumb" style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%` }} />
            </div>
            <div className="aeg-color-track aeg-color-hue" aria-label="色相"
              onPointerDown={event => dragTrack(event.currentTarget, event, ratio => {
                const nextHue = ratio * 360;
                changeColor(hsvToRgb(nextHue, hsv.s, hsv.v, draft.a), nextHue);
              })}>
              <i className="aeg-color-track-thumb" style={{ left: `${(displayHue / 360) * 100}%` }} />
            </div>
            <div className="aeg-color-track aeg-color-opacity" aria-label="不透明度"
              style={{ "--aeg-color-solid": hexOf(draft) } as React.CSSProperties}
              onPointerDown={event => dragTrack(event.currentTarget, event, ratio => {
                const percent = Math.round(ratio * 100);
                changeColor({ ...draft, a: percent / 100 });
              })}>
              <i className="aeg-color-track-thumb" style={{ left: `${opacityPercent}%` }} />
            </div>
          </section>

          <section className="aeg-color-picker-right" aria-label="颜色数值">
            <div className="aeg-color-picker-values">
              <div className="aeg-color-value-column">
                <h4>RGB</h4>
                <NumberStepper inputRef={rgbFirstInput} label="红 R" ariaLabel="R" value={draft.r} onChange={value => changeColor({ ...draft, r: value })} />
                <NumberStepper label="绿 G" ariaLabel="G" value={draft.g} onChange={value => changeColor({ ...draft, g: value })} />
                <NumberStepper label="蓝 B" ariaLabel="B" value={draft.b} onChange={value => changeColor({ ...draft, b: value })} />
              </div>

              <div className="aeg-color-value-column">
                <h4>HSV</h4>
                <NumberStepper label="色相 H" ariaLabel="H" value={hueByte} onChange={value => changeHsv(0, value)} />
                <NumberStepper label="饱和 S" ariaLabel="S" value={saturationByte} onChange={value => changeHsv(1, value)} />
                <NumberStepper label="明度 V" ariaLabel="V" value={valueByte} onChange={value => changeHsv(2, value)} />
              </div>
            </div>

            <div className="aeg-color-picker-lower">
              <section className="aeg-color-preview-tools" aria-label="屏幕取色预览">
                <span className="aeg-color-preview-label">取色预览</span>
                <div className="aeg-color-magnifier" aria-label={screenFrame ? `屏幕预览 ${screenFrame.sample.x}, ${screenFrame.sample.y}` : "屏幕取色预览"}>
                  <canvas ref={magnifierCanvas} className="aeg-color-magnifier-canvas" width={15} height={15} />
                  {!screenFrame && <span>未取色</span>}
                  {screenFrame && <i aria-hidden="true" />}
                </div>
                <button type="button" className="btn aeg-color-screen-pick" disabled={isPicking}
                  onClick={() => void startScreenPick()}>{isPicking ? "取色中" : "屏幕取色"}</button>
              </section>

              <div className="aeg-color-extra-values">
                <NumberStepper label="不透明度" value={opacityPercent} max={100} unit="%"
                  onChange={value => changeColor({ ...draft, a: value / 100 })} />
                <TextColorInput label="HTML" value={html} onChange={changeHtml}
                  onBlur={() => setHtml(hexOf(colorRef.current))} />
                <TextColorInput label="ASS" value={ass} onChange={changeAss}
                  onBlur={() => setAss(assRgbOf(colorRef.current))} />
              </div>
            </div>
          </section>
        </div>

        {palette.length > 0 && <div className="aeg-color-palette" aria-label="当前样式表中的颜色">
          {palette.map((raw, index) => {
            const swatch = parseAssColor(raw);
            return <button key={`${raw}-${index}`} type="button" aria-label={`使用颜色 ${raw}`} title={raw}
              onClick={() => changeColor({ ...swatch, a: colorRef.current.a })}><i style={{ backgroundColor: cssOf(swatch) }} /></button>;
          })}
        </div>}

        <footer>
          <span className="aeg-color-picker-status" role="status">
            {isPicking ? "移动鼠标预览，单击确认；按 Esc 取消。" : message}
          </span>
          <button type="button" className="btn" onClick={() => closeDialog(true)}>取消</button>
          <button type="button" className="btn primary" onClick={() => closeDialog(false)}>确定</button>
        </footer>
      </section>
    </dialog>
  );
}

function NumberStepper({ inputRef, label, ariaLabel = label, value, onChange, min = 0, max = 255, unit }: {
  inputRef?: React.Ref<HTMLInputElement>;
  label: string;
  ariaLabel?: string;
  value: number;
  onChange(value: number): void;
  min?: number;
  max?: number;
  unit?: string;
}) {
  const clampValue = (next: number) => Math.max(min, Math.min(max, Math.round(next)));
  return <label className="aeg-color-number">
    <span>{label}</span>
    <span className="aeg-color-number-control">
        <input ref={inputRef} aria-label={ariaLabel} type="number" min={min} max={max} step={1} value={value}
          onChange={event => {
            const next = event.currentTarget.valueAsNumber;
            if (Number.isFinite(next)) onChange(clampValue(next));
          }} />
        {unit && <span className="aeg-color-number-unit">{unit}</span>}
        <span className="aeg-color-number-spinbuttons">
          <button type="button" aria-label={`${ariaLabel} 增加`} onPointerDown={event => event.preventDefault()}
            onClick={() => onChange(clampValue(value + 1))}>▴</button>
          <button type="button" aria-label={`${ariaLabel} 减少`} onPointerDown={event => event.preventDefault()}
            onClick={() => onChange(clampValue(value - 1))}>▾</button>
        </span>
    </span>
  </label>;
}

function TextColorInput({ label, value, onChange, onBlur }: {
  label: string;
  value: string;
  onChange(value: string): void;
  onBlur(): void;
}) {
  return <label className="aeg-color-text-input">
    <span>{label}</span>
    <span className="aeg-color-text-control">
      <input aria-label={label} spellCheck={false} value={value} onChange={event => onChange(event.currentTarget.value)} onBlur={onBlur} />
    </span>
  </label>;
}
