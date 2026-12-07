import { useEffect, useRef, useState } from 'react';
import { formatAssColor, hexOf, parseAssColor } from '../../../subtitles/color';
import {
  addRow, ANIMATABLE, headTransforms, removeRow, setRowTiming, setRowValue, type TRow,
} from '../../../subtitles/ass/transform';
import { getStyleSheet } from '../../ass';
import { laneAssOf, setLineTag } from '../../lib/lineEdit';
import { setInline } from '../../lib/richEdit';
import type { SubtitleBox } from '../../lib/stageHit';
import type { Lang, Seg } from '../../types';
import { tag } from '../../../subtitles/ass/tags';
import { ColorField } from '../ui/ColorField';
import { SideSection, SliderField } from '../ui/fields';

/**
 * The line's animation: its fade, and `\t` at the head of the line, one row per animated property: what
 * it goes to, and when (a bar over the line's length whose ends and middle drag). Each change
 * is one undo step; a drag is one too.
 */

const LABEL: Record<string, string> = {
  fs: "字号", fscx: "横向缩放", fscy: "纵向缩放", fsp: "字距",
  "1c": "主色", "2c": "次色", "3c": "描边色", "4c": "阴影色",
  alpha: "透明度", "1a": "主色透明度", "2a": "次色透明度", "3a": "描边透明度", "4a": "阴影透明度",
  bord: "描边", xbord: "横向描边", ybord: "纵向描边", shad: "阴影", xshad: "横向阴影", yshad: "纵向阴影",
  be: "柔边", blur: "模糊", frx: "X 旋转", fry: "Y 旋转", frz: "旋转", fr: "旋转", fax: "横向斜切", fay: "纵向斜切",
};
const labelOf = (n: string) => LABEL[n] ?? "\\" + n;
const isColour = (n: string) => /^[1-4]c$/.test(n) || n === "c";
const isAlpha = (n: string) => /^[1-4]a$/.test(n) || n === "alpha";

/** What a new row of this kind starts at: where the style already is */
function startValue(n: string, styleName: string): unknown {
  const st = getStyleSheet().styleMap[styleName];
  if (isColour(n)) {
    const raw = n === "3c" ? st?.c3 : n === "4c" ? st?.c4 : st?.c1;
    return hexOf(parseAssColor(raw));
  }
  if (isAlpha(n)) return 0;
  const v: Record<string, number | undefined> = {
    fs: st?.size, fscx: st?.scx, fscy: st?.scy, fsp: st?.sp, bord: st?.outline, xbord: st?.outline,
    ybord: st?.outline, shad: st?.shadow, xshad: st?.shadow, yshad: st?.shadow,
  };
  return v[n] ?? 0;
}

function ValueField({ row, onValue }: { row: TRow; onValue(value: unknown, key?: string): void }) {
  const { n, v } = row.target;
  if (isColour(n) && typeof v === "string") {
    const c = parseAssColor("&H00" + v.slice(5, 7) + v.slice(3, 5) + v.slice(1, 3));
    return <ColorField value={formatAssColor(c)} palette={[]} title={labelOf(n)}
      onInput={ass => onValue(hexOf(parseAssColor(ass)), "t-colour")} />;
  }
  if (isAlpha(n)) {
    const pct = typeof v === "number" ? Math.round((v / 255) * 100) : 0;
    return <label className="tf-num" title="0 不透明，100 全透明">
      <input type="number" min={0} max={100} value={pct}
        onChange={event => onValue(Math.round((Math.min(100, Math.max(0, Number(event.target.value) || 0)) / 100) * 255), "t-alpha")} />
      <i>%</i>
    </label>;
  }
  if (typeof v !== "number") return <span className="tf-raw" title="这个值只能在源码里改">{String(v)}</span>;
  return <label className="tf-num">
    <input type="number" value={v} step={n.startsWith("fr") || n.startsWith("fa") ? 1 : 0.5}
      onChange={event => {
        const next = Number(event.target.value);
        if (event.target.value.trim() !== "" && Number.isFinite(next)) onValue(next, "t-num");
      }} />
  </label>;
}

/** The [t1, t2] bar: drag an end to move it, the middle to move both */
function TimeBar({ row, durMs, onTiming }: {
  row: TRow; durMs: number; onTiming(t1: number, t2: number, history: boolean): void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { cleanupRef.current?.(); }, []);
  const pct = (ms: number) => `${(Math.min(durMs, Math.max(0, ms)) / Math.max(1, durMs)) * 100}%`;
  const drag = (part: "t1" | "t2" | "both") => (event: React.PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
    cleanupRef.current?.();
    const box = track.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return;
    const x0 = event.clientX;
    const { t1, t2 } = row;
    let first = true;
    const snap = (ms: number) => Math.round(ms / 10) * 10;
    const move = (e: PointerEvent) => {
      const d = ((e.clientX - x0) / box.width) * durMs;
      let a = t1, b = t2;
      if (part === "t1") a = Math.min(t2, Math.max(0, snap(t1 + d)));
      else if (part === "t2") b = Math.max(t1, Math.min(durMs, snap(t2 + d)));
      else {
        const shift = Math.min(durMs - t2, Math.max(-t1, snap(d)));
        a = t1 + shift; b = t2 + shift;
      }
      onTiming(a, b, first);
      first = false;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      cleanupRef.current = null;
    };
    cleanupRef.current = up;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  return <div className="tf-track" ref={track} title={`${row.t1}ms → ${row.t2}ms`}>
    <div className="tf-span" style={{ left: pct(row.t1), width: `calc(${pct(row.t2)} - ${pct(row.t1)})` }}
      onPointerDown={drag("both")}>
      <span className="tf-end a" onPointerDown={drag("t1")} />
      <span className="tf-end b" onPointerDown={drag("t2")} />
    </div>
  </div>;
}

export function TransformPanel({ box, seg }: { box: SubtitleBox; seg: Seg }) {
  const lang: Lang = box.lang;
  const [adding, setAdding] = useState(ANIMATABLE.includes("fs") ? "fs" : ANIMATABLE[0]);
  const durMs = Math.max(1, Math.round((seg.t1 - seg.t0) * 1000));
  const lane = laneAssOf(seg, lang);
  const ops = lane?.inline;
  const fade = lane?.line?.fade;
  const fad = fade?.n === "fad" ? fade.v as number[] : null;
  const setFade = (fadeIn: number, fadeOut: number) =>
    setLineTag(seg, lang, "fade", fadeIn || fadeOut ? tag("fad", [fadeIn, fadeOut]) : null, "fade:" + lang);
  const { rows, elsewhere } = headTransforms(ops, durMs);
  const write = (next: ReturnType<typeof addRow>, key?: string, history = true) => setInline(seg, lang, next, key, history);
  const rowKey = (row: TRow) => `t:${lang}:${row.tIndex}:${row.tagIndex}`;

  return (
    <SideSection title="动画" collapsible defaultOpen={rows.length > 0 || !!fade}>
      <SliderField label="淡入" value={fad?.[0] ?? 0} min={0} max={10000} rangeMax={2000} step={10} suffix="ms"
        disabled={!!fade && !fad} title={fade && !fad ? "这句用的是七参数渐变，暂时只能在源码里改" : "只作用于这一句，优先于轨道的淡入淡出"}
        onInput={value => setFade(value, fad?.[1] ?? 0)} />
      <SliderField label="淡出" value={fad?.[1] ?? 0} min={0} max={10000} rangeMax={2000} step={10} suffix="ms"
        disabled={!!fade && !fad}
        onInput={value => setFade(fad?.[0] ?? 0, value)} />
      {rows.length === 0 && <p className="tf-empty">选一项属性加动画，它会在这句的时长里从现在的样子变到你设的值。</p>}
      {rows.map(row => (
        <div key={rowKey(row)} className="tf-row">
          <div className="tf-head">
            <b>{labelOf(row.target.n)}</b>
            <span className="tf-to">变到</span>
            <ValueField row={row} onValue={(value, key) => write(setRowValue(ops, row, value), key && rowKey(row) + key)} />
            <label className="tf-num tf-accel" title="加速度：1 匀速；大于 1 先慢后快；小于 1 先快后慢">
              <span>加速</span>
              <input type="number" min={0.05} step={0.1} value={row.accel}
                onChange={event => {
                  const accel = Number(event.target.value);
                  if (accel > 0) write(setRowTiming(ops, row, row.t1, row.t2, accel), rowKey(row) + "accel");
                }} />
            </label>
            <button type="button" className="side-icon-btn tf-del" title="去掉这项动画"
              onClick={() => write(removeRow(ops, row))}>✕</button>
          </div>
          <TimeBar row={row} durMs={durMs} onTiming={(t1, t2, first) => {
            // From the ops as they were when the drag began: the row may get a \t of its own on the first move
            write(setRowTiming(ops, row, t1, t2, row.accel), undefined, first);
          }} />
          <div className="tf-times">
            <span>{row.t1}ms</span>
            {row.shared > 1 && <em>和 {row.shared - 1} 项一起动；拖时间会分开</em>}
            <span>{row.t2}ms</span>
          </div>
        </div>
      ))}
      <div className="tf-add">
        <select value={adding} onChange={event => setAdding(event.target.value)}>
          {ANIMATABLE.map(n => <option key={n} value={n}>{labelOf(n)}</option>)}
        </select>
        <button type="button" className="side-text-btn"
          onClick={() => write(addRow(ops, adding, startValue(adding, box.styleName), durMs))}>加动画</button>
      </div>
      {elsewhere > 0 && <p className="tf-empty">句子中间还有 {elsewhere} 处 \t（只作用于后面的字），在检查器的「源码」里改。</p>}
    </SideSection>
  );
}
