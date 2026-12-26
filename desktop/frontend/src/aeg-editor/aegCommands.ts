import { createStore } from "../common/createStore.ts";
import type { CtxItem, CtxItemObject } from "./types.ts";
import { AEG_COMMAND_HELP } from "./aegCommandHelp.ts";
import { AEG_DEFAULT_HOTKEYS } from "./aegDefaultHotkeys.ts";
import type { AegStyleTag } from "./aegStyleToggle.ts";
import { aegAudioOptionsStore } from "./aegAudioOptions.ts";
import { aegVideoOptionsStore } from "./aegVideoOptions.ts";

/**
 * Aeg 模式唯一的命令目录。
 *
 * 默认键位取自 Aegisub 3.4.2 f437ba4 的
 * src/libresrc/default_hotkey.json。这里不保存 UI 状态：菜单、工具栏、
 * 右键菜单和键盘都只保留命令 ID，具体动作由当前编辑器挂载时注册。
 */
export type AegCommandScope = "always" | "default" | "audio" | "video" | "subtitle-grid" | "subtitle-edit-box"
  | "styling-assistant" | "translation-assistant";
export type AegShortcutFocus = "text" | "time-edit" | "find-replace-dialog" | "shift-times-dialog" | Exclude<AegCommandScope, "always">;
type UpstreamCommandID = { [Context in keyof typeof AEG_DEFAULT_HOTKEYS]: keyof (typeof AEG_DEFAULT_HOTKEYS)[Context] }[keyof typeof AEG_DEFAULT_HOTKEYS] & string;

type MenuCommandIDs<T> = T extends { id: infer ID extends string } ? ID
  : T extends { items: readonly (infer Entry)[] } ? MenuCommandIDs<Entry> : never;

/** B/I/U/S 的标签与命令 ID 是唯一映射，注册、按钮和命令目录都从此处读取。 */
export const AEG_STYLE_COMMANDS = [
  ["b", "edit/style/bold"],
  ["i", "edit/style/italic"],
  ["u", "edit/style/underline"],
  ["s", "edit/style/strikeout"],
] as const satisfies readonly (readonly [AegStyleTag, string])[];
type AegStyleCommandID = (typeof AEG_STYLE_COMMANDS)[number][1];

export type AegCommandID = MenuCommandIDs<(typeof AEG_MAIN_MENUS)[number]>
  | Exclude<(typeof AEG_TOOLBARS)[number]["commandIDs"][number], "-">
  | UpstreamCommandID
  | "app/options" | "edit/undo" | "edit/redo" | "edit/find_replace"
  | "edit/line/copy" | "edit/line/paste" | "grid/comment/toggle"
  | "automation/menu"
  | "am/reload" | "am/reload/autoload" | "am/manager" | `am/macro/${string}`
  | "app/display/audio_subs" | "app/display/full" | "app/display/subs" | "app/display/video_subs" | "app/toggle/toolbar"
  | "subtitle/open/autosave" | "subtitle/new" | "subtitle/open" | "subtitle/save" | "subtitle/save/as"
  | "subtitle/select/all" | "subtitle/find" | "subtitle/find/next"
  | "time/shift" | "time/frame/current" | "time/snap/start_video" | "time/snap/end_video"
  | "video/play" | "video/frame/prev" | "video/frame/next" | "video/jump"
  | "audio/play/line" | "audio/play/selection" | "audio/stop" | "audio/commit"
  | "audio/save/clip"
  | "time/lead/in" | "time/lead/out" | "time/lead/both"
  | "grid/line/next/create"
  | "edit/line/split/preserve" | "edit/line/split/estimate" | "edit/line/split/video"
  | AegStyleCommandID
  | "edit/font"
  | "video/tool/cross" | "video/tool/drag" | "video/tool/rotate/xy" | "video/tool/rotate/z"
  | "video/tool/scale" | "video/tool/clip" | "video/tool/vector_clip";

export function aegStyleCommandID(tag: AegStyleTag): AegCommandID {
  return AEG_STYLE_COMMANDS.find(([candidate]) => candidate === tag)![1];
}

const aegStyleCommandLabels: Record<AegStyleTag, string> = {
  b: "切换粗体", i: "切换斜体", u: "切换下划线", s: "切换删除线",
};

export interface AegCommand {
  id: AegCommandID;
  label: string;
  /** 命令目录中的中文帮助说明；缺少参考译文时回退为命令名称。 */
  description: string;
  /** 紧凑工具栏用的短名称；完整语义仍由 label/tooltip 呈现。 */
  toolbarLabel?: string;
  /** 同一命令可在多个上游焦点域拥有不同的默认键位。 */
  scopes: readonly AegCommandScope[];
  defaultShortcuts: string[];
  shortcutBindings: readonly AegShortcutBinding[];
  /** UI 可以在挂载时询问；未注册时默认不可用。 */
  enabled?: () => boolean;
  checked?: () => boolean;
}

export interface AegShortcutBinding {
  shortcut: string;
  scopes: readonly AegCommandScope[];
}
export type AegShortcutProfile = Partial<Record<AegCommandScope, Partial<Record<string, readonly string[]>>>>;

const upstreamContexts: Record<keyof typeof AEG_DEFAULT_HOTKEYS, AegCommandScope> = {
  Always: "always", Audio: "audio", Default: "default", "Styling Assistant": "styling-assistant",
  "Subtitle Edit Box": "subtitle-edit-box", "Subtitle Grid": "subtitle-grid",
  "Translation Assistant": "translation-assistant", Video: "video",
};
const upstreamBindings = new Map<string, AegShortcutBinding[]>();
for (const [context, commands] of Object.entries(AEG_DEFAULT_HOTKEYS)) {
  for (const [id, keys] of Object.entries(commands)) {
    const bindings = upstreamBindings.get(id) ?? [];
    bindings.push(...(keys as readonly string[]).map(shortcut => ({
      shortcut: shortcut.replaceAll("-", "+"),
      scopes: [upstreamContexts[context as keyof typeof AEG_DEFAULT_HOTKEYS]],
    })));
    upstreamBindings.set(id, bindings);
  }
}

/** 每个作用域独立覆盖键位，避免同一命令在 Audio/Always 等域的配置互相覆盖。 */
export function configuredAegShortcutBindings(command: AegCommand, profile?: AegShortcutProfile): readonly AegShortcutBinding[] {
  const customizedScopes = profile
    ? Object.keys(profile).filter(scope => profile[scope as AegCommandScope]?.[command.id] !== undefined) as AegCommandScope[]
    : [];
  const scopes = [...new Set([...command.scopes, ...customizedScopes])];
  return scopes.flatMap(scope => {
    const configured = profile?.[scope]?.[command.id];
    const keys = configured ?? command.shortcutBindings.filter(binding => binding.scopes.includes(scope)).map(binding => binding.shortcut);
    return keys.map(shortcut => ({ shortcut, scopes: [scope] }));
  });
}

export function aegCommandShortcutHint(command: AegCommand, profile?: AegShortcutProfile): string {
  return [...new Set(configuredAegShortcutBindings(command, profile).map(binding => binding.shortcut))].join(", ");
}

const command = (
  id: AegCommandID,
  label: string,
  scopes: AegCommandScope | readonly AegCommandScope[],
  defaultShortcuts: string[] = [],
  shortcutBindings?: readonly AegShortcutBinding[],
): AegCommand => {
  const normalizedScopes = Array.isArray(scopes) ? scopes : [scopes];
  const bindings = upstreamBindings.get(id) ?? shortcutBindings
    ?? defaultShortcuts.map(shortcut => ({ shortcut, scopes: normalizedScopes }));
  return {
    id, label, description: AEG_COMMAND_HELP[id] ?? label,
    scopes: bindings.length ? [...new Set(bindings.flatMap(binding => binding.scopes))] : normalizedScopes,
    defaultShortcuts: bindings.map(binding => binding.shortcut),
    shortcutBindings: bindings,
  };
};

/**
 * ID 与缺省键位保持上游原样；未在当前产品实现的 Aegisub 命令不虚构快捷键。
 */
const primaryCommands: readonly AegCommand[] = [
  command("app/options", "选项…", "default", ["Alt+O"]),
  // f437ba4 的 Automation 特殊菜单首项实际是 am/meta，后续宏由脚本动态追加。
  command("am/meta", "自动化管理器…", "default"),
  command("am/manager", "自动化管理器", "default"),
  command("am/reload", "重新加载全部脚本", "default"),
  command("am/reload/autoload", "重新扫描自动加载目录", "default"),
  command("edit/undo", "撤销", "default", ["Ctrl+Z"]),
  command("edit/redo", "重做", "default", ["Ctrl+Y"]),
  command("edit/find_replace", "查找和替换…", "default", ["Ctrl+H"]),
  command("edit/line/cut", "剪切所选行", "default", ["Ctrl+X"]),
  // f437ba4 的 grid_context 和 main/edit 共同使用这两个命令。
  command("edit/line/copy", "复制行", "default", ["Ctrl+C"]),
  command("edit/line/paste", "粘贴所选行", "default", ["Ctrl+V"]),
  command("edit/line/paste/over", "选择性粘贴", "default", ["Ctrl+Shift+V"]),
  command("edit/line/delete", "删除行", "default", ["Ctrl+Delete"]),
  command("edit/line/split/before", "在当前视频帧前拆分", "default", ["Ctrl+D"]),
  command("edit/line/split/after", "在当前视频帧后拆分", "default", ["Ctrl+Shift+D"]),
  command("edit/line/split/preserve", "在光标处拆分（保留时间）", "subtitle-edit-box"),
  command("edit/line/split/estimate", "在光标处拆分（估算时间）", "subtitle-edit-box"),
  command("edit/line/split/video", "在光标处拆分（按视频帧）", "subtitle-edit-box"),
  // f437ba4 将 Comment 作为 SubsEditBox 状态而非 command；为当前批量入口登记本地命令，避免右键另存 onClick。
  command("grid/comment/toggle", "切换所选行的注释", "subtitle-grid"),
  ...AEG_STYLE_COMMANDS.map(([tag, id]) => command(id, aegStyleCommandLabels[tag], "subtitle-edit-box")),
  { ...command("subtitle/new", "新建字幕文档…", "default", ["Ctrl+N"]), toolbarLabel: "新建字幕" },
  { ...command("subtitle/open", "从媒体库打开字幕…", "default", ["Ctrl+O"]), toolbarLabel: "打开字幕" },
  command("subtitle/open/autosave", "打开自动保存的字幕…", "default"),
  command("subtitle/save", "保存字幕", "always", ["Ctrl+S", "F2"]),
  command("subtitle/save/as", "字幕另存为…", "default", ["Ctrl+Shift+S"]),
  command("subtitle/select/all", "全选", "subtitle-grid", ["Ctrl+A"]),
  command("subtitle/find", "查找…", "default", ["Ctrl+F"]),
  command("subtitle/find/next", "查找下一个", "default", ["F3"]),
  command("time/shift", "平移时间…", "default", ["Ctrl+I"]),
  command("time/frame/current", "当前帧时间", "default", ["Ctrl+6"]),
  command("time/snap/start_video", "开始时间吸附到视频", "default", ["Ctrl+3"]),
  command("time/snap/end_video", "结束时间吸附到视频", "default", ["Ctrl+4"]),
  command("time/snap/scene", "吸附到场景", "default", ["Ctrl+5"]),
  command("video/opt/autoscroll", "视频自动滚动", "video"),
  command("video/play", "播放", "default", ["Ctrl+P"]),
  command("video/frame/prev", "上一帧", ["default", "video", "subtitle-grid"], ["Ctrl+KP_4", "Left"], [
    { shortcut: "Ctrl+KP_4", scopes: ["default"] }, { shortcut: "Left", scopes: ["video", "subtitle-grid"] },
  ]),
  command("video/frame/next", "下一帧", ["default", "video", "subtitle-grid"], ["Ctrl+KP_6", "Right"], [
    { shortcut: "Ctrl+KP_6", scopes: ["default"] }, { shortcut: "Right", scopes: ["video", "subtitle-grid"] },
  ]),
  command("video/jump", "跳转到时间…", "default", ["Ctrl+G"]),
  command("video/jump/start", "跳转到当前行开始", "default", ["Ctrl+1"]),
  command("video/jump/end", "跳转到当前行结束", "default", ["Ctrl+2"]),
  command("audio/play/line", "播放当前行", "audio", ["R"]),
  command("audio/play/selection", "播放选区", ["always", "audio"], ["KP_5", "S", "Space"], [
    { shortcut: "KP_5", scopes: ["always"] }, { shortcut: "S", scopes: ["audio"] }, { shortcut: "Space", scopes: ["audio"] },
  ]),
  command("audio/stop", "停止", ["always", "audio"], ["KP_8", "H"], [
    { shortcut: "KP_8", scopes: ["always"] }, { shortcut: "H", scopes: ["audio"] },
  ]),
  command("audio/commit", "提交", ["always", "audio"], ["KP_Enter", "Enter", "G"], [
    { shortcut: "KP_Enter", scopes: ["always"] }, { shortcut: "Enter", scopes: ["audio"] }, { shortcut: "G", scopes: ["audio"] },
  ]),
  // f437ba4 exposes this in grid_context without a default hotkey.
  // AegAudioWorkspace enables it for usable audio and visible selected rows.
  command("audio/save/clip", "创建音频剪辑", []),
  command("time/prev", "上一行", ["always", "audio"], ["KP_0", "Left", "Z"], [
    { shortcut: "KP_0", scopes: ["always"] }, { shortcut: "Left", scopes: ["audio"] }, { shortcut: "Z", scopes: ["audio"] },
  ]),
  command("time/next", "下一行", ["always", "audio"], ["KP_2", "Right", "X"], [
    { shortcut: "KP_2", scopes: ["always"] }, { shortcut: "Right", scopes: ["audio"] }, { shortcut: "X", scopes: ["audio"] },
  ]),
  command("audio/play/selection/before", "播放选区前", ["always", "audio"], ["KP_1", "Q"], [
    { shortcut: "KP_1", scopes: ["always"] }, { shortcut: "Q", scopes: ["audio"] },
  ]),
  command("audio/play/selection/after", "播放选区后", ["always", "audio"], ["KP_3", "W"], [
    { shortcut: "KP_3", scopes: ["always"] }, { shortcut: "W", scopes: ["audio"] },
  ]),
  command("audio/play/selection/begin", "播放选区开头", "audio", ["E"]),
  command("audio/play/selection/end", "播放选区结尾", "audio", ["D"]),
  command("audio/play/to_end", "播放到文件结尾", "audio", ["T"]),
  command("time/lead/in", "添加开始提前", "audio", ["C"]),
  command("time/lead/out", "添加结束延后", "audio", ["V"]),
  command("time/lead/both", "添加开始提前及结束延后", "audio", []),
  command("video/zoom/in", "放大视频", "default", ["Ctrl+KP_Add"]),
  command("video/zoom/out", "缩小视频", "default", ["Ctrl+KP_Subtract"]),
  command("app/toggle/global_hotkeys", "切换全局热键", "audio", ["Ctrl+KP_Multiply"]),
  command("grid/line/next/create", "下一行或新建", "subtitle-edit-box", ["Enter", "KP_Enter"]),
  command("video/tool/cross", "定位工具", "video", ["A"]),
  command("video/tool/drag", "拖动工具", "video", ["S"]),
  command("video/tool/rotate/xy", "XY 旋转工具", "video", ["F"]),
  command("video/tool/rotate/z", "Z 旋转工具", "video", ["D"]),
  command("video/tool/scale", "缩放工具", "video", ["G"]),
  command("video/tool/clip", "矩形裁剪工具", "video", ["H"]),
  command("video/tool/vector_clip", "矢量裁剪工具", "video", ["J"]),
];

export interface AegCommandGroup { label: string; commandIDs: readonly string[]; pinnedIDs: readonly string[]; }
export type AegMenuEntry = "-" | { id: string; label: string } | { label: string; items: readonly AegMenuEntry[] };
export interface AegMenuGroup { label: string; items: readonly AegMenuEntry[]; }

/** f437ba4 default_menu.json 的菜单层级。
 * File/Help 属于 NNK 的工作台和应用生命周期，主菜单由此处从 Edit 开始。
 * 没有处理器的命令仍可见，但统一由注册表返回禁用状态。
 */
export const AEG_MAIN_MENUS = [
  { label: "编辑", items: [
    { id: "edit/undo", label: "撤销" }, { id: "edit/redo", label: "重做" }, "-",
    { id: "edit/line/cut", label: "剪切所选行" }, { id: "edit/line/copy", label: "复制行" },
    { id: "edit/line/paste", label: "粘贴所选行" }, { id: "edit/line/paste/over", label: "选择性粘贴" }, "-",
    { id: "subtitle/find", label: "查找…" }, { id: "subtitle/find/next", label: "查找下一个" },
    { id: "edit/find_replace", label: "查找和替换…" },
  ] },
  { label: "字幕", items: [
    { id: "subtitle/open/autosave", label: "打开自动保存的字幕…" }, "-",
    { id: "tool/style/manager", label: "样式管理器…" }, { id: "tool/style/assistant", label: "样式助手…" },
    { id: "tool/translation_assistant", label: "翻译助手…" }, { id: "tool/resampleres", label: "重采样分辨率…" },
    { id: "subtitle/spellcheck", label: "拼写检查…" }, "-",
    { label: "插入行", items: [
      { id: "subtitle/insert/before", label: "在之前插入" }, { id: "subtitle/insert/after", label: "在之后插入" },
      { id: "subtitle/insert/before/videotime", label: "当前行之前，以视频时间起始" },
      { id: "subtitle/insert/after/videotime", label: "当前行之后，以视频时间起始" },
    ] },
    { id: "edit/line/duplicate", label: "重复行" }, { id: "edit/line/split/before", label: "在当前视频帧前拆分" },
    { id: "edit/line/split/after", label: "在当前视频帧后拆分" }, { id: "edit/line/delete", label: "删除行" }, "-",
    { label: "合并行", items: [
      { id: "edit/line/join/concatenate", label: "连接" }, { id: "edit/line/join/keep_first", label: "保留首行" },
      { id: "edit/line/join/as_karaoke", label: "视为卡拉OK" },
    ] },
    { id: "edit/line/recombine", label: "重新组合" }, { id: "edit/line/split/by_karaoke", label: "分割行（按照卡拉OK）" }, "-",
    { label: "排序全部行", items: [
      { id: "grid/sort/start", label: "按开始时间" }, { id: "grid/sort/end", label: "按结束时间" },
      { id: "grid/sort/style", label: "按样式" }, { id: "grid/sort/actor", label: "按说话人" },
      { id: "grid/sort/effect", label: "按效果" }, { id: "grid/sort/layer", label: "按层级" },
    ] },
    { label: "排序所选行", items: [
      { id: "grid/sort/start/selected", label: "按开始时间" }, { id: "grid/sort/end/selected", label: "按结束时间" },
      { id: "grid/sort/style/selected", label: "按样式" }, { id: "grid/sort/actor/selected", label: "按说话人" },
      { id: "grid/sort/effect/selected", label: "按效果" }, { id: "grid/sort/layer/selected", label: "按层级" },
    ] },
    { id: "grid/swap", label: "交换所选行" }, { id: "tool/line/select", label: "选择行…" },
    { id: "subtitle/select/all", label: "全选" },
  ] },
  { label: "时间轴", items: [
    { id: "time/shift", label: "平移时间…" }, { id: "tool/time/postprocess", label: "时间后处理…" },
    { id: "tool/time/kanji", label: "汉字时间助手…" }, "-",
    { id: "time/snap/start_video", label: "开始时间吸附到当前帧" },
    { id: "time/snap/end_video", label: "结束时间吸附到当前帧" },
    { id: "time/snap/scene", label: "吸附到场景" }, { id: "time/frame/current", label: "当前帧时间" }, "-",
    { label: "使时间连续", items: [
      { id: "time/continuous/start", label: "更改开始时间" }, { id: "time/continuous/end", label: "更改结束时间" },
    ] },
  ] },
  { label: "视频", items: [
    { id: "video/open", label: "从媒体库打开视频…" }, { id: "video/close", label: "关闭视频" },
    { id: "recent/video", label: "最近打开的视频" }, { id: "video/open/dummy", label: "使用空白视频…" },
    { id: "video/details", label: "视频信息…" }, "-",
    { id: "timecode/open", label: "打开时间码…" }, { id: "timecode/save", label: "保存时间码…" },
    { id: "timecode/close", label: "关闭时间码" }, { id: "recent/timecodes", label: "最近打开的时间码" }, "-",
    { id: "keyframe/open", label: "打开关键帧…" }, { id: "keyframe/save", label: "保存关键帧…" },
    { id: "keyframe/close", label: "关闭关键帧" }, { id: "recent/keyframes", label: "最近打开的关键帧" }, "-",
    { id: "video/detach", label: "分离视频窗口" },
    { label: "视频缩放", items: [
      { id: "video/zoom/50", label: "50%" }, { id: "video/zoom/100", label: "100%" }, { id: "video/zoom/200", label: "200%" },
    ] },
    { label: "覆盖画面比例", items: [
      { id: "video/aspect/default", label: "默认" }, { id: "video/aspect/full", label: "4:3" },
      { id: "video/aspect/wide", label: "16:9" }, { id: "video/aspect/cinematic", label: "2.35:1" },
      { id: "video/aspect/custom", label: "自定义…" },
    ] },
    { id: "video/show_overscan", label: "显示过扫描区域" }, "-",
    { id: "video/play/line", label: "播放当前行" },
    "-",
    { id: "video/jump", label: "跳转到时间…" }, { id: "video/jump/start", label: "跳转到当前行开始" },
    { id: "video/jump/end", label: "跳转到当前行结束" },
  ] },
  { label: "音频", items: [
    { id: "audio/open", label: "打开音频…" }, { id: "audio/open/video", label: "从视频打开音频" },
    { id: "audio/close", label: "关闭音频" }, { id: "recent/audio", label: "最近打开的音频" }, "-",
    { id: "audio/view/spectrum", label: "显示频谱" }, { id: "audio/view/waveform", label: "显示波形" },
    "-",
    { id: "audio/play/selection/before", label: "播放选区前 500 毫秒" },
    { id: "audio/play/selection/after", label: "播放选区后 500 毫秒" },
    { id: "audio/play/selection/begin", label: "播放选区开头 500 毫秒" },
    { id: "audio/play/selection/end", label: "播放选区结尾 500 毫秒" },
    { id: "audio/play/to_end", label: "从选区起点播放到文件结尾" },
    { id: "audio/go_to", label: "定位到当前选区" },
    { id: "audio/scroll/left", label: "音频视图向左滚动" }, { id: "audio/scroll/right", label: "音频视图向右滚动" }, "-",
    { id: "audio/opt/autoscroll", label: "音频自动滚动" },
    { id: "audio/opt/autocommit", label: "自动提交音频时间" },
    { id: "audio/opt/autonext", label: "提交后下一行" }, "-",
    { id: "time/length/decrease", label: "缩短当前音节/行时间" },
    { id: "time/length/decrease/shift", label: "缩短并移动后续音节" },
    { id: "time/length/increase", label: "延长当前音节/行时间" },
    { id: "time/length/increase/shift", label: "延长并移动后续音节" },
    { id: "time/start/decrease", label: "开始时间前移" }, { id: "time/start/increase", label: "开始时间后移" },
    // A23 已明确排除 f437ba4 中的空白/噪声调试音频入口。
  ] },
  { label: "自动化", items: [
    { id: "am/meta", label: "自动化管理器…" }, "-",
    { id: "am/reload/autoload", label: "重新扫描自动加载目录" },
    { id: "am/reload", label: "重新加载全部脚本" },
  ] },
  { label: "查看", items: [
    { id: "app/language", label: "界面语言…" }, { id: "app/options", label: "选项…" }, "-",
    { id: "grid/generated/show", label: "显示生成行" }, "-",
    { id: "grid/tags/show", label: "显示覆写标签" }, { id: "grid/tags/simplify", label: "简化覆写标签" },
    { id: "grid/tags/hide", label: "隐藏覆写标签" },
  ] },
] as const satisfies readonly AegMenuGroup[];

function menuCommands(entries: readonly AegMenuEntry[]): { id: string; label: string }[] {
  return entries.flatMap(entry => entry === "-" ? [] : "items" in entry ? menuCommands(entry.items) : [entry]);
}

/** 与上游 Hotkeys 树一致，每条绑定都显示在其实际焦点域。 */
export function aegShortcutGroups(): { label: string; scope: AegCommandScope; commands: AegCommand[] }[] {
  const groups: { label: string; scope: AegCommandScope; commands: AegCommand[] }[] = [
    { label: "总是", scope: "always", commands: [] },
    { label: "默认", scope: "default", commands: [] },
    { label: "音频", scope: "audio", commands: [] },
    { label: "视频", scope: "video", commands: [] },
    { label: "字幕栏", scope: "subtitle-grid", commands: [] },
    { label: "字幕编辑框", scope: "subtitle-edit-box", commands: [] },
    { label: "样式助手", scope: "styling-assistant", commands: [] },
    { label: "翻译助手", scope: "translation-assistant", commands: [] },
  ];
  for (const entry of AEG_COMMANDS) {
    for (const group of groups) if (entry.scopes.includes(group.scope)) group.commands.push(entry);
  }
  return groups;
}

/** f437ba4 default_menu.json 的完整 grid_context 顺序；延期命令保留为禁用入口。 */
export const AEG_GRID_CONTEXT_MENU: readonly (AegCommandID | "-")[] = [
  "subtitle/insert/before", "subtitle/insert/after",
  "subtitle/insert/before/videotime", "subtitle/insert/after/videotime", "-",
  "edit/line/duplicate", "edit/line/split/before", "edit/line/split/after", "-",
  "grid/swap", "edit/line/join/concatenate", "edit/line/join/keep_first", "edit/line/join/as_karaoke", "-",
  "time/continuous/start", "time/continuous/end", "edit/line/recombine", "-",
  "audio/save/clip", "-",
  "edit/line/cut", "edit/line/copy", "edit/line/paste", "edit/line/paste/over", "-", "edit/line/delete",
];

/** 固定版 grid_context 按具体命令上下文使用简中 StrMenu 词条。 */
export const AEG_GRID_CONTEXT_LABELS: Partial<Record<AegCommandID, string>> = {
  "subtitle/insert/before": "插入（之前）",
  "subtitle/insert/after": "插入（之后）",
  "subtitle/insert/before/videotime": "以视频时间插入(之前)",
  "subtitle/insert/after/videotime": "以视频时间插入(之后)",
  "edit/line/duplicate": "重复行",
  "edit/line/split/before": "在当前帧前分割行",
  "edit/line/split/after": "在当前帧后分割行",
  "grid/swap": "互换行",
  "edit/line/join/concatenate": "合并（连接）",
  "edit/line/join/keep_first": "合并（保留首行）",
  "edit/line/join/as_karaoke": "合并（视为卡拉OK）",
  "time/continuous/start": "使时间连续（更改开始时间）",
  "time/continuous/end": "使时间连续（更改结束时间）",
  "edit/line/recombine": "重组行",
  "audio/save/clip": "创建音频剪辑",
  "edit/line/cut": "剪切行",
  "edit/line/copy": "复制行",
  "edit/line/paste": "粘贴行",
  "edit/line/paste/over": "选择性粘贴…",
  "edit/line/delete": "删除行",
};

/** 固定版简中词条中有标注的字母访问键。 */
const AEG_GRID_CONTEXT_ACCESS_KEYS: Partial<Record<AegCommandID, string>> = {
  "subtitle/insert/before": "i",
  "edit/line/duplicate": "d",
  "edit/line/join/concatenate": "j",
  "time/continuous/start": "m",
  "time/continuous/end": "m",
  "edit/line/recombine": "b",
  "edit/line/paste/over": "o",
  "edit/line/cut": "t",
  "edit/line/copy": "c",
  "edit/line/paste": "p",
  "edit/line/delete": "l",
};

/**
 * 各工具栏同样只保存 ID。后续 UI 只需消费这个目录，不能再维护第二份动作表。
 */
/** f437ba4:src/libresrc/default_toolbar.json；仅 app/options 按用户要求移至 View→选项。 */
export const AEG_TOOLBARS = [
  { label: "主", commandIDs: [
    "subtitle/new", "subtitle/open", "subtitle/save", "-", "video/jump", "video/zoom/in", "video/zoom/out",
    "video/jump/start", "video/jump/end", "-", "time/snap/start_video", "time/snap/end_video", "subtitle/select/visible",
    "time/snap/scene", "time/frame/current", "-", "tool/style/manager", "subtitle/properties", "subtitle/attachment",
    "tool/font_collector", "-", "am/meta", "-", "time/shift", "tool/style/assistant", "tool/translation_assistant",
    "tool/resampleres", "tool/time/postprocess", "tool/time/kanji", "subtitle/spellcheck", "-", "grid/tag/cycle_hiding",
  ], pinnedIDs: ["subtitle/new", "subtitle/open", "subtitle/save", "video/jump", "time/snap/start_video", "time/snap/end_video", "time/frame/current", "time/shift"] },
  { label: "视频", commandIDs: ["video/play", "video/play/line", "video/stop", "video/opt/autoscroll"], pinnedIDs: ["video/play"] },
  { label: "音频", commandIDs: [
    "time/prev", "time/next", "audio/play/selection", "audio/play/line", "audio/stop", "-",
    "audio/play/selection/before", "audio/play/selection/after", "audio/play/selection/begin", "audio/play/selection/end",
    "audio/play/to_end", "-", "time/lead/in", "time/lead/out", "-", "audio/commit", "audio/go_to", "-",
    "audio/opt/autocommit", "audio/opt/autonext", "audio/opt/autoscroll", "audio/opt/spectrum",
    "app/toggle/global_hotkeys", "-", "audio/karaoke",
  ], pinnedIDs: ["audio/play/selection", "audio/play/line", "audio/stop", "audio/commit"] },
  { label: "可视化", commandIDs: [
    "video/tool/cross", "video/tool/drag", "video/tool/rotate/z", "video/tool/rotate/xy", "video/tool/scale",
    "video/tool/clip", "video/tool/vector_clip", "-", "help/video",
  ], pinnedIDs: ["video/tool/cross", "video/tool/drag", "video/tool/rotate/z", "video/tool/rotate/xy", "video/tool/scale", "video/tool/clip", "video/tool/vector_clip"] },
] as const satisfies readonly AegCommandGroup[];

/** Ticket 63 按 D-TOOLBAR-20261012 固定隐藏顶部整排；完整目录仍保留四组源命令声明。 */
export const AEG_VISIBLE_TOOLBARS: readonly AegCommandGroup[] = [];

/** 固定栏位沿用已有常用入口；其余上游命令按原顺序在同组下拉中可发现。 */
export function aegToolbarLayout(group: AegCommandGroup): { visible: AegCommandID[]; overflow: (AegCommandID | "-")[] } {
  const pinned = new Set(group.pinnedIDs);
  const overflow = group.commandIDs.filter(id => id === "-" || !pinned.has(id)) as (AegCommandID | "-")[];
  while (overflow[0] === "-") overflow.shift();
  while (overflow.at(-1) === "-") overflow.pop();
  return { visible: [...group.pinnedIDs] as AegCommandID[], overflow: overflow.filter((id, index) => id !== "-" || overflow[index - 1] !== "-") };
}

const toolbarOnlyLabels: Record<string, string> = {
  "subtitle/select/visible": "选择当前帧可见行", "subtitle/properties": "字幕属性…",
  "subtitle/attachment": "附件…", "tool/font_collector": "字体收集器…",
  "grid/tag/cycle_hiding": "循环切换覆写标签", "video/play/line": "播放当前行视频",
  "video/stop": "停止视频", "video/opt/autoscroll": "视频自动滚动",
  "audio/go_to": "定位到当前选区", "audio/opt/autocommit": "自动提交",
  "audio/opt/autonext": "提交后下一行", "audio/opt/autoscroll": "音频自动滚动",
  "audio/opt/spectrum": "显示频谱", "audio/karaoke": "卡拉 OK 模式",
  "help/video": "可视化工具帮助",
  // f437ba4 src/command/* 中仅由默认热键引用的命令，仍保留在目录并明确禁用。
  "time/length/decrease": "缩短当前时间单位",
  "time/length/increase": "延长当前时间单位",
  "time/start/decrease": "开始时间前移",
  "time/start/increase": "开始时间后移",
  "audio/commit/default": "提交并为下一行使用默认时间",
  "audio/play/toggle": "切换音频播放",
  "audio/scroll/left": "音频视图向左滚动",
  "audio/scroll/right": "音频视图向右滚动",
  "time/length/decrease/shift": "缩短时间单位并移动后续项",
  "time/length/increase/shift": "延长时间单位并移动后续项",
  "app/exit": "退出应用",
  "grid/line/next": "下一行",
  "grid/line/prev": "上一行",
  "grid/move/down": "所选行下移",
  "grid/move/up": "所选行上移",
  "help/contents": "帮助内容",
  "video/focus_seek": "切换视频进度条焦点",
  "tool/styling_assistant/commit": "接受样式助手更改并跳到下一行",
  "tool/styling_assistant/preview": "预览样式助手更改",
  "edit/color/outline": "描边颜色…",
  "edit/color/primary": "主要颜色…",
  "edit/color/secondary": "次要颜色…",
  "edit/color/shadow": "阴影颜色…",
  "video/frame/next/boundary": "下一字幕时间边界",
  "video/frame/next/keyframe": "下一关键帧",
  "video/frame/next/large": "快速向前跳转",
  "video/frame/prev/boundary": "上一字幕时间边界",
  "video/frame/prev/keyframe": "上一关键帧",
  "video/frame/prev/large": "快速向后跳转",
  "tool/translation_assistant/commit": "接受翻译助手更改并跳到下一行",
  "tool/translation_assistant/insert_original": "插入未译原文",
  "tool/translation_assistant/next": "翻译助手下一行",
  "tool/translation_assistant/prev": "翻译助手上一行",
  "tool/translation_assistant/preview": "预览翻译助手更改",
};
const declaredCommandIDs = new Set<string>(primaryCommands.map(entry => entry.id));
/** 保留原始命令目录记录；已取消的布局和固定隐藏入口不出现在可见菜单。 */
const retainedSourceCommands = [
  { id: "app/display/subs", label: "仅字幕表", scope: "default" },
  { id: "app/display/video_subs", label: "视频与字幕表", scope: "default" },
  { id: "app/display/audio_subs", label: "音频与字幕表", scope: "default" },
  { id: "app/display/full", label: "完整界面", scope: "default" },
  { id: "app/toggle/toolbar", label: "显示工具栏", scope: "default" },
] as const satisfies readonly { id: AegCommandID; label: string; scope: AegCommandScope }[];
const additionalCommands = [
  ...AEG_MAIN_MENUS.flatMap(menu => menuCommands(menu.items).map(entry => ({ ...entry, scope: "default" as AegCommandScope }))),
  ...retainedSourceCommands,
  ...AEG_TOOLBARS.flatMap(group => group.commandIDs.filter(id => id !== "-").map(id => ({
    id, label: toolbarOnlyLabels[id] ?? id,
    scope: (group.label === "音频" ? "audio" : group.label === "视频" || group.label === "可视化" ? "video" : "default") as AegCommandScope,
  }))),
  { id: "edit/font" as const, label: "字体", scope: "default" as AegCommandScope },
  ...[...upstreamBindings.keys()].map(id => ({ id, label: toolbarOnlyLabels[id] ?? id, scope: "default" as AegCommandScope })),
].filter(entry => {
  if (declaredCommandIDs.has(entry.id)) return false;
  declaredCommandIDs.add(entry.id);
  return true;
});
export const AEG_COMMANDS: readonly AegCommand[] = [
  ...primaryCommands,
  ...additionalCommands.map(entry => command(entry.id as AegCommandID, entry.label, entry.scope)),
];

/** 对应上游 cmd::get(...)->StrHelp()；未注册项沿用其 CommandNotFound 信息。 */
export function aegCommandDescription(id: string): string {
  const audioOptions = aegAudioOptionsStore.get();
  if (id === "time/lead/in") return `将活动行开始时间提前（${audioOptions.leadInMs} 毫秒）`;
  if (id === "time/lead/out") return `将活动行结束时间延后（${audioOptions.leadOutMs} 毫秒）`;
  if (id === "time/lead/both") return `同时为活动行添加开始提前 ${audioOptions.leadInMs} 毫秒及结束延后 ${audioOptions.leadOutMs} 毫秒`;
  return AEG_COMMAND_HELP[id] ?? `'${id}' 不是一个有效的命令`;
}

/** `code` 在浏览器事件中始终存在；设为可选方便设置页和单元测试传入规范化键名。 */
export type AegShortcutEvent = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey"> & { code?: string };
export type AegShortcutKeydownEvent = AegShortcutEvent & Pick<KeyboardEvent, "defaultPrevented" | "preventDefault">
  & Partial<Pick<KeyboardEvent, "isComposing" | "keyCode">>;

function normalizedKeys(event: AegShortcutEvent) {
  const browserKey = event.key.startsWith("Arrow") ? event.key.slice("Arrow".length) : event.key;
  return [
    event.code === "Space" ? "Space" : browserKey.length === 1 ? browserKey.toUpperCase() : browserKey,
    event.code?.replace("Numpad", "KP_") ?? "",
  ];
}

function shortcutMatches(event: AegShortcutEvent, shortcuts: readonly string[]) {
  const modifiers = `${event.ctrlKey || event.metaKey ? "Ctrl+" : ""}${event.shiftKey ? "Shift+" : ""}${event.altKey ? "Alt+" : ""}`;
  return shortcuts.some(shortcut => normalizedKeys(event).some(key => shortcut === modifiers + key));
}

const aegGridNavigationKeys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);

export function isAegGridNavigationKey(event: AegShortcutEvent): boolean {
  return aegGridNavigationKeys.has(event.key);
}

/** Aeg modeless input dialogs keep Default routing while leaving clipboard shortcuts to the focused control. */
export function aegShortcutFocusForElement(active: (Pick<HTMLElement, "id" | "tagName" | "isContentEditable" | "closest">
  & { getAttribute?: (qualifiedName: string) => string | null }) | null): AegShortcutFocus {
  if (!active) return "default";
  if (active.closest(".aeg-shift-times-dialog")) return "shift-times-dialog";
  if (active.closest(".aeg-find-replace-dialog")) return "find-replace-dialog";
  if (active.getAttribute?.("data-aeg-time-field")) return "time-edit";
  if (active.id === "aeg-output") return "subtitle-edit-box";
  if (active.tagName === "TEXTAREA" || active.tagName === "INPUT" || active.isContentEditable) return "text";
  if (active.closest(".aeg-audio-pane")) return "audio";
  if (active.closest(".aeg-video-pane")) return "video";
  if (active.closest(".aeg-grid-pane")) return "subtitle-grid";
  return "default";
}

/** f437ba4 Hotkey::Scan：Medusa Always（可选）优先，随后局部域，最后 Default。 */
export function resolveAegShortcut(event: AegShortcutEvent, focus: AegShortcutFocus,
  profile?: AegShortcutProfile, medusaTimingHotkeys = false): AegCommandID | null {
  const commandFocus = focus === "find-replace-dialog" || focus === "shift-times-dialog" ? "default" : focus;
  // Modeless dialogs use Default command scope, except text clipboard shortcuts stay native.
  if ((focus === "find-replace-dialog" || focus === "shift-times-dialog") && (event.ctrlKey || event.metaKey)
    && ["c", "x", "v", "a"].includes(event.key.toLowerCase())) return null;
  // Modeless input dialogs keep their local editing history out of the shared subtitle history.
  if ((focus === "find-replace-dialog" || focus === "shift-times-dialog") && (event.ctrlKey || event.metaKey)
    && ["z", "y"].includes(event.key.toLowerCase())) return null;
  const findInScope = (scope: AegCommandScope) => AEG_COMMANDS.find(command =>
    configuredAegShortcutBindings(command, profile).some(binding =>
      binding.scopes.includes(scope) && shortcutMatches(event, [binding.shortcut])))?.id ?? null;
  const findDefaultFocusSeek = () => {
    const command = AEG_COMMANDS.find(candidate => candidate.id === "video/focus_seek");
    return command && configuredAegShortcutBindings(command, profile).some(binding =>
      binding.scopes.includes("default") && shortcutMatches(event, [binding.shortcut]))
      ? command.id : null;
  };
  const findDefaultFindReplace = () => AEG_COMMANDS.find(command =>
    (command.id === "subtitle/find" || command.id === "subtitle/find/next" || command.id === "edit/find_replace")
    && configuredAegShortcutBindings(command, profile).some(binding =>
      binding.scopes.includes("default") && shortcutMatches(event, [binding.shortcut])))?.id ?? null;
  if (medusaTimingHotkeys) {
    const always = findInScope("always");
    if (always) return always;
  }
  if (commandFocus === "time-edit") {
    if (shortcutMatches(event, profile?.default?.["subtitle/save"] ?? ["Ctrl+S", "F2"])) return "subtitle/save";
    const findReplace = findDefaultFindReplace();
    if (findReplace) return findReplace;
    return AEG_COMMANDS.find(command =>
      (command.id === "edit/undo" || command.id === "edit/redo")
      && configuredAegShortcutBindings(command, profile).some(binding =>
        binding.scopes.includes("default") && shortcutMatches(event, [binding.shortcut])))?.id ?? findDefaultFocusSeek();
  }
  if (commandFocus === "text") {
    if (shortcutMatches(event, profile?.default?.["subtitle/save"] ?? ["Ctrl+S", "F2"])) return "subtitle/save";
    const findReplace = findDefaultFindReplace();
    if (findReplace) return findReplace;
    return findDefaultFocusSeek();
  }
  if (commandFocus !== "default") {
    const local = findInScope(commandFocus);
    if (local) return local;
    if (commandFocus === "subtitle-grid" && !isAegGridNavigationKey(event)) {
      const defaultCommand = findInScope("default");
      if (defaultCommand) return defaultCommand;
      const audio = findInScope("audio");
      if (audio) return audio;
    }
  }
  // Aeg 的 Ctrl+Z/Y 是文档命令；只让剪贴板和全选留给文本框原生行为。
  if (focus === "subtitle-edit-box" && (event.ctrlKey || event.metaKey)
    && ["c", "x", "v", "a"].includes(event.key.toLowerCase())) return null;
  return findInScope("default");
}

type AegCommandHandler = () => void | Promise<void>;
export interface AegCommandHandlerRegistration {
  execute: AegCommandHandler;
  enabled?: () => boolean;
  checked?: () => boolean;
}
const handlers = new Map<AegCommandID, AegCommandHandlerRegistration>();
export const aegCommandStore = createStore<{ revision: number }>({ revision: 0 });

function notifyCommandState() {
  aegCommandStore.set(state => ({ revision: state.revision + 1 }));
}

/** Tell menu and toolbar subscribers that a non-command availability input has changed. */
export function notifyAegCommandStateChanged() {
  notifyCommandState();
}

// Preference Apply/Reset updates the same checked state read by the video transport button.
aegVideoOptionsStore.subscribe(notifyCommandState);
aegAudioOptionsStore.subscribe(notifyCommandState);

/** 组件卸载时调用返回的 dispose，使旧 Aeg 临时 UI 不会继续接收命令。 */
export function registerAegCommandHandler(id: AegCommandID, handler: AegCommandHandler | AegCommandHandlerRegistration) {
  const registration = typeof handler === "function" ? { execute: handler } : handler;
  handlers.set(id, registration);
  notifyCommandState();
  return () => {
    if (handlers.get(id) === registration) {
      handlers.delete(id);
      notifyCommandState();
    }
  };
}

/** 未挂载处理器的命令保留在菜单中，但明确禁用而非伪装成可执行。 */
export function aegCommandState(id: string) {
  const command = AEG_COMMANDS.find(candidate => candidate.id === id);
  const registration = handlers.get(id as AegCommandID);
  return {
    registered: !!registration,
    enabled: !!registration && (registration.enabled?.() ?? command?.enabled?.() ?? true),
    checked: registration?.checked?.() ?? command?.checked?.() ?? false,
  };
}

/** 所有 Aeg 下拉和右键菜单均从命令目录生成项目及其运行状态。 */
export function aegCommandContextItems(
  commandIDs: readonly (AegCommandID | "-")[],
  includeShortcuts = false,
  labelOverrides: Partial<Record<AegCommandID, string>> = {},
): CtxItem[] {
  const items: CtxItem[] = [];
  for (const id of commandIDs) {
    if (id === "-") {
      items.push(id);
      continue;
    }
    const item = aegCommandContextItem(id, includeShortcuts, labelOverrides);
    if (item) items.push(item);
  }
  return items;
}

function aegCommandContextItem(
  id: AegCommandID,
  includeShortcuts: boolean,
  labelOverrides: Partial<Record<AegCommandID, string>>,
): CtxItemObject | null {
  const command = AEG_COMMANDS.find(candidate => candidate.id === id);
  if (!command) return null;
  const state = aegCommandState(id);
  return {
    label: labelOverrides[id] ?? command.label,
    shortcut: includeShortcuts && command.defaultShortcuts.length ? command.defaultShortcuts.join(", ") : undefined,
    disabled: !state.enabled,
    checked: state.checked,
    onClick: () => { executeAegCommand(id); },
  };
}

export function aegGridContextMenuItems(shortcuts?: AegShortcutProfile): CtxItem[] {
  const items: CtxItem[] = [];
  for (const id of AEG_GRID_CONTEXT_MENU) {
    if (id === "-") {
      items.push(id);
      continue;
    }
    const item = aegCommandContextItem(id, false, AEG_GRID_CONTEXT_LABELS);
    if (!item) continue;
    const command = AEG_COMMANDS.find(candidate => candidate.id === id);
    const bindings = command ? configuredAegShortcutBindings(command, shortcuts) : [];
    items.push({
      ...item,
      shortcut: (bindings.find(binding => binding.scopes.includes("default"))
        ?? bindings.find(binding => binding.scopes.includes("always")))?.shortcut,
      accessKey: AEG_GRID_CONTEXT_ACCESS_KEYS[id],
    });
  }
  return items;
}

/** 顶部菜单依照上游层级生成；快捷键只是命令行右侧的提示。 */
export function aegMenuContextItems(entries: readonly AegMenuEntry[], shortcuts?: AegShortcutProfile): CtxItem[] {
  return entries.map(entry => {
    if (entry === "-") return entry;
    if ("items" in entry) return {
      label: entry.label,
      children: aegMenuContextItems(entry.items, shortcuts),
      onClick: () => {},
    };
    const command = AEG_COMMANDS.find(candidate => candidate.id === entry.id);
    const state = aegCommandState(entry.id as AegCommandID);
    return {
      label: entry.label,
      shortcut: command ? configuredAegShortcutBindings(command, shortcuts)
        .find(binding => binding.scopes.includes("default"))?.shortcut
        ?? configuredAegShortcutBindings(command, shortcuts)[0]?.shortcut : undefined,
      disabled: !state.enabled,
      checked: state.checked,
      onClick: () => { executeAegCommand(entry.id as AegCommandID); },
    };
  });
}

/** 菜单、工具栏、上下文菜单和快捷键共享的唯一执行入口。 */
export function executeAegCommand(id: AegCommandID) {
  const handler = handlers.get(id);
  if (!handler || !aegCommandState(id).enabled) return false;
  void handler.execute();
  return true;
}

function isFocusedNativeActionActivation(event: AegShortcutEvent,
  activeElement: Parameters<typeof aegShortcutFocusForElement>[0]) {
  if (!activeElement || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  if (event.key !== "Enter" && event.key !== " " && event.key !== "Space" && event.key !== "Spacebar"
    && event.code !== "Space") return false;
  if (activeElement.tagName === "BUTTON") return true;
  return ["button", "menuitem", "menuitemcheckbox", "menuitemradio", "checkbox", "radio", "switch"]
    .includes(activeElement.getAttribute?.("role") ?? "");
}

/** 文档级键盘入口供应用和回归测试共用；只在命令有处理器时取消浏览器默认行为。 */
export function handleAegShortcutKeydown(event: AegShortcutKeydownEvent,
  activeElement: Parameters<typeof aegShortcutFocusForElement>[0], profile?: AegShortcutProfile, medusaTimingHotkeys = false) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return null;
  if (isFocusedNativeActionActivation(event, activeElement)) return null;
  const command = resolveAegShortcut(event, aegShortcutFocusForElement(activeElement), profile, medusaTimingHotkeys);
  if (!command || !executeAegCommand(command)) return null;
  event.preventDefault();
  return command;
}
