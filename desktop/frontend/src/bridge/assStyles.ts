import { Service as AssStylesService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/assstyles/index.js";
import { DEFAULT_STYLE_SHEET } from "../subtitles/constants.ts";

/** 本机 ASS 样式表（<数据目录>/styles.ass）。空串 = 还没存过，由前端拿默认种子兜底 */
export const assStyles = {
  get: () => AssStylesService.Get() as Promise<string>,
  /** The same machine stylesheet the editor uses when no custom sheet is saved. */
  snapshot: async () => {
    const stored = (await AssStylesService.Get()) as string;
    return stored.trim() ? stored : DEFAULT_STYLE_SHEET;
  },
  save: (text: string) => AssStylesService.Save(text) as Promise<string>,
};
