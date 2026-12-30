import assert from "node:assert/strict";
import test from "node:test";

import { choiceIdOf, effectiveRoute, loadModelMemory, modelTestTimeoutSeconds, pickModelForProvider, preferredMember, providerChoices, routeSettingName, routeServesMedia, routeServesNativeSearch, saveModelMemory } from "../src/components/llmRouting.ts";

const compat = {
  id: "openai-compat",
  label: "OpenAI 兼容提供商",
  mode: "input",
  models: [],
  defaultModel: "",
  requiresKey: true,
  available: true,
  keyName: "OPENAI_COMPAT_API_KEY",
  baseUrlName: "OPENAI_COMPAT_BASE_URL",
  customEndpoint: true,
  keyConfigured: true,
  groupId: "",
  groupLabel: "",
  tierLabel: "",
};

const gemini = {
  ...compat,
  id: "gemini-free",
  label: "Gemini 免费池",
  mode: "select",
  models: [{ id: "gemini-3.7-flash", label: "Flash", supportsAudio: true, supportsVideo: true }, { id: "gemini-3.7-pro", label: "Pro", supportsAudio: true, supportsVideo: true }],
  defaultModel: "gemini-3.7-flash",
  keyName: "GEMINI_FREE",
  baseUrlName: "GEMINI_BASE_URL",
  customEndpoint: false,
  groupId: "gemini",
  groupLabel: "Gemini",
  tierLabel: "免费池",
};

const geminiPaid = {
  ...gemini,
  id: "gemini-paid",
  label: "Gemini 付费池",
  models: [{ id: "gemini-3.7-flash", label: "Flash", supportsAudio: true, supportsVideo: true }],
  keyName: "GEMINI_PAID",
  tierLabel: "付费池",
  keyConfigured: false,
};

test("route setting names", () => {
  assert.equal(routeSettingName("default", "model"), "LLM_DEFAULT_MODEL");
  assert.equal(routeSettingName("research", "provider"), "LLM_ROUTE_RESEARCH_PROVIDER");
});

test("drafts win over the saved route", () => {
  const saved = { provider: "openai-compat", model: "vendor/mini" };
  assert.deepEqual(effectiveRoute("default", saved, {}), saved);
  assert.deepEqual(effectiveRoute("default", saved, { LLM_DEFAULT_MODEL: "" }), { provider: "openai-compat", model: "" });
});

test("switching back to the saved compat provider restores its model ID", () => {
  assert.equal(pickModelForProvider({ provider: compat, savedModel: "vendor/mini" }), "vendor/mini");
});

test("a model typed this session outlives a round trip through another provider", () => {
  assert.equal(pickModelForProvider({ provider: compat, remembered: "vendor/typed", savedModel: "" }), "vendor/typed");
});

test("an empty remembered model never shadows the saved one", () => {
  // 离开一个还没填模型的兼容提供商会在记忆里留下空串。它一旦挡住已保存的
  // 模型 ID，切回来就是空输入框，再切走又把空串写回去，永远好不了。
  assert.equal(pickModelForProvider({ provider: compat, remembered: "", savedModel: "vendor/mini" }), "vendor/mini");
  assert.equal(pickModelForProvider({ provider: gemini, remembered: "", savedModel: "gemini-3.7-pro" }), "gemini-3.7-pro");
});

test("model memory persistence round-trips correctly", () => {
  const store = new Map();
  const mockStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, val) => { store.set(key, String(val)); },
  };
  assert.deepEqual(loadModelMemory(mockStorage), {});
  saveModelMemory({ default: { "openai-compat": "deepseek-chat" } }, mockStorage);
  assert.deepEqual(loadModelMemory(mockStorage), { default: { "openai-compat": "deepseek-chat" } });
});

test("model memory safely handles invalid or missing storage", () => {
  const mockStorage = {
    getItem: () => "invalid json {",
    setItem: () => {},
  };
  assert.deepEqual(loadModelMemory(mockStorage), {});
  assert.deepEqual(loadModelMemory(undefined), {});
});

test("an unconfigured compat provider still starts empty", () => {
  assert.equal(pickModelForProvider({ provider: compat }), "");
  assert.equal(pickModelForProvider({ provider: undefined, remembered: "vendor/mini" }), "");
});

test("catalog providers fall back to their default model", () => {
  assert.equal(pickModelForProvider({ provider: gemini }), "gemini-3.7-flash");
  assert.equal(pickModelForProvider({ provider: gemini, savedModel: "gemini-3.7-pro" }), "gemini-3.7-pro");
  // 清单里已经没有的模型不能留在选择框里，否则显示的和保存的会对不上。
  assert.equal(pickModelForProvider({ provider: gemini, remembered: "gemini-2.0-retired" }), "gemini-3.7-flash");
});

const agy = {
  ...compat,
  id: "local-agy",
  label: "本地 Antigravity",
  mode: "select",
  models: [
    { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash via agy", supportsAudio: true, supportsVideo: true },
    { id: "claude-sonnet-5-5", label: "Sonnet 5.5 via agy", supportsAudio: false, supportsVideo: false },
  ],
  defaultModel: "gemini-3.7-flash",
  requiresKey: false,
  keyName: "",
  baseUrlName: "",
  customEndpoint: false,
  keyConfigured: false,
};

const codex = {
  ...agy,
  id: "local-codex",
  label: "本地 Codex",
  models: [{ id: "gpt-6-luna", label: "GPT-6 Luna via Codex", supportsAudio: false, supportsVideo: false }],
  defaultModel: "gpt-6-luna",
};

function routing(defaultRoute, taskRoutes = {}) {
  return {
    providers: [compat, gemini, geminiPaid, agy, codex],
    defaultRoute,
    taskRoutes: ["correction", "research", "knowledge"].map((id) => ({
      id,
      label: id,
      route: taskRoutes[id] ?? { provider: "", model: "" },
    })),
  };
}

test("a local CLI is judged on its own declared capabilities, with no Gemini key involved", () => {
  const state = routing({ provider: "local-agy", model: "gemini-3.7-flash" });
  assert.equal(routeServesMedia(state, "correction", "supportsAudio"), true);
  assert.equal(routeServesMedia(state, "correction", "supportsVideo"), true);
});

test("a model that declares no media stays unavailable, whoever serves it", () => {
  // 引擎 0.5.0 起，钉住的模型组替换整条链，后面不再挂任何梯队——所以这里没有
  // 兜底可言，本地 CLI 与 API 提供商同一条判断。
  const state = routing({ provider: "local-codex", model: "gpt-6-luna" });
  assert.equal(routeServesMedia(state, "correction", "supportsAudio"), false);
  const sonnet = routing({ provider: "local-agy", model: "claude-sonnet-5-5" });
  assert.equal(routeServesMedia(sonnet, "correction", "supportsAudio"), false);
});

test("an API provider no longer rides on a packaged Gemini tail", () => {
  // 未授权的视频和单独音频都不能交给兼容提供商。0.4.2 时代后面还挂着打包的 Gemini
  // 候选，配了付费 Key 就仍然可行；`[llm.preferred_targets]` 把那条尾巴去掉了，
  // 所以这一格现在就是纯文本。
  const state = routing({ provider: "openai-compat", model: "vendor/large" });
  assert.equal(routeServesMedia(state, "correction", "supportsAudio"), false);
});

const vision = { provider: "openai-compat", model: "qwen3.5-vl" };
function videoSettings(value, enabled = true) {
  return {
    openaiCompatSupportsVideo: enabled,
    baseUrls: [
      { name: "OPENAI_BASE_URL", value: "http://localhost/v1" },
      { name: "OPENAI_COMPAT_BASE_URL", value, defaultValue: "http://localhost/v1" },
    ],
  };
}

test("兼容提供商旧快照和未明确启用的设置都不授权视频", () => {
  const state = routing(vision);
  const address = "http://localhost:8080/v1";
  const { baseUrls } = videoSettings(address);
  for (const settings of [undefined, { baseUrls }, videoSettings(address, false), videoSettings(address, "true"), videoSettings(address, 1)]) {
    assert.equal(routeServesMedia(state, "correction", "supportsVideo", settings), false);
  }
  assert.equal(routeServesMedia(state, "correction", "supportsVideo", { openaiCompatSupportsVideo: true, baseUrls: [] }), false);
  assert.equal(routeServesMedia(routing({ ...vision, model: "" }), "correction", "supportsVideo", videoSettings(address)), false);
});

test("只为已启用的本机兼容纠错路由放行画面，不授权音频、原生搜索或其他环节", () => {
  const state = routing({ ...vision, model: "custom/local-model" });
  for (const address of ["http://localhost", "HTTPS://LOCALHOST:443/v1", "http://127.0.0.1:1/v1/", "https://[::1]", "http://[::1]:65535/api/v1"]) {
    const settings = videoSettings(address);
    assert.equal(routeServesMedia(state, "correction", "supportsVideo", settings), true, address);
    assert.equal(routeServesMedia(state, "correction", "supportsAudio", settings), false);
    assert.equal(routeServesMedia(state, "research", "supportsVideo", settings), false);
    assert.equal(routeServesNativeSearch(state, "correction"), false);
  }
});

test("拒绝远端、伪装本地域名、非规范主机和端口，即使其他地址或默认值为本机", () => {
  const state = routing(vision);
  for (const address of [
    "", "localhost:8080", "file://localhost/v1", "http://192.0.2.1", "https://remote.invalid/v1",
    "http://localhost.invalid", "http://localhost.", "http://127.0.0.1.invalid", "http://[::1]extra",
    "http://user@localhost", "http://localhost@192.0.2.1", "http://localhost\\remote.invalid",
    "http://127.0.0.2", "http://127.1", "http://2130706433", "http://0x7f000001", "http://%6cocalhost",
    "http://::1", "http://[0:0:0:0:0:0:0:1]", "http://[::1]:", "http://localhost:bad",
    "http://localhost:0", "http://localhost:080", "http://localhost:65536",
    "http://local\thost", "http://localhost/v1\n", "http://localhost/a b", "http://localhost/|",
    "http://localhost/v1?", "http://localhost/?q=1", "http://localhost/#fragment",
  ]) {
    assert.equal(routeServesMedia(state, "correction", "supportsVideo", videoSettings(address)), false, address);
  }
});

test("纠错覆盖优先，未完整指定时回退全局，开关不改变其他提供商的能力", () => {
  const settings = videoSettings("http://localhost:8000/v1");
  const serves = (fallback, correction) => routeServesMedia(routing(fallback, { correction }), "correction", "supportsVideo", settings);
  const text = { provider: codex.id, model: codex.defaultModel };
  assert.equal(serves(text, vision), true);
  assert.equal(serves(vision, { ...text, model: "" }), true);
  assert.equal(serves(vision, text), false);
  assert.equal(serves(vision, { provider: gemini.id, model: gemini.defaultModel }), false);
  assert.equal(serves(vision, { provider: geminiPaid.id, model: geminiPaid.defaultModel }), true);
  assert.equal(serves(text, { ...vision, model: "" }), false);
});

test("the task override decides its own cell, the global default the rest", () => {
  const state = routing(
    { provider: "local-codex", model: "gpt-6-luna" },
    { correction: { provider: "local-agy", model: "gemini-3.7-flash" } },
  );
  assert.equal(routeServesMedia(state, "correction", "supportsAudio"), true);
  // 没单独指定的格落回全局默认的 codex。
  assert.equal(routeServesMedia(state, "research", "supportsAudio"), false);
});

test("a half-filled override falls back to the global default", () => {
  const state = routing(
    { provider: "local-agy", model: "gemini-3.7-flash" },
    { correction: { provider: "local-codex", model: "" } },
  );
  assert.equal(routeServesMedia(state, "correction", "supportsAudio"), true);
});

test("an unset route serves nothing", () => {
  assert.equal(routeServesMedia(routing({ provider: "", model: "" }), "correction", "supportsAudio"), false);
});

test("the Gemini free pool never takes a media window, whatever the model declares", () => {
  // 免费池按模型分别限流，而音视频窗要先把整段媒体传上 Files API 再让模型读一
  // 遍。能力位描述的是模型，挡住这条路的是它背后的配额，所以声明支持也不算数。
  const state = routing({ provider: "gemini-free", model: "gemini-3.7-flash" });
  assert.equal(routeServesMedia(state, "correction", "supportsAudio"), false);
  assert.equal(routeServesMedia(state, "correction", "supportsVideo"), false);
});

test("the paid pool takes them, and it has to be the pinned one", () => {
  // 改 Key 不会改掉钉住的目标：免费池那一格钉的就是免费池的 target，所以放行
  // 的条件是用户把这一格改指到付费池，而不是去补一把 Key。
  const paid = routing({ provider: "gemini-paid", model: "gemini-3.7-flash" });
  assert.equal(routeServesMedia(paid, "correction", "supportsAudio"), true);
  assert.equal(routeServesMedia(paid, "correction", "supportsVideo"), true);
});

test("a local CLI keeps its media windows with no Gemini key of any tier", () => {
  // 引擎侧选定本地 CLI 后不再挂 API 梯队，免费池那条限制与它无关：agy 的
  // Gemini 3.7 Flash 跑在用户自己的订阅上，不花任何 Gemini 配额。
  const state = routing({ provider: "local-agy", model: "gemini-3.7-flash" });
  assert.equal(routeServesMedia(state, "correction", "supportsAudio"), true);
  assert.equal(routeServesMedia(state, "correction", "supportsVideo"), true);
});

test("native search uses the selected CLI without Gemini or retrieval keys", () => {
  for (const id of ["local-codex", "local-agy", "local-codebuddy"]) {
    const provider = { ...codex, id, models: [{ id: "search-model", supportsNativeSearch: true }] };
    const state = { ...routing({ provider: id, model: "search-model" }), providers: [provider] };
    assert.equal(routeServesNativeSearch(state, "correction"), true);
    assert.equal(routeServesNativeSearch(state, "research"), true);
    state.providers[0] = { ...provider, available: false };
    assert.equal(routeServesNativeSearch(state, "correction"), false);
  }
});

test("native search checks task overrides and model support instead of spare Gemini keys", () => {
  const paid = { ...geminiPaid, keyConfigured: true, models: [{ id: "flash", supportsNativeSearch: true }] };
  const state = { ...routing({ provider: "gemini-paid", model: "flash" }), providers: [paid, compat, gemini] };
  assert.equal(routeServesNativeSearch(state, "correction"), true);
  state.taskRoutes.find((item) => item.id === "research").route = { provider: "openai-compat", model: "vendor/large" };
  assert.equal(routeServesNativeSearch(state, "research"), false);
  state.providers[0] = { ...paid, keyConfigured: false };
  assert.equal(routeServesNativeSearch(state, "correction"), false);
  state.defaultRoute = { provider: "gemini-free", model: "gemini-3.7-flash" };
  assert.equal(routeServesNativeSearch(state, "correction"), false);
});

test("native search supports input-mode API providers that declare provider-level search", () => {
  for (const id of ["anthropic", "aliyun-bailian"]) {
    const provider = {
      ...compat,
      id,
      customEndpoint: false,
      keyConfigured: true,
      supportsNativeSearch: true,
    };
    const state = { ...routing({ provider: id, model: "vendor/large" }), providers: [provider] };
    assert.equal(routeServesNativeSearch(state, "correction"), true);
    assert.equal(routeServesNativeSearch(state, "research"), true);
    state.providers[0] = { ...provider, keyConfigured: false };
    assert.equal(routeServesNativeSearch(state, "correction"), false);
    state.providers[0] = { ...provider, supportsNativeSearch: false };
    assert.equal(routeServesNativeSearch(state, "correction"), false);
  }
});

test("the two Gemini pools fold into one provider row", () => {
  const rows = providerChoices([compat, gemini, geminiPaid, agy]);
  assert.deepEqual(rows.map((item) => item.id), ["openai-compat", "gemini", "local-agy"]);
  assert.deepEqual(rows.map((item) => item.label), ["OpenAI 兼容提供商", "Gemini", "本地 Antigravity"]);
  // 组落在它第一个成员的位置，所以后端排的顺序就是用户看到的顺序。
  assert.deepEqual(rows[1].members.map((item) => item.id), ["gemini-free", "gemini-paid"]);
  assert.equal(rows[0].members.length, 1);
});

test("a provider maps back to the row it is shown in", () => {
  assert.equal(choiceIdOf(geminiPaid), "gemini");
  assert.equal(choiceIdOf(compat), "openai-compat");
  assert.equal(choiceIdOf(undefined), "");
});

test("picking the Gemini row keeps the tier already chosen", () => {
  // 切走再切回来不该把用户挑好的付费池换成免费池。
  const [row] = providerChoices([gemini, geminiPaid]);
  assert.equal(preferredMember(row, { current: "gemini-paid" }).id, "gemini-paid");
});

test("a local CLI gets longer to answer the model test than an API", () => {
  assert.equal(modelTestTimeoutSeconds({ kind: "local" }), 90);
  assert.equal(modelTestTimeoutSeconds({ kind: "api" }), 35);
  assert.equal(modelTestTimeoutSeconds({ kind: "cloud" }), 35);
  assert.equal(modelTestTimeoutSeconds(undefined), 35);
});

test("picking the Gemini row lands on the tier that has a key", () => {
  // 只配了付费池时，选中 Gemini 就该直接落到能用的那一档。
  const [row] = providerChoices([gemini, geminiPaid]);
  const usable = (provider) => provider.id === "gemini-paid";
  assert.equal(preferredMember(row, { usable }).id, "gemini-paid");
  // 一档都没配好时退回第一档，而不是什么都不选。
  assert.equal(preferredMember(row, { usable: () => false }).id, "gemini-free");
  assert.equal(preferredMember(row).id, "gemini-free");
});
