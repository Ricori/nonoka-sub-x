import { useEffect, useMemo, useState } from 'react';
import { shallowEqual } from '../../../home/lib/createStore';
import { CustomSelect } from '../../../components/CustomSelect';
import { BUNDLED_FONTS } from '../../constants';
import { parseSheet } from '../../../subtitles/styles';
import { fontsMissing, getPlayRes, getStyleNames } from '../../ass';
import { video } from '../../lib/media';
import { boxForLane } from '../../lib/stageHit';
import type { LaneRef } from '../../lib/stageHit';
import {
  cloneStyleForLane, materializeMissingStyle, patchStyleFromPanel, segsUsingStyleCount, setSegStyle,
  stylesInUse, styleFields, styleLineSpacing,
} from '../../lib/styleEdit';
import { DEFAULT_EFFECT_TRACK_ID } from '../../../subtitles/effects';
import { bindStyle } from '../../lib/edits';
import { docStore, laneNames } from '../../store/docStore';
import { modalStore, toast } from '../../store/uiStore';
import { systemFonts } from '../../../bridge/systemFonts';
import { PropRow, Segmented, SideSection, SliderField, Switch, ToggleChip } from '../ui/fields';
import { ColorField } from '../ui/ColorField';
import { StyleSelect } from '../SideTrackPanel';
import { ignoresMarginV } from '../../../subtitles/layout';
import { isOcrTrack } from '../../lib/screenTextDoc';
import { plateOn, plateSegsOfStyle, setPlates } from '../../lib/segPos';
import {
  laneAssOf, lineFieldsOf, outputLineOf, patchLines, selectedOnTrack,
} from '../../lib/lineEdit';
import {
  LineMaskSection, LineMiscSection, LineOriginRow, LinePlaceRows, LineStyleRow, LineWrapRow,
} from './LineRows';
import { TransformPanel } from './TransformPanel';
import { resamplePlayRes } from '../../lib/playRes';
import { isLineField, withLineDefaults } from '../../../subtitles/ass/lineEdit';
import type { Seg } from '../../types';
import { selStore } from '../../store/selectionStore';

type Scope = "style" | "line" | "sel";

/**
 * 右栏「样式」页：覆盖 ASS 的全部 23 个字段，按 CapCut 的分节排版
 * （基础 / 颜色 / 描边 / 阴影 / 变换 / 边距），次要的几节默认收起；只能按句设的项见 LineRows。
 *
 * 读值一律走 styleFields（23 字段原文），绝不走 AssStyle——后者丢了 SecondaryColour /
 * Underline / StrikeOut / Angle / BorderStyle / Encoding，正好是这里要编辑的一大半。
 */

const num = (fields: Record<string, string>, key: string, fallback = 0) => {
  const value = Number(fields[key]);
  return Number.isFinite(value) ? value : fallback;
};
const flag = (fields: Record<string, string>, key: string) => num(fields, key) !== 0;
/** Aegisub 写 -1，libass 认非零；写 -1 是为了样式表在 Aegisub 里打开时干净 */
const flagValue = (on: boolean) => (on ? -1 : 0);

/** ASS 的 Alignment 是小键盘方位（1–9），拆成水平 × 垂直两组按钮更好点 */
const H_ALIGN = [
  { value: 0, title: "左对齐", label: <svg viewBox="0 0 16 16"><path d="M2.5 3.5h11M2.5 6.5h7M2.5 9.5h11M2.5 12.5h7" /></svg> },
  { value: 1, title: "居中", label: <svg viewBox="0 0 16 16"><path d="M2.5 3.5h11M4.5 6.5h7M2.5 9.5h11M4.5 12.5h7" /></svg> },
  { value: 2, title: "右对齐", label: <svg viewBox="0 0 16 16"><path d="M2.5 3.5h11M6.5 6.5h7M2.5 9.5h11M6.5 12.5h7" /></svg> },
];
const V_ALIGN = [
  { value: 2, title: "顶部", label: <svg viewBox="0 0 16 16"><path d="M2.5 2.5h11M6 5.5h4v8H6z" /></svg> },
  { value: 1, title: "垂直居中", label: <svg viewBox="0 0 16 16"><path d="M2.5 8h11M6 4h4v8H6z" /></svg> },
  { value: 0, title: "底部", label: <svg viewBox="0 0 16 16"><path d="M2.5 13.5h11M6 2.5h4v8H6z" /></svg> },
];

/**
 * lane 由样式页自己管（当前轨 + 原文/译文），不跟画面里的选中框绑死：
 * 点别处取消了选中，面板照样能改；点画面里的字幕时样式页会跟过来。
 */
export function StyleBar({ lane }: { lane: LaneRef }) {
  const { trackId, lang } = lane;
  const { styles, version } = docStore.use(
    s => ({ styles: s.styles, version: s.version }), shallowEqual);
  const [missing, setMissing] = useState<string[]>([]);
  const [installed, setInstalled] = useState<string[]>([]);
  const [scope, setScope] = useState<Scope>("style");
  selStore.use(s => s.selSet.size);

  const box = trackId ? boxForLane({ trackId, lang, seg: lane.seg }) : null;
  const name = box?.styleName ?? "";
  const styleOwn = useMemo(() => (name ? styleFields(name) : null), [name, styles, version]);
  const lineSpacing = useMemo(() => (name ? styleLineSpacing(name) : 0), [name, styles, version]);

  /** 这份样式表里出现过的所有颜色，给取色器当调色板 */
  const palette = useMemo(() => {
    const seen = new Set<string>();
    for (const style of Object.values(parseSheet(styles).fields)) {
      for (const key of ["primarycolour", "secondarycolour", "outlinecolour", "backcolour"]) {
        const raw = style[key];
        if (raw) seen.add(raw);
      }
    }
    return [...seen];
  }, [styles]);

  const bindings = useMemo(() => (name ? stylesInUse(name) : []), [name, styles, version]);
  const blockUses = useMemo(() => (name ? segsUsingStyleCount(name) : 0), [name, styles, version]);
  // "This line only": the panel shows the style with the line's own tags over it, and writes
  // tags. Positioned on-screen text (seg.pos) takes the ones about how it looks
  const outLine = box ? outputLineOf(box.trackId, box.lang) : undefined;
  const lineOk = !!box?.seg && !!outLine;
  const selected = lineOk && box ? selectedOnTrack(box.trackId) : [];
  const mode: Scope = !lineOk ? "style" : scope === "sel" && selected.length < 2 ? "line" : scope;
  const own = mode !== "style" && box?.seg && outLine ? lineFieldsOf(box.seg, box.lang, outLine) : {};
  const fields: Record<string, string> | null = styleOwn
    ? { ...(mode === "style" ? styleOwn : withLineDefaults(styleOwn)), ...own as Record<string, string> } : null;

  // 缺字检测是异步的（@font-face 懒加载，没先 load 一遍量到的是回退字体）
  const fontName = fields?.fontname ?? "";
  useEffect(() => {
    if (!fontName) { setMissing([]); return; }
    let alive = true;
    fontsMissing([fontName])
      .then(names => { if (alive) setMissing(names); })
      .catch(() => { if (alive) setMissing([]); });
    return () => { alive = false; };
  }, [fontName]);

  useEffect(() => {
    let alive = true;
    void systemFonts().then(list => { if (alive) setInstalled(list); });
    return () => { alive = false; };
  }, []);

  // 随包字体和样式表里用到的排前面，系统字体接在后面；族名不分大小写去重
  const fontOptions = useMemo(() => {
    const seen = new Set<string>();
    const names = [...BUNDLED_FONTS, fontName, ...Object.values(parseSheet(styles).fields)
      .map(style => style.fontname), ...installed]
      .filter(font => {
        const key = font?.toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    return names.map(font => ({ value: font, label: font }));
  }, [styles, fontName, installed]);

  if (!box || !fields) {
    return <div className="side-empty">在画面里点选一行字幕，或在上方切换轨道</div>;
  }

  const targets: Seg[] = mode === "line" && box.seg ? [box.seg] : mode === "sel" ? selected : [];
  const set = (patch: Record<string, string | number>) => {
    if (mode === "style" || !outLine) { patchStyleFromPanel(name, patch); return; }
    const linePatch = Object.fromEntries(Object.entries(patch).filter(([key]) => isLineField(key)));
    if (Object.keys(linePatch).length) patchLines(targets, box.lang, outLine, linePatch);
  };
  /** A label with a dot when the line sets the value itself; the dot puts the style's back */
  const mark = (label: string, ...keys: string[]): React.ReactNode =>
    mode !== "style" && outLine && keys.some(key => key in own)
      ? <span className="sd-own">{label}
        <button type="button" className="sd-reset" title="这句自己设了这个值，点一下恢复样式值"
          onClick={() => patchLines(targets, box.lang, outLine, Object.fromEntries(keys.map(key => [key, null])))} />
      </span>
      : label;
  const lineMode = mode !== "style";
  const single = mode === "line" && box.seg ? box.seg : null;
  // Positioned text sits where the original text was: it has no placement of its own
  const placeable = single && !single.pos ? single : null;
  const align = num(fields, "alignment", 2);
  const hAlign = (align - 1) % 3;
  const vAlign = Math.floor((align - 1) / 3);
  const play = getPlayRes();
  const media = video();
  // 文字识别这类逐句定位的文字：位置、字号、对齐跟着画面原文走（seg.pos），样式只管长相和整体大小
  const positioned = !!box.seg?.pos || isOcrTrack(docStore.get().tracks
    .find((track, index) => (track.id || `track-${index + 1}`) === box.trackId));
  const scale = Math.round((num(fields, "scalex", 100) + num(fields, "scaley", 100)) / 2);
  // 底板：改整个样式时管这个样式下的字，仅这句 / 选中几句时只管它们
  const plateSegs = !positioned ? []
    : lineMode ? targets.filter(seg => seg.cover)
    : plateSegsOfStyle(name, box.ownStyle === name ? box.seg : null);
  const plated = plateSegs.length > 0 && plateSegs.every(plateOn);
  // 这一句的 Style 字段写的是别的样式（不是轨道样式）：下面的改动改的就是那个样式
  const ownActive = !!box.ownStyle && box.ownStyle === name;
  // 绑定写的名字这份样式表里没有：轨道的按 origin/cn 顶着用，句子的跟随轨道
  const ownMissing = box.ownStyle && !ownActive ? box.ownStyle : null;
  const unbound = !ownActive && box.boundStyle && !getStyleNames().includes(box.boundStyle)
    ? box.boundStyle : null;
  // 用着这个样式的轨道 lane 和单独绑了它的字幕块，加起来不止一处就是共用
  const users = bindings.length + blockUses;
  const sharedTitle = [
    ...bindings.map(b => `${b.trackName} · ${laneNames()[b.lang]}`),
    ...(blockUses ? [`${blockUses} 个字幕块单独绑了它`] : []),
  ].join("\n");
  const sharedText = [bindings.length ? `${bindings.length} 条轨` : "", blockUses ? `${blockUses} 句字幕` : ""]
    .filter(Boolean).join("和");

  // 这条 lane 在绑定上对应哪个目标：默认轨存在 trackMeta 里，自定义轨按 id 找下标
  const laneTarget = box.trackId === DEFAULT_EFFECT_TRACK_ID
    ? { kind: "default" as const }
    : {
      kind: "track" as const,
      ti: docStore.get().tracks.findIndex((track, index) => (track.id || `track-${index + 1}`) === box.trackId),
    };

  return (
    <div className="style-bar">
      <SideSection title="样式">
        {lineOk && <PropRow label="改动范围" title="改整个样式，还是只给这句（或选中的几句）写 ASS 标签">
          <Segmented<Scope> value={mode}
            options={[
              { value: "style" as Scope, label: "整个样式", title: "改样式本身，用它的字幕一起变" },
              { value: "line" as Scope, label: "仅这句", title: "只改这句，样式不变；淡入淡出、位置、动画也在这里设" },
              ...(selected.length > 1
                ? [{ value: "sel" as Scope, label: `选中 ${selected.length} 句`, title: "写进选中的这几句的 ASS 标签" }]
                : []),
            ]}
            onPick={setScope} />
        </PropRow>}
        {lineMode && <div className="sd-shared">
          <span>{mode === "sel" ? `只改选中的 ${targets.length} 句` : "只改这一句"}，写成 ASS 标签；带圆点的是这句自己设的值</span>
        </div>}
        {single && <LineStyleRow box={box} seg={single} />}
        {!lineMode && <PropRow label="轨道样式" title="这条轨的这一行用哪个样式；选「整个样式」时，下面的改动改的就是它">
          <StyleSelect lang={box.lang} value={box.boundStyle}
            onPick={value => bindStyle(box.lang, value, laneTarget)} />
        </PropRow>}
        {!lineMode && users > 1 && (
          <div className="sd-shared">
            <span title={sharedTitle}>{sharedText}在用这个样式，改了会一起变</span>
            {!ownActive && <button type="button" className="side-text-btn"
              title="复制一份给这条轨单独用，之后改它不再影响别人"
              onClick={() => {
                const created = cloneStyleForLane(box.trackId, box.lang);
                if (created) toast("已复制样式「" + created + "」给这条轨");
              }}>给这条轨复制一份</button>}
          </div>
        )}
      </SideSection>

      {/* The line's Style field names another style (an opened ASS's own lines): say so */}
      {ownActive && box.seg && !single && (
        <div className="sb-note">
          <span>这一句用样式「{name}」{lineMode ? "" : "，下面改的是它"}</span>
          <button type="button" className="side-text-btn" title="这一句改用轨道样式"
            onClick={() => setSegStyle(box.seg!, box.lang, null)}>改用轨道样式</button>
        </div>
      )}

      {ownMissing && (
        <div className="sb-note">
          <span>这一句绑的是样式表里没有的「{ownMissing}」，正跟随轨道样式 {name} 显示</span>
        </div>
      )}

      {unbound && (
        <div className="sb-note">
          <span>这条轨绑的是样式表里没有的「{unbound}」，正按 {name} 显示</span>
          <button type="button" className="side-text-btn" onClick={() => {
            const created = materializeMissingStyle(box.trackId, box.lang);
            if (created) toast("已用当前样子新建样式「" + created + "」");
          }}>用当前样子新建「{unbound}」</button>
        </div>
      )}

      <SideSection title="基础">
        <PropRow label={mark("字体", "fontname")} title={missing.length ? "系统里没装这个字体，预览会用回退字体" : undefined}>
          <CustomSelect className={"sd-select" + (missing.length ? " bad" : "")} ariaLabel="字体"
            value={fontName} options={fontOptions} menuMaxHeight={320} searchable
            onChange={value => set({ fontname: value })} />
        </PropRow>
        {positioned
          ? <>
            <SliderField label={mark("大小", "scalex", "scaley")} value={scale} min={20} max={400} rangeMax={250} suffix="%"
              title={lineMode
                ? "按原文大小的百分比，只改这一句（写成 \\fscx \\fscy）"
                : "按原文大小的百分比，所有用这个样式的文字一起变"}
              onInput={value => set({ scalex: value, scaley: value })} />
            <PropRow label="底板" title="盖住画面原文的色块，颜色取自原文周围；关掉后不画，导出时仍可抹掉原文">
              <Switch on={plated} disabled={!plateSegs.length}
                title={!plateSegs.length ? "这个样式下没有带原文位置的字" : plated ? "不画底板" : "画底板"}
                onToggle={on => setPlates(plateSegs, on)} />
            </PropRow>
          </>
          : <>
            <SliderField label={mark("字号", "fontsize")} value={num(fields, "fontsize", 70)} min={8} max={400} rangeMax={200}
              onInput={value => set({ fontsize: value })} />
            {!lineMode && <SliderField label="行间距" value={lineSpacing} min={0} max={200} rangeMax={80}
              onInput={value => set({ linespacing: value })} />}
          </>}
        <PropRow label={mark("样式", "bold", "italic", "underline", "strikeout")}>
          <span className="sd-chips">
            <ToggleChip label="B" title="粗体" on={flag(fields, "bold")}
              onToggle={on => set({ bold: flagValue(on) })} />
            <ToggleChip label="I" title="斜体" on={flag(fields, "italic")}
              onToggle={on => set({ italic: flagValue(on) })} />
            <ToggleChip label="U" title="下划线" on={flag(fields, "underline")}
              onToggle={on => set({ underline: flagValue(on) })} />
            <ToggleChip label="S" title="删除线" on={flag(fields, "strikeout")}
              onToggle={on => set({ strikeout: flagValue(on) })} />
          </span>
        </PropRow>
        {!positioned && <PropRow label={mark("对齐方式", "alignment")}>
          <span className="sd-align">
            <Segmented value={hAlign} options={H_ALIGN}
              onPick={value => set({ alignment: vAlign * 3 + value + 1 })} />
            <Segmented value={vAlign} options={V_ALIGN}
              onPick={value => set({ alignment: value * 3 + hAlign + 1 })} />
          </span>
        </PropRow>}
        {placeable && <LineWrapRow box={box} seg={placeable} />}
      </SideSection>

      <SideSection title="颜色">
        <PropRow label={mark("文字", "primarycolour")}>
          <ColorField value={fields.primarycolour} palette={palette}
            onInput={value => set({ primarycolour: value })} />
        </PropRow>
        <PropRow label={mark("卡拉 OK", "secondarycolour")} title="卡拉 OK 里还没唱到的那一截用它——没有 K 轴的话画面上看不出变化">
          <ColorField value={fields.secondarycolour} palette={palette}
            onInput={value => set({ secondarycolour: value })} />
        </PropRow>
      </SideSection>

      <SideSection title="描边" collapsible>
        <PropRow label={mark("颜色", "outlinecolour")}>
          <ColorField value={fields.outlinecolour} palette={palette}
            onInput={value => set({ outlinecolour: value })} />
        </PropRow>
        <SliderField label={mark("粗细", "outline")} value={num(fields, "outline")} min={0} max={40} rangeMax={20} step={0.5}
          onInput={value => set({ outline: value })} />
        {lineMode && <SliderField label={mark("模糊", "blur")} value={num(fields, "blur")} min={0} max={50} rangeMax={10}
          step={0.5} title="边缘模糊（高斯），只能按句设"
          onInput={value => set({ blur: value })} />}
      </SideSection>

      <SideSection title="阴影" collapsible>
        {!lineMode && <PropRow label="类型">
          <Segmented value={num(fields, "borderstyle", 1)}
            options={[
              { value: 1, label: "投影", title: "BorderStyle 1：描边 + 阴影" },
              { value: 3, label: "底框", title: "BorderStyle 3：阴影色变成整块不透明底框" },
            ]}
            onPick={value => set({ borderstyle: value })} />
        </PropRow>}
        <PropRow label={mark("颜色", "backcolour")} title="阴影色；类型选「底框」时它是底框的颜色">
          <ColorField value={fields.backcolour} palette={palette}
            onInput={value => set({ backcolour: value })} />
        </PropRow>
        <SliderField label={mark("距离", "shadow")} value={num(fields, "shadow")} min={0} max={40} rangeMax={20} step={0.5}
          onInput={value => set({ shadow: value })} />
      </SideSection>

      <SideSection title="变换" collapsible defaultOpen={false}>
        <SliderField label={mark("横向缩放", "scalex")} value={num(fields, "scalex", 100)} min={10} max={400} rangeMax={200} suffix="%"
          onInput={value => set({ scalex: value })} />
        <SliderField label={mark("纵向缩放", "scaley")} value={num(fields, "scaley", 100)} min={10} max={400} rangeMax={200} suffix="%"
          onInput={value => set({ scaley: value })} />
        <SliderField label={mark("字间距", "spacing")} value={num(fields, "spacing")} min={-20} max={100} rangeMax={40}
          onInput={value => set({ spacing: value })} />
        <SliderField label={mark("旋转", "angle")} value={num(fields, "angle")} min={-360} max={360} suffix="°"
          onInput={value => set({ angle: value })} />
        {placeable && <LineOriginRow box={box} seg={placeable} />}
        {lineMode && <>
          <SliderField label={mark("立体旋转 X", "frx")} value={num(fields, "frx")} min={-360} max={360} rangeMax={180}
            suffix="°" title="绕横轴翻转，只能按句设；选中框只是近似"
            onInput={value => set({ frx: value })} />
          <SliderField label={mark("立体旋转 Y", "fry")} value={num(fields, "fry")} min={-360} max={360} rangeMax={180}
            suffix="°" title="绕竖轴翻转，只能按句设；选中框只是近似"
            onInput={value => set({ fry: value })} />
          <SliderField label={mark("横向斜切", "fax")} value={num(fields, "fax")} min={-2} max={2} step={0.05}
            title="只能按句设；选中框只是近似" onInput={value => set({ fax: value })} />
          <SliderField label={mark("纵向斜切", "fay")} value={num(fields, "fay")} min={-2} max={2} step={0.05}
            title="只能按句设；选中框只是近似" onInput={value => set({ fay: value })} />
        </>}
      </SideSection>

      {(placeable || !positioned) && <SideSection key={placeable ? "place" : "margin"}
        title={placeable ? "位置" : "边距"} collapsible
        defaultOpen={!!placeable && !!laneAssOf(placeable, box.lang)?.line?.position}>
        {placeable && <LinePlaceRows box={box} seg={placeable} />}
        {!positioned && <>
          <SliderField label={mark("左边距", "marginl")} value={num(fields, "marginl")} min={0} max={play.x - 1}
            onInput={value => set({ marginl: value })} />
          <SliderField label={mark("右边距", "marginr")} value={num(fields, "marginr")} min={0} max={play.x - 1}
            onInput={value => set({ marginr: value })} />
          <SliderField label={mark("垂直边距", "marginv")} value={num(fields, "marginv")} min={0} max={play.y - 1}
            disabled={ignoresMarginV(align)}
            title={ignoresMarginV(align) ? "垂直居中时 libass 忽略 MarginV" : undefined}
            onInput={value => set({ marginv: value })} />
        </>}
      </SideSection>}

      {single && <LineMaskSection box={box} seg={single} />}
      {single && <TransformPanel box={box} seg={single} />}
      {single && <LineMiscSection box={box} seg={single} />}

      <div className="sd-foot">
        <span className="sb-meta" title="画布（PlayRes）：位置、字号、边距都按这个尺寸算">
          画布 {play.x}×{play.y}{media?.videoWidth ? ` · 视频 ${media.videoWidth}×${media.videoHeight}` : ""}
        </span>
        {!!media?.videoWidth && (media.videoWidth !== play.x || media.videoHeight !== play.y) && (
          <button type="button" className="side-text-btn"
            title="把画布改成视频的尺寸，样式和每句的位置、字号、描边、遮罩、绘图跟着缩放"
            onClick={() => resamplePlayRes({ x: media.videoWidth, y: media.videoHeight })}>改成视频尺寸</button>
        )}
        <button type="button" className="side-text-btn" onClick={() => modalStore.set({ tplOpen: true })}>用文本编辑样式表…</button>
      </div>
    </div>
  );
}
