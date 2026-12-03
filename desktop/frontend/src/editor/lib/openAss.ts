import { documents } from '../../bridge/documents.ts';
import { mediaLibrary } from '../../bridge/library.ts';
import { readSubtitleFile } from '../../subtitles/ass/file.ts';
import { COMMENT_TRACK } from '../../subtitles/ass/import.ts';
import { planAssOpen } from '../../subtitles/ass/opened.ts';
import { getVid } from '../session';
import { docStore } from '../store/docStore';
import { flushSave, saveStore } from '../store/saveStore';
import { askModal, toast } from '../store/uiStore';
import { errText } from '../utils';
import { reloadDocument } from './boot';

/** 选一个文件；取消返回 null */
function pickFile(accept: string): Promise<File | null> {
  return new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.addEventListener("change", () => resolve(input.files?.[0] ?? null), { once: true });
    input.addEventListener("cancel", () => resolve(null), { once: true });
    input.click();
  });
}

/**
 * 打开 ASS：用这个文件整份替换当前字幕。原文件存在文档旁边，导出时以它为底，
 * 没改过的行原样写回。替换前先把没保存的改动存掉，这样旧字幕能在历史里找回。
 */
export async function openAssFile() {
  const file = await pickFile(".ass,.ssa");
  if (!file) return;
  try {
    const decoded = await readSubtitleFile(file);
    let plan = planAssOpen(file.name, decoded);
    const { stats } = plan.imported;
    if (!stats.events) {
      toast("这个文件里没有字幕行");
      return;
    }
    const kept = stats.passthrough ? `，另有 ${stats.passthrough} 行（注释、特效生成的行等）原样保留` : "";
    const answer = await askModal({
      title: "用这个文件替换当前字幕？",
      hint: `${file.name}：${stats.editable} 行可编辑${kept}。现在的字幕会存进历史。`,
      okLabel: "替换",
      danger: true,
      // Notes kept as Comment lines can be shown in a track of their own
      check: stats.comments
        ? { label: `把 ${stats.comments} 行注释放进「${COMMENT_TRACK}」轨（只显示在时间轴上，不画出来）`, on: false }
        : null,
    });
    if (!answer) return;
    if (answer !== true && answer.checked) plan = planAssOpen(file.name, decoded, { comments: true });
    await flushSave();
    if (saveStore.get().conflicted || saveStore.get().dirty) {
      toast(saveStore.get().conflicted
        ? "当前字幕还没保存上，先处理保存冲突再打开"
        : "当前字幕还没保存成功，已取消替换以免丢失改动");
      return;
    }
    const videoID = getVid();
    const entry = await mediaLibrary.get(videoID).catch(() => null);
    await documents.importAss({
      videoID,
      title: docStore.get().title || videoID,
      sourcePath: entry?.sourcePath ?? "",
      fingerprint: docStore.get().videoFp ?? undefined,
      duration: entry?.duration ?? 0,
      ass: plan.ass,
      document: plan.document,
    });
    await reloadDocument();
    toast(`已打开 ${file.name}`, true);
  } catch (e) {
    toast("打开失败：" + errText(e));
  }
}
