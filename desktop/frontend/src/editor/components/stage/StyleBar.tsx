import { useEffect, useMemo } from 'react';
import { shallowEqual } from '../../../home/lib/createStore';
import { getPlayRes, getStyleNames, resolveStyle } from '../../ass';
import { video } from '../../lib/media';
import { boxForLane, laneOfBox } from '../../lib/stageHit';
import type { LaneRef } from '../../lib/stageHit';
import {
  applyTemplate, laneMetaOf, laneTemplate, patchLaneStyle, saveLaneAsTemplate, segTemplate, setSegStyle, styleFields, styleLineSpacing,
  templateLabel, templateNameError, templateNames, trackIndexOf, usedTemplateLabel,
} from '../../lib/styleEdit';
import { docStore, laneNames, segsOf, trackName } from '../../store/docStore';
import { layoutStore } from '../../store/layoutStore';
import { playStore } from '../../store/playStore';
import { askModal, modalStore, showCtx, toast } from '../../store/uiStore';
import { PropRow, Segmented, SideSection, Switch } from '../ui/fields';
import { TemplateSelect } from '../ui/TemplateSelect';
import { isOcrTrack } from '../../lib/screenTextDoc';
import { plateOn, plateSegsOfLane, setPlates } from '../../lib/segPos';
import {
  laneAssOf, lineFieldsOf, outputLineOf, patchLines, selectedOnTrack,
} from '../../lib/lineEdit';
import {
  LineMaskSection, LineMiscSection, LineOriginRow, LinePlaceRows, LineStyleRow, LineWrapRow,
} from './LineRows';
import { StyleSections } from './StyleSections';
import { TransformPanel } from './TransformPanel';
import { resamplePlayRes } from '../../lib/playRes';
import { isLineField, withLineDefaults } from '../../../subtitles/ass/lineEdit';
import type { Seg } from '../../types';
import { selStore } from '../../store/selectionStore';
import { leaveStyleScope, selectLane, setStyleScope, stageStore } from '../../store/stageStore';
import type { StyleScope } from '../../store/stageStore';

/**
 * 右栏「样式」页。轨道套用一个模板，在这里微调只改这条轨道的这一行，模板不动；
 * 选「仅这句」则写成那一句的 ASS 标签（只能按句设的项见 LineRows）。
 *
 * 读值一律走 styleFields（23 字段原文），绝不走 AssStyle——后者丢了 SecondaryColour /
 * Underline / StrikeOut / Angle / BorderStyle / Encoding，正好是这里要编辑的一大半。
 *
 * lane 由样式页自己管（当前轨 + 原文/译文），不跟画面里的选中框绑死：
 * 点别处取消了选中，面板照样能改；点画面里的字幕时样式页会跟过来。
 */
export function StyleBar({ lane }: { lane: LaneRef }) {
  const { trackId, lang } = lane;
  const { styles, version } = docStore.use(
    s => ({ styles: s.styles, version: s.version }), shallowEqual);
  const scope = stageStore.use(s => s.scope);
  selStore.use(s => s.selSet);
  const ti = trackIndexOf(trackId);
  // 切到别的句或进出空隙时重算当前句，播放中同一句内不重渲染
  playStore.use(s => {
    if (!trackId) return null;
    if (lane.seg) return s.t >= lane.seg.t0 && s.t < lane.seg.t1 ? lane.seg : null;
    const segs = segsOf(ti);
    let fallback: Seg | null = null;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (s.t >= seg.t0 && s.t < seg.t1) {
        if (!seg.pos) return seg;
        fallback ??= seg;
      }
    }
    return fallback;
  });
  // 「整条轨道 / 仅这句」离开样式页也保持记住；只有临时的「选中几句」收起
  useEffect(() => () => leaveStyleScope(), []);

  const box = trackId ? boxForLane({ trackId, lang, seg: lane.seg }) : null;
  // "This line only": the panel shows the style with the line's own tags over it, and writes
  // tags. Positioned on-screen text (seg.pos) takes the ones about how it looks
  const outLine = box ? outputLineOf(box.trackId, box.lang) : undefined;
  const lineOk = !!box?.seg && !!outLine;
  const selected = lineOk && box ? selectedOnTrack(box.trackId) : [];
  const mode: StyleScope = !lineOk ? "track" : scope === "sel" && selected.length < 2 ? layoutStore.get().styleScope : scope;
  const lineMode = mode !== "track";
  // 改整条轨道时看的是轨道的样式，哪怕画面上这句单独用了别的模板
  const name = !box ? "" : lineMode ? box.styleName : resolveStyle(box.boundStyle ?? "", box.lang);
  const styleOwn = useMemo(() => (name ? styleFields(name) : null), [name, styles, version]);
  const lineSpacing = useMemo(() => (name ? styleLineSpacing(name) : 0), [name, styles, version]);
  const own = lineMode && box?.seg && outLine ? lineFieldsOf(box.seg, box.lang, outLine) : {};
  const fields: Record<string, string> | null = styleOwn
    ? { ...(lineMode ? withLineDefaults(styleOwn) : styleOwn), ...own as Record<string, string> } : null;

  if (!box && laneMetaOf(trackId, lang)?.hidden) {
    return <div className="side-empty">这条轨道的{laneNames()[lang]}隐藏了，显示出来才能调样式</div>;
  }
  if (!box || !fields) {
    return <div className="side-empty">在画面里点选一行字幕，或在上方切换轨道</div>;
  }

  const targets: Seg[] = mode === "line" && box.seg ? [box.seg] : mode === "sel" ? selected : [];
  const set = (patch: Record<string, string | number>) => {
    if (!lineMode || !outLine) { patchLaneStyle(box.trackId, box.lang, patch); return; }
    const linePatch = Object.fromEntries(Object.entries(patch).filter(([key]) => isLineField(key)));
    if (Object.keys(linePatch).length) patchLines(targets, box.lang, outLine, linePatch);
  };
  /** A label with a dot when the line sets the value itself; the dot puts the style's back */
  const mark = (label: string, ...keys: string[]): React.ReactNode =>
    lineMode && outLine && keys.some(key => key in own)
      ? <span className="sd-own">{label}
        <button type="button" className="sd-reset" title="这句自己设了这个值，点一下恢复"
          onClick={() => patchLines(targets, box.lang, outLine, Object.fromEntries(keys.map(key => [key, null])))} />
      </span>
      : label;
  const single = mode === "line" && box.seg ? box.seg : null;
  // Positioned text sits where the original text was: it has no placement of its own
  const placeable = single && !single.pos ? single : null;
  const play = getPlayRes();
  const media = video();
  const positioned = !!box.seg?.pos || isOcrTrack(docStore.get().tracks[ti]);
  // 底板：改整条轨道时管轨道上的字，仅这句 / 选中几句时只管它们
  const plateSegs = !positioned ? []
    : lineMode ? targets.filter(seg => seg.cover) : plateSegsOfLane(box.trackId, box.lang);
  const plated = plateSegs.length > 0 && plateSegs.every(plateOn);

  const names = getStyleNames();
  const { template, adjusted } = laneTemplate(box.trackId, box.lang);
  const hasTemplate = templateNames().includes(template);
  const missing = box.boundStyle && !names.includes(box.boundStyle) ? box.boundStyle : null;
  const ownMissing = box.ownStyle && !names.includes(box.ownStyle) ? box.ownStyle : null;
  // 单独用了别的模板的句子不跟着轨道变，得说一声
  const ownActive = !!box.ownStyle && box.ownStyle === box.styleName;
  const strays = lineMode ? 0 : segsOf(ti).filter(seg => {
    const style = seg.style?.[box.lang];
    return !!style && names.includes(style);
  }).length;

  const revert = () => applyTemplate(box.trackId, box.lang, template);
  const saveAs = async () => {
    const wanted = await askModal({
      title: "存为新模板", hint: "别的轨道也能应用它", value: templateNameError(trackName(ti)) ? "新模板" : trackName(ti), okLabel: "保存",
    });
    if (typeof wanted !== "string") return;
    const error = templateNameError(wanted);
    if (error) { toast(error); return; }
    const created = saveLaneAsTemplate(box.trackId, box.lang, wanted.trim());
    if (created) toast("已存为模板「" + created + "」");
  };
  const menu = (event: React.MouseEvent) => showCtx(event, [
    { label: "存为新模板…", onClick: () => void saveAs() },
    {
      label: "应用到其他轨道…", disabled: !docStore.get().tracks.length,
      onClick: () => modalStore.set({ applyFrom: { trackId: box.trackId, lang: box.lang } }),
    },
    "-",
    { label: "样式管理器…", onClick: () => modalStore.set({ stylesOpen: true }) },
  ], event.currentTarget);

  return (
    <div className="style-bar">
      <SideSection title="模板">
        {lineOk && <PropRow label="修改">
          <Segmented<StyleScope> value={mode}
            options={[
              { value: "track", label: "整条轨道", title: `这条轨道的${laneNames()[box.lang]}一起变，别的轨道不变` },
              { value: "line", label: "仅这句", title: "只改这一句；淡入淡出、位置、动画也在这里设" },
              ...(selected.length > 1
                ? [{ value: "sel" as StyleScope, label: `选中 ${selected.length} 句`, title: "只改选中的这几句" }]
                : []),
            ]}
            onPick={next => {
              setStyleScope(next);
              if (next === "line" && box?.seg) selectLane(laneOfBox(box));
            }} />
        </PropRow>}
        {single && <LineStyleRow box={box} seg={single} />}
        {!lineMode && <PropRow label="样式模板">
          <TemplateSelect value={template} ariaLabel="样式模板"
            onPick={picked => applyTemplate(box.trackId, box.lang, picked)} />
          <button type="button" className="side-icon-btn" title="更多" aria-label="更多模板操作" onClick={menu}>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth="2.2" strokeLinecap="round" /></svg>
          </button>
        </PropRow>}
        {!lineMode && adjusted && hasTemplate && <div className="sd-shared">
          <span>本轨道样式已与模板不同</span>
          <button type="button" className="side-text-btn" title={`还原到「${templateLabel(template)}」模板的样式`}
            onClick={revert}>恢复到模板</button>
        </div>}
        {lineMode && <div className="sd-shared">
          <span>带圆点的是{mode === "sel" ? "这几句" : "这句"}单独生效的值</span>
        </div>}
        {!lineMode && (ownActive && box.seg
          ? <div className="sd-shared">
            <span>画面上这句单独用了「{usedTemplateLabel(segTemplate(box.ownStyle!))}」，不跟着轨道变</span>
            <button type="button" className="side-text-btn"
              onClick={() => setSegStyle(box.seg!, box.lang, null)}>改为跟随</button>
          </div>
          : strays > 0 && <div className="sd-shared"><span>有 {strays} 句单独用了别的模板，不跟着轨道变</span></div>)}
      </SideSection>

      {ownMissing && (
        <div className="sb-note"><span>找不到这句用的模板「{ownMissing}」，先跟随轨道</span></div>
      )}
      {missing && (
        <div className="sb-note"><span>找不到模板「{missing}」，先用「{templateLabel(template)}」</span></div>
      )}

      <StyleSections fields={fields} lineSpacing={lineSpacing} set={set} mark={mark}
        lineMode={lineMode} positioned={positioned}
        plate={<PropRow label="底板" title="盖住画面原文的色块，颜色取自原文周围；关掉后不画，导出时仍可抹掉原文">
          <Switch on={plated} disabled={!plateSegs.length}
            title={!plateSegs.length ? "没有带原文位置的字" : plated ? "不画底板" : "画底板"}
            onToggle={on => setPlates(plateSegs, on)} />
        </PropRow>}
        place={placeable ? {
          wrap: <LineWrapRow box={box} seg={placeable} />,
          origin: <LineOriginRow box={box} seg={placeable} />,
          rows: <LinePlaceRows box={box} seg={placeable} />,
          open: !!laneAssOf(placeable, box.lang)?.line?.position,
        } : undefined} />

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
      </div>
    </div>
  );
}
