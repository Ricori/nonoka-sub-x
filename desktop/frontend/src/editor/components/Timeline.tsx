import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { shallowEqual } from '../../home/lib/createStore';
import { LBL_W_MIN, PAD_Y, RULER_H0 } from '../constants';
import { clipboardCount, copySegments, cutSegments, pasteSegments } from '../lib/clipboard';
import { addSegmentAt, deleteSegment } from '../lib/edits';
import { laneTiAt, startMarquee } from '../lib/laneDrag';
import { buildRows, rowDisplayH } from '../lib/rows';
import { selectAllItem, selectMenuItems } from '../lib/selectAll';
import { withKey } from '../lib/shortcuts';
import { splitHandler } from '../lib/split';
import { editLineOnStage } from '../lib/stageDrag';
import { trackMenuItems } from '../lib/trackMenu';
import { deleteSelectedSegs, keepSelectedSegs } from '../lib/videoEdit';
import { setComment } from '../lib/lineEdit';
import { docStore, segsOf } from '../store/docStore';
import { dragStore } from '../store/dragStore';
import { layoutStore, saveLayout, tlCap } from '../store/layoutStore';
import { playStore } from '../store/playStore';
import { selStore, setActiveTrack } from '../store/selectionStore';
import { setTlEls, syncTlMetrics, tlScroll, tlStore } from '../store/tlStore';
import { modalStore, showCtx } from '../store/uiStore';
import { clearVsel, setVideoActive } from '../store/vselStore';
import {
  ensureBlkWin, innerWidth, isFocused, pastEnd, setZoom, syncZoomRange, tAtClientX, viewStore, xOf,
} from '../store/viewStore';
import { Lane } from './Lane';
import { Ruler } from './Ruler';
import { TimelineToolbar } from './TimelineToolbar';
import { TrackLabels } from './TrackLabels';
import { CutShade, VideoRow } from './VideoRow';
import { VScrollbar } from './VScrollbar';
import { WaveRow } from './WaveRow';
import type { CtxItem, Lang } from '../types';

function Playhead() {
  const t = playStore.use(s => s.t);
  // xOf() 吃 pps、t0，聚焦成片时还吃片段，都得订阅（相加当快照会漏掉「一增一减」那种组合）
  viewStore.use(s => ({ pps: s.pps, t0: s.t0, pieces: s.pieces, focus: s.focus }), shallowEqual);
  return <div className="playhead" id="playhead" style={{ left: xOf(t) + "px" }} />;
}

function Marquee() {
  const m = dragStore.use(s => s.marquee);
  if (!m) return null;
  return <div className="marquee"
    style={{ left: m.left + "px", top: m.top + "px", width: m.w + "px", height: m.h + "px" }} />;
}

/** 打开右侧「字幕」页并聚焦原文/译文框；页面刚切过去，等它渲染出来再聚焦 */
function focusText(lang: Lang) {
  modalStore.set({ sideTab: "subtitle" });
  requestAnimationFrame(() => document.getElementById("insp-" + lang)?.focus());
}

export function Timeline() {
  docStore.use(s => s.version);
  // 聚焦成片时 inner 宽度是成片时长，片段一变就得跟着变
  viewStore.use(
    s => ({ pps: s.pps, t0: s.t0, t1: s.t1, pieces: s.pieces, focus: s.focus }), shallowEqual);
  // rowH 决定各行高度，tlViewH 决定轨道区可视高度（tlCap）——少订阅一个，
  // 拖 hsplit 就只改了 store 不重渲染，看起来像「拖不动」
  layoutStore.use(s => ({ rowH: s.rowH, tlViewH: s.tlViewH }), shallowEqual);
  const { left, w } = tlStore.use(s => ({ left: s.left, w: s.w }), shallowEqual);
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);
  const [, forceTick] = useState(0);

  useLayoutEffect(() => {
    setTlEls(scrollRef.current, innerRef.current);
    syncTlMetrics();
    return () => setTlEls(null, null);
  }, []);

  // 视口宽或时长变了 → 缩放下限也跟着变
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { if (syncZoomRange()) saveLayout(); syncTlMetrics(); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 轨道区可视高度上限跟着窗口走
  useEffect(() => {
    const onResize = () => { forceTick(n => n + 1); syncTlMetrics(); };
    addEventListener("resize", onResize);
    return () => removeEventListener("resize", onResize);
  }, []);

  /**
   * 滚轮：Ctrl 以光标为锚点缩放，Alt 纵向滚轨道，其余横向滚动；deltaMode 归一化后触控板更顺。
   * 要 preventDefault，所以不能用 React 的 onWheel（合成事件是被动的）。
   */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setZoom(viewStore.get().pps * Math.exp(-e.deltaY * unit * 0.0012), e.clientX);
        saveLayout();
        return;
      }
      // 纵向滚轮也映射为横向滚动；已有横向分量（deltaX）时直接用
      const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit;
      if (!d) return;
      e.preventDefault();
      if (e.altKey) el.scrollTop += d; else el.scrollLeft += d;
      syncTlMetrics();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const rows = buildRows();

  // 行高/轨道数变了：滚动高度跟着变，自绘滚动条与块窗口要重算
  useLayoutEffect(() => { syncTlMetrics(); });

  function onScroll() {
    // 标签栏跟着纵向滚。纵向关了原生条，浏览器也就不派发 scroll 事件给它
    const sc = tlScroll();
    if (labelsRef.current && sc) labelsRef.current.scrollTop = sc.scrollTop;
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      syncTlMetrics();
      ensureBlkWin();
    });
  }

  /**
   * 时间轴级框选：挂在 inner 上，连轨道下方那块不属于任何 lane 的空白也覆盖到。
   * 落在块上交给 lane 自己的选中/拖动，落在标尺/波形/视频行上交给它们自己。
   */
  function onInnerDown(e: React.PointerEvent) {
    const el = e.target as HTMLElement;
    // 视频轨之外的任何点击（左右键都算）都放下视频轨上的选中，Delete 才不会删到看不见的东西
    if ((e.button === 0 || e.button === 2) && !el.closest("#videorow")) { clearVsel(); setVideoActive(false); }
    if (e.button !== 0) return;
    if (el.closest(".blk")) return;
    if (el.closest("#ruler") || el.closest("#waverow") || el.closest("#videorow")) return;
    const ti = laneTiAt(e.clientY);
    startMarquee(e, ti == null ? selStore.get().curTrack : ti);
  }

  /**
   * 双击块 → 跳到这句、在画面上改字（画面上没有它就用右侧编辑框）；双击空白 → 在该处新建字幕。
   * 按下时指针被 inner 捕获，dblclick 的 target 也成了 inner，所以按坐标找点中的是什么。
   */
  function onInnerDoubleClick(e: React.MouseEvent) {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;   // 修饰键点选，不是要改字
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const lane = el?.closest<HTMLElement>(".lane");
    if (!lane) return;
    e.preventDefault();
    const ti = +(lane.dataset.ti ?? "-1"), lang = lane.dataset.lang as Lang;
    const blk = el?.closest<HTMLElement>(".blk");
    if (blk) {
      if (!editLineOnStage(ti, +(blk.dataset.i ?? "-1"), lang)) focusText(lang);
      return;
    }
    if (lane.matches(".hiddenlane") || pastEnd(e.clientX)) return;
    setActiveTrack(ti, { silent: true });
    addSegmentAt(tAtClientX(e.clientX));
  }

  /** 时间轴右键：字幕块上给复制/剪切/粘贴/删除字幕，空白处给新建/粘贴和轨道设置，都能全选，外加按选区剪视频轨（视频行有自己的菜单） */
  function onInnerCtx(e: React.MouseEvent) {
    const items: CtxItem[] = [];
    const onBlk = !!(e.target as HTMLElement).closest(".blk");
    // 落在字幕轴（lane）内才给字幕编辑项，标尺/波形上不给
    const ti = laneTiAt(e.clientY);
    const n = selStore.get().selSet.size;
    const clipN = clipboardCount();
    if (ti != null) {
      const tc = tAtClientX(e.clientX);
      const out = pastEnd(e.clientX);   // 片尾之后放不了字幕
      const pasteItem: CtxItem = {
        label: withKey(clipN > 1 ? `粘贴（${clipN} 句）` : "粘贴", "paste"),
        disabled: !clipN || out,
        onClick: () => pasteSegments({ ti, at: tc }),
      };
      if (onBlk) {
        // Notes: the lane under the pointer, for the selection when the block is in it
        const target = e.target as HTMLElement;
        const lang = (target.closest(".lane") as HTMLElement | null)?.dataset.lang as Lang | undefined;
        const seg = segsOf(ti)[Number((target.closest(".blk") as HTMLElement).dataset.i)];
        const sel = selStore.get().selSet;
        const segs = seg && sel.has(seg) ? segsOf(ti).filter(s => sel.has(s)) : seg ? [seg] : [];
        const note = !!(lang && seg?.ass?.[lang]?.comment);
        items.push(
          { label: withKey(n > 1 ? `复制（${n} 句）` : "复制", "copy"), onClick: () => copySegments() },
          { label: withKey(n > 1 ? `剪切（${n} 句）` : "剪切", "cut"), onClick: () => cutSegments() },
          pasteItem,
          { label: withKey(n > 1 ? `删除字幕（${n} 句）` : "删除字幕", "deleteSel"), danger: true, onClick: () => deleteSegment() },
          "-",
          ...selectMenuItems(ti),
        );
        if (lang && segs.length) {
          const count = segs.length > 1 ? `（${segs.length} 句）` : "";
          items.push("-", note
            ? { label: `取消注释${count}`, onClick: () => setComment(segs, lang, false) }
            : { label: `设为注释${count}`, onClick: () => setComment(segs, lang, true) });
        }
      } else {
        items.push(
          {
            label: withKey("在当前位置新建字幕", "addLine"),
            disabled: out,
            onClick: () => { setActiveTrack(ti, { silent: true }); addSegmentAt(tc); },
          },
          pasteItem,
        );
        if (n) {
          items.push(
            "-",
            { label: withKey(n > 1 ? `复制选中字幕（${n} 句）` : "复制选中字幕", "copy"), onClick: () => copySegments() },
            { label: withKey(n > 1 ? `剪切选中字幕（${n} 句）` : "剪切选中字幕", "cut"), onClick: () => cutSegments() },
            { label: withKey(n > 1 ? `删除选中字幕（${n} 句）` : "删除选中字幕", "deleteSel"), danger: true, onClick: () => deleteSegment() },
          );
        }
        items.push("-", ...trackMenuItems(ti));
      }
    } else {
      items.push(selectAllItem());
    }
    // 按选中字幕剪视频轨只在完整片里给：成片只供预览
    if (n && !isFocused()) {
      items.push(
        "-",
        { label: `剪辑视频：只保留对应范围（${n} 句）`, onClick: keepSelectedSegs },
        { label: `剪辑视频：剪掉对应片段（${n} 句）`, danger: true, onClick: deleteSelectedSegs },
      );
    }
    showCtx(e, items);
  }

  return (
    <section className="timeline" style={{ "--ruler-h": RULER_H0 + "px" } as React.CSSProperties}>
      <TimelineToolbar />
      <div className="tl-body" style={{ height: tlCap() + "px" }}>
        <TrackLabels rows={rows} labelsRef={labelsRef} />
        <div className="lbl-split" id="lbl-split" title="拖动调整轨道名栏宽度"
          onPointerDown={splitHandler(() => layoutStore.get().lblW, (v0, dx) => {
            layoutStore.set({ lblW: Math.min(Math.max(v0 + dx, LBL_W_MIN), 360) });
            syncTlMetrics();   // 轨道可见区宽度变了，标尺与波形要重绘
            saveLayout();
          })} />
        <div className="tl-scroll" id="tl-scroll" ref={scrollRef} onScroll={onScroll}>
          <div className="tl-inner" id="tl-inner" ref={innerRef}
            style={{ width: innerWidth() + "px", paddingBottom: PAD_Y + "px" }}
            onPointerDown={onInnerDown} onDoubleClick={onInnerDoubleClick} onContextMenu={onInnerCtx}>
            <Ruler left={left} w={w} />
            <CutShade />
            {rows.map(r => r.kind === "video"
              ? <VideoRow key={r.key} height={rowDisplayH(r)} left={left} w={w} />
              : r.kind === "wave"
                ? <WaveRow key={r.key} height={rowDisplayH(r)} left={left} w={w} />
                : <Lane key={r.key} ti={r.ti} lang={r.lang!} height={rowDisplayH(r)}
                  fold={r.fold} vis={r.vis} />)}
            <Playhead />
            <Marquee />
          </div>
        </div>
        <VScrollbar />
      </div>
    </section>
  );
}
