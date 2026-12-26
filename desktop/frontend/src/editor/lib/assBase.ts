import { documents } from '../../bridge/documents.ts';
import type { EditDocument } from '../../documents/types.ts';
import { openedAss, type OpenedAss } from '../../subtitles/ass/opened.ts';
import { openAegForNnk } from '../../subtitles/aegNnk.ts';
import { toast } from '../store/uiStore';
import { errText } from '../utils';

/**
 * 从 ASS 文件打开的文档：那份原文件（解析好的），预览和导出都以它为底写出。
 * Aeg 共享稿以当前事件和节点为底，不能退回可能已经过时的导入来源。
 */
let opened: OpenedAss | null = null;

export const getOpenedAss = (): OpenedAss | null => opened;
export const clearOpenedAss = () => { opened = null; };
export function refreshOpenedAeg(data: EditDocument): void {
  if (data.aeg_document) opened = openAegForNnk(data);
}

/** 打开文档时调用：读回原文件。读不到就退回 NNK 拼装，并提示一句 */
export async function loadOpenedAss(videoID: string, data: EditDocument): Promise<void> {
  opened = null;
  if (data.aeg_document) {
    opened = openAegForNnk(data);
    return;
  }
  if (!data.ass_import) return;
  try {
    const { text } = await documents.assSource(videoID, data.ass_import.sha);
    opened = openedAss(text, data.ass_import);
  } catch (e) {
    toast("没读到原 ASS 文件，导出会按 NNK 格式重写：" + errText(e));
  }
}
