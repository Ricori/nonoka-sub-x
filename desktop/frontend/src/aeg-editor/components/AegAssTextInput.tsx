import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject, TextareaHTMLAttributes } from "react";
import { getAegAssCallTip, highlightAegAssText, type AegAssStyleRange } from "../lib/aegAssSyntax.ts";
import { getTextareaCaretPosition } from "../lib/aegTextSelection.ts";

interface AegAssTextInputProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "defaultValue" | "ref" | "value"> {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  templateLine: boolean;
  syntaxEnabled: boolean;
  callTipsEnabled: boolean;
}

function renderSyntax(value: string, ranges: readonly AegAssStyleRange[], anchor: number | null) {
  return ranges.map((range, index) => {
    const rangeText = value.slice(range.start, range.end);
    const anchored = anchor !== null && anchor >= range.start && anchor < range.end;
    if (!anchored) return <span className={`aeg-ass-${range.type}`} key={`${range.start}-${index}`}>{rangeText}</span>;
    const before = value.slice(range.start, anchor);
    const firstTagCharacter = value.slice(anchor, anchor + 1);
    const after = value.slice(anchor + 1, range.end);
    return <span className={`aeg-ass-${range.type}`} key={`${range.start}-${index}`}>
      {before}<span data-aeg-ass-calltip-anchor="true">{firstTagCharacter}</span>{after}
    </span>;
  });
}

export function AegAssTextInput({
  textareaRef, value, templateLine, syntaxEnabled, callTipsEnabled, ...textareaProps
}: AegAssTextInputProps) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLPreElement>(null);
  const callTipRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const scrollFrame = useRef<number | null>(null);
  const [cursorPosition, setCursorPosition] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const [callTipPosition, setCallTipPosition] = useState<{ left: number; top: number } | null>(null);
  const syntax = useMemo(() => highlightAegAssText(value, templateLine), [value, templateLine]);
  const displayRanges = syntaxEnabled || value.length === 0
    ? syntax.ranges
    : [{ type: "normal" as const, start: 0, end: value.length }];
  const callTip = useMemo(() => {
    if (!callTipsEnabled || !focused || isComposing || cursorPosition === null) return null;
    return getAegAssCallTip(syntax.tokens, value, cursorPosition);
  }, [callTipsEnabled, cursorPosition, focused, isComposing, syntax.tokens, value]);

  const measureCallTip = useCallback(() => {
    const surface = surfaceRef.current;
    const marker = layerRef.current?.querySelector<HTMLElement>("[data-aeg-ass-calltip-anchor]");
    const tip = callTipRef.current;
    if (!surface || !marker || !tip) return null;
    const bounds = surface.getBoundingClientRect();
    const markerRects = marker.getClientRects();
    const markerRect = markerRects[0] ?? marker.getBoundingClientRect();
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const gap = 4;
    const left = Math.max(0, Math.min(markerRect.left - bounds.left, surface.clientWidth - width));
    let top = markerRect.bottom - bounds.top + gap;
    if (top + height > surface.clientHeight) top = markerRect.top - bounds.top - height - gap;
    top = Math.max(0, Math.min(top, surface.clientHeight - height));
    return { left, top };
  }, []);

  const syncLayerScroll = useCallback((input: HTMLTextAreaElement) => {
    const layer = layerRef.current;
    if (!layer) return;
    layer.scrollTop = input.scrollTop;
    layer.scrollLeft = input.scrollLeft;
    const inputStyle = getComputedStyle(input);
    const borderWidth = Number.parseFloat(inputStyle.borderLeftWidth) + Number.parseFloat(inputStyle.borderRightWidth);
    const scrollbarWidth = Math.max(0, input.offsetWidth - input.clientWidth - borderWidth);
    layer.style.right = `${scrollbarWidth}px`;
  }, []);

  const updateCursor = useCallback((input: HTMLTextAreaElement) => {
    if (!composing.current) {
      setCursorPosition(getTextareaCaretPosition(input.selectionStart, input.selectionEnd, input.selectionDirection));
    }
  }, []);

  const queueCallTipPosition = useCallback(() => {
    if (!callTip || scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      setCallTipPosition(measureCallTip());
    });
  }, [callTip, measureCallTip]);

  useLayoutEffect(() => {
    const input = textareaRef.current;
    if (input) {
      syncLayerScroll(input);
      updateCursor(input);
    }
    setCallTipPosition(callTip ? measureCallTip() : null);
  }, [callTip, measureCallTip, syncLayerScroll, textareaRef, updateCursor, value]);

  useLayoutEffect(() => () => {
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
  }, []);

  const {
    onBlur, onChange, onClick, onCompositionEnd, onCompositionStart, onFocus, onKeyUp, onMouseUp,
    onScroll, onSelect, ...inputProps
  } = textareaProps;

  return <div className={`aeg-ass-text-surface${isComposing ? " is-composing" : ""}`} ref={surfaceRef}>
    <pre className="aeg-ass-syntax-layer" ref={layerRef} aria-hidden="true">{renderSyntax(value, displayRanges, callTip?.tagStart ?? null)}</pre>
    <textarea {...inputProps} ref={textareaRef} value={value}
      className={["aeg-ass-text-input", inputProps.className].filter(Boolean).join(" ")}
      aria-describedby={callTip ? "aeg-output-calltip" : inputProps["aria-describedby"]}
      onChange={event => { updateCursor(event.currentTarget); onChange?.(event); }}
      onClick={event => { updateCursor(event.currentTarget); onClick?.(event); }}
      onSelect={event => { updateCursor(event.currentTarget); onSelect?.(event); }}
      onKeyUp={event => { updateCursor(event.currentTarget); onKeyUp?.(event); }}
      onMouseUp={event => { updateCursor(event.currentTarget); onMouseUp?.(event); }}
      onFocus={event => { setFocused(true); updateCursor(event.currentTarget); onFocus?.(event); }}
      onBlur={event => { setFocused(false); setCallTipPosition(null); onBlur?.(event); }}
      onCompositionStart={event => {
        composing.current = true;
        setIsComposing(true);
        onCompositionStart?.(event);
      }}
      onCompositionEnd={event => {
        composing.current = false;
        setIsComposing(false);
        const input = event.currentTarget;
        setCursorPosition(getTextareaCaretPosition(input.selectionStart, input.selectionEnd, input.selectionDirection));
        onCompositionEnd?.(event);
      }}
      onScroll={event => {
        syncLayerScroll(event.currentTarget);
        queueCallTipPosition();
        onScroll?.(event);
      }} />
    {callTip && <div id="aeg-output-calltip" className="aeg-ass-call-tip" ref={callTipRef}
      role="tooltip" style={callTipPosition ? { left: callTipPosition.left, top: callTipPosition.top } : { left: 0, top: 0, visibility: "hidden" }}>
      {callTip.text.slice(0, callTip.highlightStart)}<strong>{callTip.text.slice(callTip.highlightStart, callTip.highlightEnd)}</strong>{callTip.text.slice(callTip.highlightEnd)}
    </div>}
  </div>;
}
