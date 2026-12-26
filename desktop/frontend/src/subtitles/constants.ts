// ASS 骨架常量：样式表解析、编辑器预览、导出和插件宿主共用一份。
// 与旧工程 vod/core/subtitles.py 的常量保持一致，改这里等于改所有出片路径。

/** 文本框默认左右安全边距（PlayRes 像素） */
export const DEFAULT_MARGIN_H = 12;

// WrapStyle: 2（关闭 libass 二次自动折行）：折行由 layoutBlock 统一算出 \N 写入事件，
// 避免 JASSUB 缺 libunibreak 不折中日文，也避免不同构建的 libass 在临界宽度上二次折出孤字
export const ASS_SCRIPT_INFO = "[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\n"
  + "PlayResY: 1080\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n";
export const ASS_EVENT_FIELDS = [
  "Layer", "Start", "End", "Style", "Name", "MarginL", "MarginR", "MarginV", "Effect", "Text",
] as const;
export const ASS_EVENTS_HEAD = `\n[Events]\nFormat: ${ASS_EVENT_FIELDS.join(", ")}\n`;

/** [V4+ Styles] 的标准 Format 行（23 字段）。本地样式表一律按它规范化输出 */
export const ASS_STYLE_FIELDS = [
  "Name", "Fontname", "Fontsize", "PrimaryColour", "SecondaryColour", "OutlineColour", "BackColour",
  "Bold", "Italic", "Underline", "StrikeOut", "ScaleX", "ScaleY", "Spacing", "Angle",
  "BorderStyle", "Outline", "Shadow", "Alignment", "MarginL", "MarginR", "MarginV", "Encoding",
] as const;
export const ASS_STYLE_FORMAT = `Format: ${ASS_STYLE_FIELDS.join(", ")}`;

/**
 * 写死的两个默认样式。默认轨的原文/译文绑的就是它们，样式模板编辑器里不展示，
 * 也删不掉：文档绑到本机没有的样式时，回退的正是这两个（见 ass.ts::resolveStyle）。
 * 本地样式表里出现同名样式时以本地那份为准——「合并」而不是「锁死」。
 */
export const BUILTIN_ASS_STYLES = `Style: origin,方正准圆_GBK,70,&H00FFF9FD,&HF0000000,&H00EF9320,&H30633306,0,0,0,0,100,100,7,0,1,2,2,8,12,12,30,1
Style: cn,方正准圆_GBK,70,&H00FFF9FD,&HF0000000,&H00EF9320,&H30633306,0,0,0,0,100,100,7,0,1,2,2,2,12,12,30,1`;

/** 新文档的种子：备注 + 四种颜色，按样子起名，免得和「说话人 1」这类轨道名混在一起 */
export const DEFAULT_USER_ASS_STYLES = `Style: 备注,思源黑体 Heavy,60,&H00FFFFFF,&H000000FF,&H00000000,&H00737375,0,0,0,0,100,100,0,0,1,2,2,7,30,30,30,1
Style: 蓝字白边,荆南波波黑,90,&H00D59B57,&H000000FF,&H00FFFFFF,&H00000000,0,0,0,0,100,100,0,0,1,5,0,2,12,12,30,1
Style: 红字白边,荆南波波黑,90,&H002E0C9B,&H000000FF,&H00FFFFFF,&H00000000,0,0,0,0,100,100,0,0,1,5,0,2,12,12,30,1
Style: 粉字白边,荆南波波黑,90,&H00B9A7F0,&H000000FF,&H00FFFFFF,&H00000000,0,0,0,0,100,100,0,0,1,5,0,2,12,12,30,1
Style: 绿字白边,荆南波波黑,90,&H0091DF82,&H000000FF,&H00FFFFFF,&H00000000,0,0,0,0,100,100,0,0,1,5,0,2,12,12,30,1`;

/** 本机样式表还没存过时写进编辑框的种子（不含写死的 JP/CN） */
export const DEFAULT_STYLE_SHEET = `[V4+ Styles]
${ASS_STYLE_FORMAT}
${DEFAULT_USER_ASS_STYLES}
`;

/** Format 行缺省时的标准 23 字段 */
export const ASS_FMT_DEFAULT = ASS_STYLE_FIELDS.map(name => name.toLowerCase());
