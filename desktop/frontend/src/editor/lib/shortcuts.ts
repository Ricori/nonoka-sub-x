import { createStore } from '../../home/lib/createStore';

// 编辑器快捷键的命令表：按键判断和界面上的按键提示都从这里读。执行什么在 hooks/useShortcuts。

export type CommandGroup = "播放" | "字幕" | "视频" | "通用";

interface Command {
  label: string;
  group: CommandGroup;
  /** 默认按键。写法如 "Ctrl+Shift+Z"，修饰键按 Ctrl、Alt、Shift 排；第一个用来显示 */
  keys: readonly string[];
  /** 光标在文本框里也生效 */
  inText?: boolean;
  /** 弹窗开着也生效 */
  inModal?: boolean;
  /** 不让改 */
  fixed?: boolean;
}

const TABLE = {
  play: { label: "播放/暂停", group: "播放", keys: ["Space"] },
  stepBack: { label: "后退 0.1 秒", group: "播放", keys: ["ArrowLeft"] },
  stepForward: { label: "前进 0.1 秒", group: "播放", keys: ["ArrowRight"] },
  jumpBack: { label: "后退 1 秒", group: "播放", keys: ["Shift+ArrowLeft"] },
  jumpForward: { label: "前进 1 秒", group: "播放", keys: ["Shift+ArrowRight"] },
  fullscreen: { label: "全屏预览", group: "播放", keys: ["F"] },
  prevLine: { label: "上一句", group: "字幕", keys: ["ArrowUp"] },
  nextLine: { label: "下一句", group: "字幕", keys: ["ArrowDown"] },
  setIn: { label: "设入点到当前位置", group: "字幕", keys: ["I"] },
  setOut: { label: "设出点到当前位置", group: "字幕", keys: ["O"] },
  addLine: { label: "在当前位置新建字幕", group: "字幕", keys: ["N"] },
  splitLine: { label: "在当前位置拆分", group: "字幕", keys: ["D"] },
  extendLine: { label: "延长选中句", group: "字幕", keys: ["V"] },
  deleteSel: { label: "删除选中", group: "字幕", keys: ["Delete"] },
  cutVideo: { label: "在播放头处切分视频", group: "视频", keys: ["Ctrl+B"] },
  save: { label: "保存", group: "通用", keys: ["Ctrl+S"], inText: true, inModal: true },
  find: { label: "查找 / 替换", group: "通用", keys: ["Ctrl+F"], inText: true },
  undo: { label: "撤销", group: "通用", keys: ["Ctrl+Z"] },
  redo: { label: "重做", group: "通用", keys: ["Ctrl+Y", "Ctrl+Shift+Z"] },
  selectAll: { label: "全选", group: "通用", keys: ["Ctrl+A"], fixed: true },
  copy: { label: "复制", group: "通用", keys: ["Ctrl+C"], fixed: true },
  cut: { label: "剪切", group: "通用", keys: ["Ctrl+X"], fixed: true },
  paste: { label: "粘贴", group: "通用", keys: ["Ctrl+V"], fixed: true },
} satisfies Record<string, Command>;

export type CommandId = keyof typeof TABLE;
export const COMMANDS: Record<CommandId, Command> = TABLE;
export const COMMAND_IDS = Object.keys(TABLE) as CommandId[];

// ── 按键的写法 ────────────────────────────────────────────────────

/** 写法和显示不一样的键；符号键按键位记，免得按着 Shift 就变成另一个字符 */
const SYMBOLS: Record<string, string> = {
  ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓",
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";",
  Quote: "'", Backquote: "`", Comma: ",", Period: ".", Slash: "/",
  NumpadAdd: "Num+", NumpadSubtract: "Num-", NumpadMultiply: "Num*", NumpadDivide: "Num/", NumpadDecimal: "Num.",
  ...Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`Numpad${n}`, `Num${n}`])),
};

const FN_KEY = /^F([1-9]|1\d|2[0-4])$/;
const NAMED_KEY = /^([A-Z0-9]|Space|Home|End|PageUp|PageDown|Insert|Delete|Backspace)$/;
const KEYS = /^(Ctrl\+)?(Alt\+)?(Shift\+)?(\w+)$/;

type KeyInput = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

function keyName(e: KeyInput): string {
  if (e.code === "Space" || e.key === " ") return "Space";
  if (/^[a-z]$/i.test(e.key)) return e.key.toUpperCase();
  // 其余能打出字的键（符号、俄文布局、输入法接管的）按键位认
  if (e.key.length === 1 || e.key === "Process" || e.key === "Dead") return e.code.replace(/^(Key|Digit)/, "") || e.key;
  return e.key;
}

/** 这次按键的写法，⌘ 当 Ctrl */
export const keysOfEvent = (e: KeyInput): string =>
  (e.ctrlKey || e.metaKey ? "Ctrl+" : "") + (e.altKey ? "Alt+" : "") + (e.shiftKey ? "Shift+" : "") + keyName(e);

/** 只按了修饰键：还没按完 */
export const isModifier = (e: KeyInput): boolean => ["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(e.key);

const showKeys = (keys: string): string[] => keys.split("+").map(k => SYMBOLS[k] ?? k);
export const keysText = (keys: string): string => showKeys(keys).join("+");

// ── 用户改过的键 ──────────────────────────────────────────────────

/** 只记改过的：命令 → 按键 */
export type CustomKeys = Partial<Record<CommandId, string>>;

export const shortcutStore = createStore<{ custom: CustomKeys }>({ custom: {} });

/** 系统、浏览器或编辑器别处占着的键（⌘ 也算 Ctrl，所以含 macOS 的几个） */
const RESERVED = new Set([
  "Alt+Space", "Alt+F4", "Ctrl+F4", "F5", "Ctrl+F5", "F11", "F12",
  "Ctrl+R", "Ctrl+Shift+R", "Ctrl+Shift+I", "Ctrl+W", "Ctrl+Q", "Ctrl+H", "Ctrl+M",
]);

/** 打字时也生效的命令不能用这些：输入框自己要用 */
function clashesWithTyping(keys: string): boolean {
  const name = keys.split("+").pop()!;
  if (FN_KEY.test(name)) return false;
  if (!/^(Ctrl|Alt)\+/.test(keys)) return true;
  return /^(Arrow\w+|Home|End|PageUp|PageDown|Insert|Delete|Backspace|Space)$/.test(name)
    || /^Ctrl\+(Z|Y|Shift\+Z)$/.test(keys);
}

/** 这组键为什么不能给这个命令；能用返回空串。是否和别的命令重复另看 ownersOf */
export function keysProblem(id: CommandId, keys: string): string {
  const name = KEYS.exec(keys)?.[4] ?? "";
  if (!(NAMED_KEY.test(name) || FN_KEY.test(name) || Object.hasOwn(SYMBOLS, name)) || RESERVED.has(keys)) return "这个键不能用，换一个";
  const fixed = COMMAND_IDS.find(other => COMMANDS[other].fixed && COMMANDS[other].keys.includes(keys));
  if (fixed) return `${keysText(keys)} 固定用于「${COMMANDS[fixed].label}」`;
  if (COMMANDS[id].inText && clashesWithTyping(keys)) return "会影响打字，换成 Ctrl+字母或 F1 这类键";
  return "";
}

/** 读存下来的设置：认不出的命令、不能用的键、重复的都丢掉 */
export function loadShortcuts(raw: unknown) {
  const custom: CustomKeys = {};
  const taken = new Set<string>();
  const saved = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  for (const id of COMMAND_IDS) {
    const keys = saved[id];
    if (typeof keys !== "string" || COMMANDS[id].fixed || taken.has(keys) || keysProblem(id, keys)) continue;
    custom[id] = keys;
    taken.add(keys);
  }
  shortcutStore.set({ custom });
}

/** 每个命令现在的按键。改过的优先：默认键被别的命令拿走了，就不再算它的 */
function resolveKeys(custom: CustomKeys): Record<CommandId, readonly string[]> {
  const taken = new Set(Object.values(custom));
  return Object.fromEntries(COMMAND_IDS.map(id =>
    [id, custom[id] ? [custom[id]] : COMMANDS[id].keys.filter(keys => !taken.has(keys))],
  )) as unknown as Record<CommandId, readonly string[]>;
}

let current = resolveKeys({});
let byKeys = new Map<string, CommandId>();
function rebuild() {
  current = resolveKeys(shortcutStore.get().custom);
  byKeys = new Map(COMMAND_IDS.flatMap(id => current[id].map(keys => [keys, id] as const)));
}
rebuild();
shortcutStore.subscribe(rebuild);

/** 除了 id，还有哪些命令正用着这些键 */
export const ownersOf = (keysList: readonly string[], id: CommandId): CommandId[] =>
  COMMAND_IDS.filter(other => other !== id && current[other].some(keys => keysList.includes(keys)));

/** 给命令换键，null = 恢复默认；原来改成这个键的命令退回自己的默认键 */
export function withKeys(custom: CustomKeys, id: CommandId, keys: string | null): CustomKeys {
  const defaults = COMMANDS[id].keys;
  const own = keys === null || keys === defaults[0] ? defaults : [keys];
  const next: CustomKeys = {};
  for (const other of COMMAND_IDS) {
    const value = custom[other];
    if (other !== id && value && !own.includes(value)) next[other] = value;
  }
  if (own !== defaults) next[id] = own[0];
  return next;
}

/** 现在的键和默认不一样（自己改的，或默认键被拿走了） */
export const isChanged = (id: CommandId): boolean => current[id].join() !== COMMANDS[id].keys.join();

// ── 查按键、写提示 ────────────────────────────────────────────────

/** 这次按键对应的命令；修饰键要完全一致 */
export const commandOf = (e: KeyInput): CommandId | null => byKeys.get(keysOfEvent(e)) ?? null;

/** 一个命令要按的各个键，给 <kbd> 用；没有按键时为空 */
export const keyParts = (id: CommandId): string[] => current[id].length ? showKeys(current[id][0]) : [];

export const keyText = (id: CommandId): string => keyParts(id).join("+");

/** 按钮提示和菜单项：「保存 (Ctrl+S)」 */
export const withKey = (text: string, id: CommandId): string => keyText(id) ? `${text} (${keyText(id)})` : text;

/** 组件里写了按键提示就调一下，改键后会重画 */
export const useShortcutHints = () => { shortcutStore.use(s => s.custom); };
