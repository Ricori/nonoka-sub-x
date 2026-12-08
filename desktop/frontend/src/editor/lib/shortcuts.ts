// 编辑器快捷键的命令表：按键判断和界面上的按键提示都从这里读。执行什么在 hooks/useShortcuts。

interface Command {
  label: string;
  /** 写法如 "Ctrl+Shift+Z"，修饰键按 Ctrl、Alt、Shift 排；第一个用来显示 */
  keys: readonly string[];
  /** 光标在文本框里也生效 */
  inText?: boolean;
  /** 弹窗开着也生效 */
  inModal?: boolean;
}

const TABLE = {
  save: { label: "保存", keys: ["Ctrl+S"], inText: true, inModal: true },
  find: { label: "查找 / 替换", keys: ["Ctrl+F"], inText: true },
  undo: { label: "撤销", keys: ["Ctrl+Z"] },
  redo: { label: "重做", keys: ["Ctrl+Y", "Ctrl+Shift+Z"] },
  selectAll: { label: "全选", keys: ["Ctrl+A"] },
  copy: { label: "复制", keys: ["Ctrl+C"] },
  cut: { label: "剪切", keys: ["Ctrl+X"] },
  paste: { label: "粘贴", keys: ["Ctrl+V"] },
  play: { label: "播放/暂停", keys: ["Space"] },
  stepBack: { label: "后退 0.1 秒", keys: ["ArrowLeft"] },
  stepForward: { label: "前进 0.1 秒", keys: ["ArrowRight"] },
  jumpBack: { label: "后退 1 秒", keys: ["Shift+ArrowLeft"] },
  jumpForward: { label: "前进 1 秒", keys: ["Shift+ArrowRight"] },
  prevLine: { label: "上一句", keys: ["ArrowUp"] },
  nextLine: { label: "下一句", keys: ["ArrowDown"] },
  setIn: { label: "设入点到当前位置", keys: ["I"] },
  setOut: { label: "设出点到当前位置", keys: ["O"] },
  addLine: { label: "在当前位置新建字幕", keys: ["N"] },
  splitLine: { label: "在当前位置拆分", keys: ["D"] },
  extendLine: { label: "延长选中句", keys: ["V"] },
  deleteSel: { label: "删除选中", keys: ["Delete"] },
  cutVideo: { label: "在播放头处切分视频", keys: ["Ctrl+B"] },
  fullscreen: { label: "全屏预览", keys: ["F"] },
} satisfies Record<string, Command>;

export type CommandId = keyof typeof TABLE;
export const COMMANDS: Record<CommandId, Command> = TABLE;

const BY_KEYS = new Map(
  (Object.keys(COMMANDS) as CommandId[]).flatMap(id => COMMANDS[id].keys.map(keys => [keys, id] as const)));

type KeyInput = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

function keyName(e: KeyInput): string {
  if (e.code === "Space" || e.key === " ") return "Space";
  if (/^[a-z]$/i.test(e.key)) return e.key.toUpperCase();
  // 俄文这类键盘布局打不出拉丁字母，按键位认
  if (e.key.length === 1 && /^Key[A-Z]$/.test(e.code)) return e.code.slice(3);
  return e.key;
}

/** 这次按键对应的命令；修饰键要完全一致，⌘ 当 Ctrl */
export function commandOf(e: KeyInput): CommandId | null {
  const keys = (e.ctrlKey || e.metaKey ? "Ctrl+" : "") + (e.altKey ? "Alt+" : "") + (e.shiftKey ? "Shift+" : "") + keyName(e);
  return BY_KEYS.get(keys) ?? null;
}

const SYMBOLS: Record<string, string> = { ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓" };

/** 一个命令要按的各个键，给 <kbd> 用 */
export const keyParts = (id: CommandId): string[] => COMMANDS[id].keys[0].split("+").map(k => SYMBOLS[k] ?? k);

export const keyText = (id: CommandId): string => keyParts(id).join("+");

/** 按钮提示和菜单项：「保存 (Ctrl+S)」 */
export const withKey = (text: string, id: CommandId): string => `${text} (${keyText(id)})`;
