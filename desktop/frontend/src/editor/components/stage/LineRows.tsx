import { CustomSelect } from '../../../components/CustomSelect';
import { drawScale, formatDrawing, parseDrawing, rectPath } from '../../../subtitles/ass/drawing';
import { tag, type Clip } from '../../../subtitles/ass/tags';
import { getStyleNames } from '../../ass';
import { laneAssOf, setLaneFields, setLineTag } from '../../lib/lineEdit';
import { anchorOf } from '../../lib/stageDrag';
import type { SubtitleBox } from '../../lib/stageHit';
import { setSegStyle } from '../../lib/styleEdit';
import type { Seg } from '../../types';
import { PropRow, Segmented, SideSection, SliderField, Switch, ToggleChip } from '../ui/fields';

/**
 * What only a single line can set (its Style, placement tags, clip and event fields).
 * The style panel puts each piece in the section it belongs to when the scope is this line.
 */
interface LineProps { box: SubtitleBox; seg: Seg }

/** Where the line is anchored now: what a new \pos, \move or \org starts from */
function anchorPoint(box: SubtitleBox): [number, number] {
  const anchor = box.rotation ?? anchorOf(box.block, box.align);
  return [Math.round(anchor.x), Math.round(anchor.y)];
}

export function LineStyleRow({ box, seg }: LineProps) {
  const own = seg.style?.[box.lang] ?? "";
  const styleOptions = [
    { value: "", label: "跟随轨道" },
    ...[...new Set([...getStyleNames(), ...(own ? [own] : [])])].map(value => ({ value, label: value })),
  ];
  return (
    <PropRow label="这句样式" title="ASS 的 Style 字段：这一句用哪个样式">
      <CustomSelect className="sd-select" ariaLabel="这一句的样式" value={own} options={styleOptions}
        onChange={value => setSegStyle(seg, box.lang, value || null)} />
    </PropRow>
  );
}

export function LineWrapRow({ box: { lang }, seg }: LineProps) {
  const value = laneAssOf(seg, lang)?.line?.wrap?.v;
  const wrap = typeof value === "number" ? value : -1;
  return (
    <PropRow label="折行" title="这一句怎么折行；默认按文件的设置">
      <Segmented<number> value={wrap}
        options={[
          { value: -1, label: "默认", title: "按文件（NNK 自己的字幕：放不下才换行）" },
          { value: 1, label: "填满", title: "一行放满了才换行" },
          { value: 0, label: "上宽", title: "各行差不多宽，上面一行宽一点" },
          { value: 3, label: "下宽", title: "各行差不多宽，下面一行宽一点" },
          { value: 2, label: "不折", title: "不自动换行，只在手动换行处换" },
        ]}
        onPick={value => setLineTag(seg, lang, "wrap", value < 0 ? null : tag("q", value), "wrap:" + lang)} />
    </PropRow>
  );
}

export function LineOriginRow({ box, seg }: LineProps) {
  const lang = box.lang;
  const origin = laneAssOf(seg, lang)?.line?.origin;
  return (
    <PropRow label="旋转中心" title="开：旋转绕画面上的十字转，在画面里拖它">
      <Switch on={!!origin}
        onToggle={on => setLineTag(seg, lang, "origin", on ? tag("org", anchorPoint(box)) : null, "org:" + lang)} />
    </PropRow>
  );
}

export function LinePlaceRows({ box, seg }: LineProps) {
  const lang = box.lang;
  const position = laneAssOf(seg, lang)?.line?.position;
  const move = position?.n === "move" ? position.v as number[] : null;
  const duration = Math.max(0, Math.round((seg.t1 - seg.t0) * 1000));
  const setMoveTimes = (t1: number, t2: number) => {
    if (!move) return;
    // Over the whole line is how a \move without times reads: write it that way
    const whole = t1 <= 0 && t2 >= duration;
    setLineTag(seg, lang, "position", tag("move", whole ? move.slice(0, 4) : [...move.slice(0, 4), t1, t2]),
      "move-time:" + lang);
  };

  return (
    <>
      <PropRow label="固定位置" title="开：这句钉在画面上的一个点，在画面里拖它；关：按边距排">
        <Switch on={!!position}
          title={position ? "回到按边距排" : "钉在现在的位置"}
          onToggle={on => setLineTag(seg, lang, "position", on ? tag("pos", anchorPoint(box)) : null, "pos:" + lang)} />
      </PropRow>
      <PropRow label="移动" title="开：从起点移到终点，在画面里拖两端">
        <Switch on={!!move}
          onToggle={on => {
            const [x, y] = position?.n === "pos" ? position.v as number[] : move ? move.slice(0, 2) : anchorPoint(box);
            setLineTag(seg, lang, "position", tag(on ? "move" : "pos", on ? [x, y, x, y] : [x, y]), "move:" + lang);
          }} />
      </PropRow>
      {move && <>
        <SliderField label="开始移动" value={move[4] ?? 0} min={0} max={duration} step={10} suffix="ms"
          title="从这一句开头算"
          onInput={value => setMoveTimes(value, Math.max(value, move[5] ?? duration))} />
        <SliderField label="停止移动" value={move[5] ?? duration} min={0} max={duration} step={10} suffix="ms"
          onInput={value => setMoveTimes(Math.min(move[4] ?? 0, value), value)} />
      </>}
    </>
  );
}

export function LineMaskSection({ box, seg }: LineProps) {
  const lang = box.lang;
  const lane = laneAssOf(seg, lang);
  const clip = lane?.line?.clip;
  const content = box.block.content;
  return (
    <SideSection title="遮罩与图层" collapsible defaultOpen={!!clip || !!lane?.layer}>
      <PropRow label="遮罩" title="只显示框里的部分；反向则只显示框外。在画面里拖四条边">
        <Switch on={!!clip}
          onToggle={on => setLineTag(seg, lang, "clip", on ? tag("clip", {
            rect: [Math.floor(content.left), Math.floor(content.top),
              Math.ceil(content.left + content.width), Math.ceil(content.top + content.height)],
          }) : null, "clip:" + lang)} />
        {clip && <ToggleChip label="反向" title="只显示框外" on={clip.n === "iclip"}
          onToggle={on => setLineTag(seg, lang, "clip", tag(on ? "iclip" : "clip", clip.v), "clip:" + lang)} />}
        {clip && <ToggleChip label="路径" title="开：遮罩是任意形状，在画面里拖点、双击边加点；关：回到矩形"
          on={!("rect" in (clip.v as Clip))}
          onToggle={on => setLineTag(seg, lang, "clip", tag(clip.n, on ? clipAsPath(clip.v as Clip) : clipAsRect(clip.v as Clip)),
            "clip:" + lang)} />}
      </PropRow>
      <SliderField label="图层" value={lane?.layer ?? 0} min={0} max={99} rangeMax={10}
        title="Layer：数大的画在上面，同层的字幕才会互相避让"
        onInput={value => setLaneFields(seg, lang, { layer: value })} />
    </SideSection>
  );
}

export function LineMiscSection({ box, seg }: LineProps) {
  const lang = box.lang;
  const lane = laneAssOf(seg, lang);
  return (
    <SideSection title="其他" collapsible defaultOpen={!!lane?.actor || !!lane?.effect || !!lane?.noFx}>
      <PropRow label="说话人" title="ASS 的 Name 字段；空着就用轨道名">
        <TextInput value={lane?.actor ?? ""} placeholder={box.trackName}
          onInput={value => setLaneFields(seg, lang, { actor: value || undefined })} />
      </PropRow>
      <PropRow label="Effect" title="ASS 的 Effect 字段，原样写出">
        <TextInput value={lane?.effect ?? ""}
          onInput={value => setLaneFields(seg, lang, { effect: value })} />
      </PropRow>
      <PropRow label="跳过特效" title="这条轨的逐字特效跳过这一句">
        <Switch on={!!lane?.noFx} onToggle={on => setLaneFields(seg, lang, { noFx: on })} />
      </PropRow>
    </SideSection>
  );
}

/** A rectangular clip as a path of four corners (a path clip is returned as it is) */
function clipAsPath(clip: Clip): Clip {
  if (!("rect" in clip)) return clip;
  const [l, t, r, b] = clip.rect;
  return { path: formatDrawing(rectPath(l, t, r, b)) };
}

/** A path clip as the rectangle around it */
function clipAsRect(clip: Clip): Clip {
  if ("rect" in clip) return clip;
  const k = drawScale(clip.scale);
  const pts = (parseDrawing(clip.path) ?? []).flatMap(c => [c.start, ...c.segs.map(s => s.to)]);
  if (!pts.length) return { rect: [0, 0, 0, 0] };
  const xs = pts.map(p => p.x / k), ys = pts.map(p => p.y / k);
  return { rect: [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))] };
}

/** A text field that writes as you type (one undo step per burst, see lineEdit) */
function TextInput({ value, placeholder, onInput }: {
  value: string; placeholder?: string; onInput(value: string): void;
}) {
  return <input className="sd-input" value={value} placeholder={placeholder} spellCheck={false}
    onChange={event => onInput(event.target.value)} />;
}
