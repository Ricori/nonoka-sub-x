import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("the selected editor opens as an independent root without an in-window mode switch", async () => {
  const [entry, nnkApp, nnkEditor, aegRoot, nnkTopBar, aegTopBar] = await Promise.all([
    readFile(new URL("../src/editor/index.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/editor/App.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/editor/Editor.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/aeg-editor/index.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/editor/components/TopBar.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/aeg-editor/components/AegTopBar.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(entry, /const AegEditorWindow = lazy/);
  assert.match(entry, /const NnkEditor = lazy/);
  assert.match(entry, /editorMode === "aeg"\s*\?[\s\S]*?<AegEditorWindow \{\.\.\.sharedProps\}/);
  assert.match(entry, /:\s*<Suspense[\s\S]*?<NnkEditor \{\.\.\.sharedProps\}/);
  assert.match(nnkApp, /useDesktopEvents\(\)/);
  assert.match(nnkApp, /runBootSequence/);
  assert.doesNotMatch(nnkEditor, /\.\.\/aeg-editor\//,
    "the NNK root must not load Aeg components or stores");
  assert.doesNotMatch(aegRoot, /\.\.\/editor\//,
    "the Aeg root must not load NNK components or stores");
  assert.match(aegRoot, /runAegBootSequence/);
  for (const source of [aegTopBar, nnkTopBar]) {
    assert.doesNotMatch(source, /modeMenuItems|switchEditorMode|btn-editor-mode/);
    assert.doesNotMatch(source, /切换到 (?:Aeg|NNK) 编辑模式/);
  }
});

test("NNK native close and Workbench editor selection keep their current save flow", async () => {
  const [events, session, app, taskLaunch, aegRoot] = await Promise.all([
    readFile(new URL("../src/editor/hooks/useDesktopEvents.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/editor/session.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/App.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/startTranscriptionTask.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/aeg-editor/index.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(events, /Events\.On\("editor:request-close"[\s\S]*?requestClose\(\)/,
    "the native close request must enter the NNK close flow");
  assert.doesNotMatch(events, /editor:flush-request|editor:flush-result/,
    "the retired cross-window flush bridge must have no NNK subscription");
  assert.doesNotMatch(aegRoot, /editor:flush-request|editor:flush-result/,
    "the retired cross-window flush bridge must have no Aeg subscription");
  assert.match(session, /Events\.Emit\("editor:closed", getVid\(\)\)/,
    "the home window clears its active editor after the close flow completes");

  assert.match(app, /Events\.On\("editor:ready"[\s\S]*?activeEditorMediaID\.current/,
    "the home window tracks the media that owns the current independent editor");
  assert.match(app, /Events\.On\("editor:closed"[\s\S]*?activeEditorMediaID\.current/,
    "closing the editor clears the matching active media");
  const editorOpenQueue = app.slice(app.indexOf("const editorOpenQueue ="), app.indexOf("const openEditorForMedia ="));
  assert.match(editorOpenQueue,
    /const preferences = await desktopPreferences\.get\(\)[\s\S]*?const editorMode: EditorMode = preferences\.editorMode === "aeg" \? "aeg" : "nnk"[\s\S]*?openEditorWindowAndWaitForReady\(mediaID, editorMode\)/,
    "ordinary editor opening must use the saved Workbench preference");
  const directImport = app.slice(app.indexOf("const importAxis ="), app.indexOf("const confirmTranscription ="));
  assert.doesNotMatch(directImport, /openImportedAssInAeg|flushOpenEditor\(activeMediaID\)[\s\S]*?desktopWindows\.closeEditor\(\)/,
    "direct ASS import returns to the Workbench instead of creating a one-time Aeg route");
  const taskStart = app.slice(app.indexOf("const confirmTranscription ="), app.indexOf("const saveCacheLimit ="));
  assert.doesNotMatch(taskStart, /documents\.importAxis\(/,
    "starting an Aeg ASS task must not replace the current draft before the task succeeds");
  assert.match(taskStart, /startTranscriptionTask\(\s*taskProvider, task\.request, targetMedia\.id, task\.axis, reportStartFailure/,
    "the production transcription callback must use the tested sidecar-and-start boundary");
  assert.match(taskLaunch, /submittedEditorMode === "aeg"[\s\S]*?documents\.replacementTaskPolicy\(videoID, \{ preserveUserState: false \}\)[\s\S]*?documents\.setAxis\(videoID, axis, projectionPolicy\)[\s\S]*?startProviderTask\(/,
    "Aeg result replacement policy is captured before the provider starts");
  assert.match(directImport, /importWorkbenchAxis\(media, source, editorMode, opened\)/,
    "the import uses the workbench preference at confirmation");
});
