import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { Children, createElement, isValidElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import ts from "typescript";
import { Call } from "@wailsio/runtime";
import { fineSubSettings } from "../src/bridge/settings.ts";

// Node 原生只处理 .ts。在本测试中转译组件，沿用 setup.mjs 的 Wails 替身。
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});
const { LlmConfigurationCard } = await import("../src/components/LlmConfigurationCard.tsx");
const { TranscriptionDialog } = await import("../src/components/TranscriptionDialog.tsx");
const { SettingsPage } = await import("../src/pages/SettingsPage.tsx");
const { OnboardingPage } = await import("../src/pages/OnboardingPage.tsx");
hooks.deregister();

// 用 React 驱动状态和副作用，只检查当前组件返回的控件和回调，子组件无需 DOM。
function mount(t, Component, props) {
  const ownerDocument = { ...document, defaultView: { HTMLIFrameElement: class {} } };
  const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument, addEventListener() {} });
  t.after(() => root.unmount());
  let tree;
  function Probe(input) {
    tree = Component(input);
    return null;
  }
  function render(changes) {
    props = { ...props, ...changes };
    flushSync(() => root.render(createElement(Probe, props)));
  }
  function controls(predicate) {
    const matches = [];
    function visit(node) {
      if (!isValidElement(node)) return;
      if (predicate(node.props)) matches.push(node.props);
      Children.forEach(node.props.children, visit);
    }
    visit(tree);
    return matches;
  }
  render();
  return { render, controls };
}

const compat = {
  id: "openai-compat", mode: "input", label: "OpenAI 兼容提供商", models: [],
  keyName: "OPENAI_COMPAT_API_KEY", keyConfigured: true, requiresKey: true,
  customEndpoint: true, baseUrlName: "OPENAI_COMPAT_BASE_URL",
};
const other = { id: "local-codex", mode: "select", available: true, models: [{ id: "text" }] };
const vision = { provider: compat.id, model: "local-model" };
const text = { provider: other.id, model: "text" };
const baseUrls = [{ name: compat.baseUrlName, value: "http://localhost:8000/v1", defaultValue: "" }];
function routing(defaultRoute = vision, correction = { provider: "", model: "" }) {
  return { providers: [compat, other], defaultRoute, taskRoutes: [{ id: "correction", label: "纠错与翻译", route: correction }] };
}

function card(t, overrides = {}) {
  const saves = [];
  const { render, controls } = mount(t, LlmConfigurationCard, {
    modelRouting: routing(), baseUrls, keys: [{ name: compat.keyName, configured: true, masked: [] }],
    drafts: {}, busy: false, setDrafts: () => assert.fail("布尔值不能写入密钥草稿"),
    onSave: async (updates) => { saves.push(updates); }, ...overrides,
  });
  const toggle = () => controls((p) => p.role === "switch")[0];
  const button = (name) => controls((p) => p.children === name).at(-1);
  return {
    render, saves, toggle, button,
    change: (checked) => flushSync(() => toggle().onChange({ target: { checked } })),
    click: (name) => flushSync(() => button(name).onClick()),
  };
}

test("旧快照默认关闭，单独开启可保存，失败保留草稿，成功后以新快照回显", (t) => {
  const ui = card(t);
  assert.equal(ui.toggle().checked, false);
  assert.equal(ui.button("保存").disabled, true);
  ui.change(true);
  assert.equal(ui.button("保存").disabled, false);
  ui.click("保存");
  ui.render({ busy: true });
  assert.equal(ui.toggle().disabled, true);
  ui.render({ busy: false, message: "保存失败", openaiCompatSupportsVideo: false });
  assert.equal(ui.toggle().checked, true);
  assert.equal(ui.button("保存").disabled, false);
  ui.click("保存");
  assert.deepEqual(ui.saves, [{ openaiCompatSupportsVideo: true }, { openaiCompatSupportsVideo: true }]);
  ui.render({ message: "", openaiCompatSupportsVideo: true });
  assert.equal(ui.toggle().checked, true);
  assert.equal(ui.button("保存").disabled, true);
  ui.render({ openaiCompatSupportsVideo: false });
  assert.equal(ui.toggle().checked, false);
});

test("重新打开回显已保存意愿，远端地址也可单独撤销，反复切换回原值无需保存", (t) => {
  const ui = card(t, {
    openaiCompatSupportsVideo: true,
    baseUrls: [{ ...baseUrls[0], value: "https://remote.invalid/v1" }],
  });
  assert.equal(ui.toggle().checked, true);
  ui.change(false);
  ui.change(true);
  assert.equal(ui.button("保存").disabled, true);
  ui.change(false);
  assert.equal(ui.button("保存").disabled, false);
  ui.click("保存");
  assert.deepEqual(ui.saves, [{ openaiCompatSupportsVideo: false }]);
});

test("切换提供商时只随当前全局配置保存显式授权，不把开关混入文本草稿", (t) => {
  const drafts = Object.freeze({
    LLM_DEFAULT_PROVIDER: compat.id,
    LLM_DEFAULT_MODEL: "  local-model  ",
    OPENAI_COMPAT_BASE_URL: "  http://127.0.0.1:8080/v1/  ",
  });
  const ui = card(t, { modelRouting: routing(text), drafts });
  ui.change(true);
  ui.click("保存");
  assert.deepEqual(ui.saves, [{
    LLM_DEFAULT_PROVIDER: compat.id,
    LLM_DEFAULT_MODEL: vision.model,
    OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:8080/v1",
    openaiCompatSupportsVideo: true,
  }]);
  ui.render({ drafts: { LLM_DEFAULT_PROVIDER: other.id, LLM_DEFAULT_MODEL: text.model } });
  assert.equal(ui.toggle(), undefined);
  ui.click("保存");
  assert.equal(Object.hasOwn(ui.saves[1], "openaiCompatSupportsVideo"), false);
});

test("仅为选中的兼容提供商显示开关，弹窗保存与全局草稿相互隔离", (t) => {
  const ui = card(t, { modelRouting: routing(text) });
  assert.equal(ui.toggle(), undefined);
  ui.click("其他配置");
  assert.equal(ui.toggle(), undefined);
  ui.render({ modelRouting: routing(text, vision), drafts: { LLM_DEFAULT_MODEL: "other-model" } });
  ui.change(true);
  ui.click("保存");
  assert.deepEqual(ui.saves, [{ openaiCompatSupportsVideo: true }]);

  const global = card(t, { drafts: { LLM_ROUTE_CORRECTION_MODEL: "new-model" } });
  global.change(true);
  global.click("其他配置");
  global.click("保存");
  assert.deepEqual(global.saves, [{ LLM_ROUTE_CORRECTION_MODEL: "new-model" }]);
});

test("设置页和首次配置页都把保存的开关交给卡片，并原样转发撤销操作", (t) => {
  // 引导页会轮询代理状态，测试不启动计时器。
  const original = globalThis.window;
  globalThis.window = { ...original, setInterval() {}, clearInterval() {} };
  const settings = {
    modelRouting: routing(), keys: [{ name: compat.keyName, configured: true, masked: [] }],
    baseUrls, openaiCompatSupportsVideo: true,
  };
  for (const Page of [SettingsPage, OnboardingPage]) {
    const saves = [];
    const { controls } = mount(t, Page, {
      settings, drafts: {}, message: "", keysMessage: "", runtime: {}, engines: [], transcriptionEngine: "finesub",
      sidecar: { running: true },
      provision: { job: { state: "running" }, media_supported: true, media_ready: true, runtime_supported: true, runtime: { state: "ready" } },
      onSaveKey: async (updates) => { saves.push(updates); },
    });
    if (Page === OnboardingPage) {
      flushSync(() => controls((p) => p.children === "后台继续下载，下一步 →")[0].onClick());
    }
    const [props] = controls((p) => p.modelRouting === settings.modelRouting);
    const ui = card(t, props);
    assert.equal(ui.toggle().checked, true);
    ui.change(false);
    ui.click("保存");
    assert.deepEqual(saves, [{ openaiCompatSupportsVideo: false }]);
  }
  // 应先卸载组件，让引导页的 effect 清理轮询。
  t.after(() => { globalThis.window = original; });
});

test("设置桥接只修剪文本，保留开关的布尔类型和重置值", async (t) => {
  t.mock.method(Call, "ByID", async (_id, updates) => updates);
  for (const enabled of [true, false, null]) {
    const payload = await fineSubSettings.saveKeys({ openaiCompatSupportsVideo: enabled, LLM_DEFAULT_MODEL: "  local-model  " });
    assert.deepEqual(payload, { openaiCompatSupportsVideo: enabled, LLM_DEFAULT_MODEL: "local-model" });
  }
});

test("任务设置根据已保存开关和地址更新纠错参考，纯音频素材不能选视频", (t) => {
  const settings = { modelRouting: routing(text, vision), baseUrls, llmReady: true };
  const entry = { title: "示例", duration: 30, audioOnly: false };
  const { render, controls } = mount(t, TranscriptionDialog, {
    entry, transcriptionEngine: "finesub", settings, localReady: true,
    localCapabilities: { devices: [], features: { video_multimodal: true } },
  });
  const media = () => controls((p) => p.options?.some((option) => option.value === "video"))[0];
  const option = (value) => media().options.find((item) => item.value === value);
  assert.equal(option("video").disabled, true);
  assert.match(option("video").hint, /本机回环地址/);
  const enabled = { ...settings, openaiCompatSupportsVideo: true };
  render({ settings: enabled });
  assert.equal(option("video").disabled, false);
  assert.match(option("video").label, /仅参考画面，不含音频/);
  assert.match(option("video").hint, /0\.25 fps.*12 帧/);
  assert.equal(option("audio").disabled, true);
  flushSync(() => media().onChange("video"));
  assert.equal(media().value, "video");
  render({ entry: { ...entry, audioOnly: true } });
  assert.equal(option("video").disabled, true);
  assert.match(option("video").hint, /纯音频/);
  render({ entry, settings: { ...enabled, baseUrls: [{ ...baseUrls[0], value: "http://localhost.invalid" }] } });
  assert.equal(option("video").disabled, true);
  assert.match(option("video").hint, /本机回环地址/);
});

test("本机视觉纠错的混合批次只给视频项保留画面，音频项退回文本", (t) => {
  const entries = [{ id: "video", audioOnly: false }, { id: "audio", audioOnly: true }];
  let items;
  const { controls } = mount(t, TranscriptionDialog, {
    entry: entries[0], batch: { visible: true, entries, onEnqueue: (queued) => { items = queued; } },
    localCapabilities: { devices: [], features: { video_multimodal: true } },
    settings: { modelRouting: routing(), baseUrls, openaiCompatSupportsVideo: true, llmReady: true },
    transcriptionEngine: "finesub", localReady: true,
  });
  const [media] = controls((p) => p.options?.some((item) => item.value === "video"));
  flushSync(() => media.onChange("video"));
  controls((p) => p.children === "开始处理（2 个）")[0].onClick();
  assert.deepEqual(items.map(({ request }) => request.correction.media), ["video", "text"]);
});
