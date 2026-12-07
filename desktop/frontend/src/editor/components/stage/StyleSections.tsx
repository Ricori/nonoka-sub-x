import { useEffect, useMemo, useState } from 'react';
import { CustomSelect } from '../../../components/CustomSelect';
import { parseSheet } from '../../../subtitles/styles';
import { ignoresMarginV } from '../../../subtitles/layout';
import { systemFonts } from '../../../bridge/systemFonts';
import { BUNDLED_FONTS } from '../../constants';
import { fontsMissing, getPlayRes } from '../../ass';
import { docStore } from '../../store/docStore';
import { PropRow, Segmented, SideSection, SliderField, ToggleChip } from '../ui/fields';
import { ColorField } from '../ui/ColorField';

/**
 * 一个样式的全部外观设置，覆盖 ASS 的 23 个字段，按 CapCut 的分节排版。
 * 样式页（改轨道或单句）和样式管理器（改模板）共用；只有单句才有的项由调用方塞进来。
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

export interface StyleSectionsProps {
  fields: Record<string, string>;
  lineSpacing: number;
  set(patch: Record<string, string | number>): void;
  /** 单句自己设过的值在标签上加个圆点，点一下恢复 */
  mark?(label: string, ...keys: string[]): React.ReactNode;
  /** 改的是单句：多出只能按句设的项，少掉只能按样式设的项 */
  lineMode?: boolean;
  /** 文字识别这类逐句定位的文字：位置、字号、对齐跟着画面原文走，样式只管长相和整体大小 */
  positioned?: boolean;
  /** 底板开关，只有 positioned 才用 */
  plate?: React.ReactNode;
  /** 单句自己的摆放设置 */
  place?: { wrap: React.ReactNode; origin: React.ReactNode; rows: React.ReactNode; open: boolean };
}

export function StyleSections({
  fields, lineSpacing, set, mark = label => label, lineMode = false, positioned = false, plate, place,
}: StyleSectionsProps) {
  const styles = docStore.use(s => s.styles);
  const [missing, setMissing] = useState<string[]>([]);
  const [installed, setInstalled] = useState<string[]>([]);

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

  // 缺字检测是异步的（@font-face 懒加载，没先 load 一遍量到的是回退字体）
  const fontName = fields.fontname ?? "";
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

  const align = num(fields, "alignment", 2);
  const hAlign = (align - 1) % 3;
  const vAlign = Math.floor((align - 1) / 3);
  const play = getPlayRes();
  const scale = Math.round((num(fields, "scalex", 100) + num(fields, "scaley", 100)) / 2);

  return (
    <>
      <SideSection title="基础">
        <PropRow label={mark("字体", "fontname")} title={missing.length ? "系统里没装这个字体，预览会用回退字体" : undefined}>
          <CustomSelect className={"sd-select" + (missing.length ? " bad" : "")} ariaLabel="字体"
            value={fontName} options={fontOptions} menuMaxHeight={320} searchable
            onChange={value => set({ fontname: value })} />
        </PropRow>
        {positioned
          ? <>
            <SliderField label={mark("大小", "scalex", "scaley")} value={scale} min={20} max={400} rangeMax={250} suffix="%"
              title="按原文大小的百分比"
              onInput={value => set({ scalex: value, scaley: value })} />
            {plate}
          </>
          : <>
            <SliderField label={mark("字号", "fontsize")} value={num(fields, "fontsize", 70)} min={8} max={400} rangeMax={200}
              onInput={value => set({ fontsize: value })} />
            {!lineMode && <SliderField label="行间距" value={lineSpacing} min={0} max={200} rangeMax={80}
              onInput={value => set({ linespacing: value })} />}
          </>}
        <PropRow label={mark("字形", "bold", "italic", "underline", "strikeout")}>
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
        {place?.wrap}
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
        {place?.origin}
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

      {(place || !positioned) && <SideSection key={place ? "place" : "margin"}
        title={place ? "位置" : "边距"} collapsible defaultOpen={!!place?.open}>
        {place?.rows}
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
    </>
  );
}
