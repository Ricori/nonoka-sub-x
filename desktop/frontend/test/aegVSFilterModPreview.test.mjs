import assert from "node:assert/strict";
import test from "node:test";

function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

function restoreGlobal(name, descriptor) {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete globalThis[name];
}

async function withAegSubtitleMocks(overrides, callback) {
  const { aegSubtitles } = await import("../src/aeg-editor/lib/aegSubtitles.ts");
  const previous = new Map(Object.keys(overrides).map(name => [name, aegSubtitles[name]]));
  Object.assign(aegSubtitles, overrides);
  try { return await callback(aegSubtitles); }
  finally { for (const [name, value] of previous) aegSubtitles[name] = value; }
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.ok(predicate(), "timed out waiting for the fixed renderer queue");
}

function mockCanvas(drawn) {
  return {
    width: 0,
    height: 0,
    getContext() {
      return {
        clearRect() {},
        drawImage(image) { drawn.push(image.src); },
      };
    },
  };
}

test("fixed Aeg renderer selection is limited to Windows WebView2", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    setGlobal("window", { chrome: { webview: {} } });
    setGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
    const { usesAegVSFilterModPreview } = await import("../src/aeg-editor/lib/vsfilterModPreview.ts");
    assert.equal(usesAegVSFilterModPreview(), true);

    setGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" });
    assert.equal(usesAegVSFilterModPreview(), false);

    setGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
    setGlobal("window", {});
    assert.equal(usesAegVSFilterModPreview(), false);
  } finally {
    restoreGlobal("window", previousWindow);
    restoreGlobal("navigator", previousNavigator);
  }
});

test("Aeg BGRX byte adapter uses Wails base64 for the same frame bytes", async () => {
  const { decodeRendererFrameBytes, encodeRendererFrameBytes } = await import("../src/aeg-editor/lib/aegSubtitles.ts");
  const frame = new Uint8Array([0, 1, 127, 128, 254, 255]);

  assert.equal(encodeRendererFrameBytes(frame), "AAF/gP7/");
  assert.deepEqual(decodeRendererFrameBytes("AAF/gP7/"), frame);
  assert.deepEqual(decodeRendererFrameBytes(null), new Uint8Array());
});

test("fixed renderer presents completed playback frames and keeps only the latest pending frame", async () => {
  const previousImage = Object.getOwnPropertyDescriptor(globalThis, "Image");
  const drawn = [];
  const requests = [];
  class MockImage {
    async decode() {}
  }
  setGlobal("Image", MockImage);
  try {
    await withAegSubtitleMocks({
      openRenderer: async () => "session",
      setTrack: async () => undefined,
      closeRenderer: async () => undefined,
      renderOverlay: async (_id, _width, _height, seconds) => new Promise(resolve => {
        requests.push({ seconds, resolve });
      }),
    }, async () => {
      const { createAegVSFilterModPreview } = await import("../src/aeg-editor/lib/vsfilterModPreview.ts");
      const preview = await createAegVSFilterModPreview(mockCanvas(drawn), "initial");
      const first = preview.render(1, 640, 360);
      await waitFor(() => requests.length === 1);
      const latest = preview.render(2, 640, 360);
      requests[0].resolve("overlay-1");
      await waitFor(() => drawn.length === 1 && requests.length === 2);
      requests[1].resolve("overlay-2");
      await Promise.all([first, latest]);
      assert.deepEqual(drawn, ["overlay-1", "overlay-2"]);
      await preview.destroy();
    });
  } finally {
    restoreGlobal("Image", previousImage);
  }
});

test("fixed renderer drops an in-flight frame when a seek replaces it", async () => {
  const previousImage = Object.getOwnPropertyDescriptor(globalThis, "Image");
  const drawn = [];
  const requests = [];
  class MockImage {
    async decode() {}
  }
  setGlobal("Image", MockImage);
  try {
    await withAegSubtitleMocks({
      openRenderer: async () => "session",
      setTrack: async () => undefined,
      closeRenderer: async () => undefined,
      renderOverlay: async (_id, _width, _height, seconds) => new Promise(resolve => {
        requests.push({ seconds, resolve });
      }),
    }, async () => {
      const { createAegVSFilterModPreview } = await import("../src/aeg-editor/lib/vsfilterModPreview.ts");
      const preview = await createAegVSFilterModPreview(mockCanvas(drawn), "initial");
      const stale = preview.render(1, 640, 360);
      await waitFor(() => requests.length === 1);
      const sought = preview.render(8, 640, 360, true);
      requests[0].resolve("stale-overlay");
      await waitFor(() => requests.length === 2);
      assert.deepEqual(drawn, []);
      requests[1].resolve("sought-overlay");
      await Promise.all([stale, sought]);
      assert.deepEqual(drawn, ["sought-overlay"]);
      await preview.destroy();
    });
  } finally {
    restoreGlobal("Image", previousImage);
  }
});

test("fixed renderer applies an A to B to A track update in order", async () => {
  const calls = [];
  let releaseB;
  await withAegSubtitleMocks({
    openRenderer: async () => "session",
    setTrack: async (_id, ass) => {
      calls.push(ass);
      if (ass === "B") await new Promise(resolve => { releaseB = resolve; });
    },
    closeRenderer: async () => undefined,
  }, async () => {
    const { createAegVSFilterModPreview } = await import("../src/aeg-editor/lib/vsfilterModPreview.ts");
    const preview = await createAegVSFilterModPreview(mockCanvas([]), "A");
    const updateB = preview.setTrack("B");
    await waitFor(() => calls.includes("B"));
    const undoToA = preview.setTrack("A");
    releaseB();
    await Promise.all([updateB, undoToA]);
    assert.deepEqual(calls, ["B", "A"]);
    await preview.destroy();
  });
});

test("fixed renderer shares a failed same-track update with duplicate callers", async () => {
  const calls = [];
  let rejectB;
  await withAegSubtitleMocks({
    openRenderer: async () => "session",
    setTrack: async (_id, ass) => {
      calls.push(ass);
      if (ass === "B" && calls.filter(call => call === "B").length === 1) {
        await new Promise((_resolve, reject) => { rejectB = reject; });
      }
    },
    closeRenderer: async () => undefined,
  }, async () => {
    const { createAegVSFilterModPreview } = await import("../src/aeg-editor/lib/vsfilterModPreview.ts");
    const preview = await createAegVSFilterModPreview(mockCanvas([]), "A");
    const first = preview.setTrack("B").then(() => null, error => error);
    await waitFor(() => calls.length === 1);
    const duplicate = preview.setTrack("B").then(() => null, error => error);
    rejectB(new Error("renderer rejected track B"));
    const [firstError, duplicateError] = await Promise.all([first, duplicate]);
    assert.equal(firstError?.message, "renderer rejected track B");
    assert.equal(duplicateError?.message, "renderer rejected track B");
    assert.deepEqual(calls, ["B"]);

    await preview.setTrack("A");
    assert.deepEqual(calls, ["B"]);
    await preview.setTrack("B");
    assert.deepEqual(calls, ["B", "B"]);
    await preview.destroy();
  });
});
