import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const pluginHtml = readFileSync(new URL("../../examples/plugins/subtitle-studio/ui/index.html", import.meta.url), "utf8");
const pluginScripts = [...pluginHtml.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map(match => match[1]);
assert.ok(pluginScripts.length >= 2, "subtitle-studio's actual page script is available");

async function runSubtitleStudio(documentValue) {
  const handlers = new Map();
  const elements = new Map();
  const requests = [];
  let receiveMessage;
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, {
      id, value: "", textContent: "", className: "", disabled: false, hidden: false,
      addEventListener(type, handler) { handlers.set(`${id}:${type}`, handler); },
      replaceChildren(...children) { this.children = children; },
      append(...children) { this.children = [...(this.children ?? []), ...children]; },
    });
    return elements.get(id);
  };
  const windowValue = {
    addEventListener(type, handler) { if (type === "message") receiveMessage = handler; },
    nonoka: {
      post(method, params, id) {
        requests.push({ method, params: structuredClone(params) });
        let result = null;
        if (method === "media.list") result = [{ id: documentValue.document_id, title: documentValue.title, available: true, documentAvailable: true }];
        if (method === "document.read") {
          assert.equal(params.mediaId, documentValue.document_id);
          result = structuredClone(documentValue);
        }
        if (method === "document.save") {
          result = { ...documentValue, ...params.document, rev: documentValue.rev + 1 };
        }
        queueMicrotask(() => receiveMessage({ data: { source: "nonoka-host", method: "rpc.result", id, result } }));
      },
    },
  };
  const documentStub = {
    querySelector(selector) { return getElement(selector.slice(1)); },
    body: { classList: { toggle() {} } },
    documentElement: { style: {} },
  };
  const context = vm.createContext({
    window: windowValue,
    document: documentStub,
    Option: class Option { constructor(label, value) { this.label = label; this.value = value; } },
    setTimeout, clearTimeout, console, URL, Blob, fetch,
  });
  vm.runInContext(pluginScripts[1], context, { filename: "subtitle-studio/ui/index.html" });
  await new Promise(resolve => setImmediate(resolve));
  getElement("media").value = documentValue.document_id;
  await handlers.get("load:click")();
  getElement("find").value = "最後の字幕";
  getElement("replace").value = "插件保存验收";
  await handlers.get("apply:click")();
  return {
    summary: getElement("summary").textContent,
    status: getElement("status").textContent,
    requests,
  };
}

test("subtitle-studio preserves the revision and submits native rows only after a match", async () => {
  const document = {
    document_id: "media-1",
    rev: 3,
    title: "Native draft",
    subtitles: [],
    tracks: [],
  };
  const empty = await runSubtitleStudio(document);
  assert.equal(empty.summary, "rev 3 · 默认轨 0 句 · 自定义轨 0 句 · 未翻译 0 句");
  assert.equal(empty.status, "没有命中任何句子，没有写入。");
  assert.equal(empty.requests.some(request => request.method === "document.save"), false);

  const segment = { id: "segment-1", t0: 3, t1: 4, ja: "最後の字幕", zh: "最后一句" };
  const track = { id: "track-1", name: "Dialogue", segs: [segment] };
  const edited = await runSubtitleStudio({ ...document, tracks: [track] });
  assert.equal(edited.status, "已替换 1 处并保存，新的 rev 是 4。");
  const saves = edited.requests.filter(request => request.method === "document.save");
  assert.equal(saves.length, 1);
  assert.equal(saves[0].params.mediaId, document.document_id);
  assert.equal(saves[0].params.document.rev, document.rev);
  assert.deepEqual(saves[0].params.document.tracks, [
    { ...track, segs: [{ ...segment, ja: "插件保存验收" }] },
  ]);
});
