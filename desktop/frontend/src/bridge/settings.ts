import { Service as ProviderService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/provider/index.js";

export interface FineSubKeyState {
  name: string;
  label: string;
  purpose: string;
  configured: boolean;
  count: number;
  masked: Array<{ name: string; value: string }>;
  storage: "missing" | "protected" | "plaintext" | "unreadable";
}

/** 保存载荷包含独立的布尔设置，输入框草稿仍只存字符串。 */
export type FineSubSettingsUpdates = Record<string, string | boolean | null> & {
  openaiCompatSupportsVideo?: boolean | null;
};

export interface FineSubSettingsState {
  schema: 1;
  keys: FineSubKeyState[];
  baseUrls: FineSubBaseUrlState[];
  modelRouting: FineSubModelRoutingState;
  /** 兼容提供商的视频授权。旧快照缺省为关闭，实际可用性还要核对本机地址。 */
  openaiCompatSupportsVideo?: boolean;
  llmKeyConfigured: boolean;
  // 已保存的全局模型是否可用：选好提供商与模型，且凭据或本地 CLI 到位。
  llmReady: boolean;
  retrievalKeyConfigured: boolean;
  protection: "empty" | "protected" | "plaintext" | "unreadable";
  /** Nonoka 自己的转写引擎读的 Key（OpenRouter STT、Azure Speech、MOSS Pro 等），不在 `keys` 里、也不交给 FineSub；
      设置页的转写引擎面板列它们。 */
  engineKeys: FineSubKeyState[];
  /** 设置页替转写引擎记住的选项：每个任务以它为底，引擎就绪与否也按它判断。旧 sidecar 没有。 */
  engineOptions?: Record<string, Record<string, boolean | string>>;
}

/** 字幕引擎自己的 Codex 登录。`unneeded`：你的 Codex 提供商从环境变量读密钥；`missing`：没装 Codex。 */
export interface CodexLoginState {
  state: "logged-in" | "logged-out" | "unneeded" | "unknown" | "missing";
  detail: string;
  /** 正在等你在浏览器里登录；`url` 是登录页，浏览器没自己打开时用。 */
  running: boolean;
  url: string;
}

export type FineSubModelProviderID = "nonoka-cloud" | "gemini-free" | "gemini-paid" | "openai" | "anthropic" | "deepseek" | "kimi" | "aliyun-bailian" | "openai-compat" | "anthropic-compat" | "local-codex" | "local-agy" | "local-codebuddy" | "local-opencode";

export interface FineSubModelOption {
  id: string;
  label: string;
  supportsAudio: boolean;
  supportsVideo: boolean;
  supportsNativeSearch: boolean;
}

export interface FineSubModelRoute {
  provider: FineSubModelProviderID | "";
  model: string;
}

export interface FineSubModelProvider {
  id: FineSubModelProviderID;
  // api：自带 API Key；local：本机 CLI 订阅；cloud：用 Nonoka Cloud 账号的 LLM 次数，登录且有剩余时可用。
  kind: "api" | "local" | "cloud";
  label: string;
  mode: "select" | "input";
  models: FineSubModelOption[];
  // 选中该提供商时预填的模型；input 模式为空。
  defaultModel: string;
  // 本地 Agent 提供商用自己的 CLI 订阅运行，不需要 API Key；available 表示该 CLI 是否已在 PATH 中。
  // Nonoka Cloud 同样不要 Key，available 表示是否已登录云端账号。
  requiresKey: boolean;
  available: boolean;
  // 该提供商对应的 Key 与 Base URL 设置项；固定端点的 Base URL 为空，本地 Agent 两者皆为空。
  keyName: string;
  baseUrlName: string;
  // 兼容提供商没有官方地址兜底，Base URL 是必填项。
  customEndpoint: boolean;
  keyConfigured: boolean;
  // `mode === "input"` 提供商（无固定模型清单）的原生检索能力位；`select` 提供商按模型声明。
  supportsNativeSearch?: boolean;
  // 几个提供商折叠成设置里的一行时共享的组 id，以及这一行的名字和本档位的名
  // 字。Gemini 的免费池与付费池是同一个服务的两档配额，对配置的人来说是一个
  // 提供商，对路由来说是两个 tier。不分组的提供商三者皆为空串。
  groupId: string;
  groupLabel: string;
  tierLabel: string;
  // 选中该提供商之前就该知道的事，没有则为空串
  note: string;
}

export interface FineSubModelRoutingState {
  providers: FineSubModelProvider[];
  defaultRoute: FineSubModelRoute;
  taskRoutes: Array<{ id: string; label: string; route: FineSubModelRoute }>;
}

export interface FineSubBaseUrlState {
  name: string;
  label: string;
  defaultValue: string;
  value: string;
  customized: boolean;
}

export interface FineSubModelTestResult {
  content: string;
  model: string;
  backend: string;
  fallback_used: boolean;
}

export const fineSubSettings = {
  read: () => ProviderService.Settings() as Promise<unknown> as Promise<FineSubSettingsState>,
  saveKeys: (updates: FineSubSettingsUpdates) => {
    const payload = Object.fromEntries(
      Object.entries(updates).map(([name, value]) => [name, typeof value === "string" ? value.trim() : value]),
    );
    return ProviderService.SaveKeys(payload) as Promise<unknown> as Promise<FineSubSettingsState>;
  },
  saveEngineOptions: (engine: string, options: Record<string, boolean | string | null>) =>
    ProviderService.SaveEngineOptions(engine, options) as Promise<unknown> as Promise<FineSubSettingsState>,
  codexLogin: (action: "" | "login" | "cancel" | "logout") =>
    ProviderService.CodexLogin(action) as Promise<unknown> as Promise<CodexLoginState>,
  // 用已保存的全局模型发一次最小请求。输出预算留宽一些：推理模型会先花掉
  // 一部分 token 在思考上，太紧会拿到空回复。
  testModel: (timeoutSeconds: number) =>
    ProviderService.LLMComplete({
      role: "general_capable",
      messages: [{ role: "user", content: "Reply with the single word: OK" }],
      max_tokens: 1024,
      timeout_seconds: timeoutSeconds,
      ignore_cooldown: true,
    }) as Promise<unknown> as Promise<FineSubModelTestResult>,
};
