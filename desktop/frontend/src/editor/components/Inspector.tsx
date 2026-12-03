import { useEffect, useRef, useState } from 'react';
import { shallowEqual } from '../../home/lib/createStore';
// 出入点微调暂时下线，时间轴上拖边缘更顺手；要恢复时把 nudge / fmtView 连同下面的 tc-row 一起放回来
import { deleteSegment, mergeNext, /* nudge, */ setSegText } from '../lib/edits';
import { armPending, commitPending, disarmPending } from '../lib/history';
import { baseFieldsOf, outputLineOf, trackIdOf } from '../lib/lineEdit';
import { laneLangsOf } from '../lib/screenTextDoc';
import { seek } from '../lib/playback';
import { docStore, laneNames } from '../store/docStore';
import { curSegs, select, selStore } from '../store/selectionStore';
import { toast } from '../store/uiStore';
import { /* fmtView, */ viewStore } from '../store/viewStore';
import type { Lang } from '../types';
import { RichTextField } from './RichTextField';
import { RichToolbar } from './RichToolbar';

export function Inspector() {
  docStore.use(s => s.version);
  viewStore.use(s => ({ t0: s.t0, pieces: s.pieces, focus: s.focus }), shallowEqual);
  const { sel, curTrack, selSize } = selStore.use(
    s => ({ sel: s.sel, curTrack: s.curTrack, selSize: s.selSet.size }), shallowEqual);
  const jaRef = useRef<HTMLTextAreaElement>(null);
  const zhRef = useRef<HTMLTextAreaElement>(null);
  // The toolbar works on the box that last had focus
  const [active, setActive] = useState<Lang>("zh");
  const [source, setSource] = useState(false);

  const arr = curSegs();
  const s = arr[sel];

  // 焦点还在文本框时换了句：重建撤销起点，否则下一句的编辑会并进上一句那一步里
  useEffect(() => {
    const el = document.activeElement;
    if (el === jaRef.current || el === zhRef.current) armPending();
  }, [curTrack, sel]);

  /**
   * Ctrl/⌘+Enter：确认本句、跳到下一句，焦点留在同一个框里连着往下录。
   * Esc：退出文本框，焦点回到文档上（Space、↑↓ 这些全局快捷键随即恢复）
   */
  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>, lang: Lang) {
    const el = lang === "ja" ? jaRef.current : zhRef.current;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      el?.blur();
      return;
    }
    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
    e.preventDefault();
    const a = curSegs();
    if (!a.length) return;
    if (sel >= a.length - 1) { toast("已是最后一句"); return; }
    const i = sel + 1;
    select(i);
    seek(a[i].t0 + 0.01);
    // 换句后重新渲染完再抢焦点，光标落到句末接着改
    queueMicrotask(() => {
      const next = lang === "ja" ? jaRef.current : zhRef.current;
      next?.focus();
      next?.setSelectionRange(next.value.length, next.value.length);
    });
  }

  const onInput = (lang: Lang, v: string) => { commitPending(); setSegText(lang, v); };

  const langs = laneLangsOf(curTrack < 0 ? null : docStore.get().tracks[curTrack]);
  const lang: Lang = langs.includes(active) ? active : "zh";
  const outLine = outputLineOf(trackIdOf(curTrack), lang);
  const base = s && outLine ? baseFieldsOf(s, outLine) : {};
  const field = (l: Lang) => (
    <div className={"textfield lang-" + l}>
      <label><i></i>{laneNames()[l]}</label>
      <RichTextField id={"insp-" + l} seg={s} lang={l} value={s ? s[l] : ""} source={source}
        textareaRef={l === "ja" ? jaRef : zhRef}
        onFocus={() => { setActive(l); armPending(); }} onBlur={disarmPending}
        onKeyDown={e => onKeyDown(e, l)}
        onInput={v => onInput(l, v)} />
    </div>
  );

  return (
    <div className="inspector">
      {/*
      <div className="tc-row">
        <div className="tc-field">
          <label>入点 In</label>
          <div className="tc-ctrl">
            <button id="in-minus" title="-0.1s" onClick={() => nudge("in", -0.1)}>−</button>
            <span className="val" id="insp-in">{s ? fmtView(s.t0) : "--:--.--"}</span>
            <button id="in-plus" title="+0.1s" onClick={() => nudge("in", +0.1)}>+</button>
          </div>
        </div>
        <div className="tc-field">
          <label>出点 Out</label>
          <div className="tc-ctrl">
            <button id="out-minus" title="-0.1s" onClick={() => nudge("out", -0.1)}>−</button>
            <span className="val" id="insp-out">{s ? fmtView(s.t1) : "--:--.--"}</span>
            <button id="out-plus" title="+0.1s" onClick={() => nudge("out", +0.1)}>+</button>
          </div>
        </div>
      </div>
      */}
      <RichToolbar seg={s} lang={lang} textareaRef={lang === "ja" ? jaRef : zhRef}
        base={base} source={source} onSource={setSource} />
      {/* 文字识别轨只有译文这一行：识别出的原文留在数据里，不再给编辑框 */}
      {langs.includes("ja") && field("ja")}
      {field("zh")}
      <div className="insp-actions">
        <button type="button" className="side-text-btn" id="btn-merge" disabled={!s} onClick={mergeNext}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3v4a2 2 0 0 0 2 2h8M10 6l3 3-3 3" /></svg>与下句合并
        </button>
        <button type="button" className="side-text-btn danger" id="btn-delete" disabled={!s} onClick={deleteSegment}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" /></svg>
          {selSize > 1 ? "删除选中 " + selSize + " 句" : "删除本句"}
        </button>
      </div>
    </div>
  );
}
