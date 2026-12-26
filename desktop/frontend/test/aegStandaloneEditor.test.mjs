import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const frontendRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceRoot = path.join(frontendRoot, "src");
const aegEntry = path.join(frontendRoot, "src", "aeg-editor", "index.tsx");
const editorEntry = path.join(frontendRoot, "src", "editor", "index.tsx");

async function resolveSourceTarget(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier.split("?", 1)[0]);
  const candidates = path.extname(base) ? [base] : [
    `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`, `${base}.css`,
    path.join(base, "index.ts"), path.join(base, "index.tsx"), path.join(base, "index.js"),
  ];
  for (const candidate of candidates) {
    try { await readFile(candidate); return candidate; } catch { /* Try the next source extension. */ }
  }
  return null;
}

function importsOf(source, fileName) {
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const imports = [];
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier && ts.isStringLiteral(specifier)) imports.push(specifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
      imports.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return imports;
}

function staticImportsOf(source, fileName) {
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  return tree.statements.flatMap(node => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return [];
    return [node.moduleSpecifier.text];
  });
}

async function staticSourceGraph(entry) {
  const pending = [entry];
  const visited = new Set();
  while (pending.length) {
    const fileName = pending.pop();
    if (visited.has(fileName)) continue;
    visited.add(fileName);
    const source = await readFile(fileName, "utf8");
    for (const specifier of staticImportsOf(source, fileName)) {
      if (!specifier.startsWith(".")) continue;
      const resolved = await resolveSourceTarget(fileName, specifier);
      if (resolved) pending.push(resolved);
    }
  }
  return visited;
}

test("Aeg production import graph has no NNK editor implementation dependency", async () => {
  const pending = [aegEntry];
  const visited = new Set();
  const leaked = [];

  while (pending.length) {
    const fileName = pending.pop();
    if (visited.has(fileName)) continue;
    visited.add(fileName);
    const source = await readFile(fileName, "utf8");
    for (const specifier of importsOf(source, fileName)) {
      if (!specifier.startsWith(".")) continue;
      const cleanSpecifier = specifier.split("?", 1)[0];
      const target = path.resolve(path.dirname(fileName), cleanSpecifier);
      if (/[/\\]src[/\\]editor[/\\]/i.test(target)) leaked.push({ from: fileName, target });
      const relativeToSource = path.relative(sourceRoot, target);
      if (relativeToSource === ".." || relativeToSource.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToSource)) continue;
      const resolved = await resolveSourceTarget(fileName, cleanSpecifier);
      if (resolved) pending.push(resolved);
    }
  }

  assert.deepEqual(leaked, [], `Aeg imported NNK editor implementation: ${JSON.stringify(leaked, null, 2)}`);
});

test("the production editor route defers NNK modules until NNK is selected", async () => {
  const source = await readFile(editorEntry, "utf8");
  const workbench = await readFile(new URL("../src/app/App.tsx", import.meta.url), "utf8");
  const graph = await staticSourceGraph(editorEntry);
  assert.equal(graph.has(path.join(sourceRoot, "editor", "Editor.tsx")), false);
  assert.equal(graph.has(path.join(sourceRoot, "editor", "App.tsx")), false);
  assert(staticImportsOf(source, editorEntry).every(specifier => specifier !== "./Editor.tsx"));
  assert(importsOf(source, editorEntry).includes("./Editor.tsx"));
  assert.match(source, /const NnkEditor = lazy/);
  assert.match(source, /await import\("\.\/Editor\.tsx"\)/);
  assert.match(source, /const AegEditorWindow = lazy/);
  assert.doesNotMatch(source, /readEditorModeForNextOpen|consumeEditorModeForNextOpen/,
    "editor mode comes from the saved Workbench preference without a one-time import route");
  assert.match(source, /window\.location\.hash === "#backup" \|\| preferences\.editorMode === "aeg" \? "aeg" : "nnk"/,
    "normal opens follow the saved Workbench preference; backup recovery opens in Aeg");
  assert.doesNotMatch(source, /readSelectedDocumentID/,
    "a legacy version choice must not change which draft either editor opens");
  assert.match(source, /initialDocumentID=\{media\.id\}/,
    "Aeg and NNK both open the media's single current document");
  assert.match(source, /editorMode === "aeg"\s*\?[\s\S]*?<AegEditorWindow[\s\S]*?:[\s\S]*?<NnkEditor/);
  assert.doesNotMatch(workbench, /prepareNnkOpen|NnkEligibilityDialog|nnkOpenPrompt/,
    "the Workbench opens the selected draft directly through the saved editor preference");
});

test("Aeg layout rules are loaded from the private root stylesheet", async () => {
  const [entry, nnkEntry, aegStyles, sharedStyles] = await Promise.all([
    readFile(aegEntry, "utf8"),
    readFile(new URL("../src/editor/Editor.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/aeg-editor/Editor.css", import.meta.url), "utf8"),
    readFile(new URL("../src/ui/editor-window.css", import.meta.url), "utf8"),
  ]);
  assert.match(entry, /import "\.\.\/ui\/editor-window\.css";/);
  assert.match(entry, /import "\.\/Editor\.css";/);
  assert.match(nnkEntry, /import "\.\/Editor\.css";/);
  assert.match(aegStyles, /\.professional-editor \.app\.editor-mode-aeg\s*\{[^}]*display:\s*grid/s);
  assert.doesNotMatch(aegStyles, /editor-mode-nnk|\.professional-editor \.main\b|\.professional-editor \.timeline\b/);
  assert.doesNotMatch(sharedStyles, /^\s*\.professional-editor \.(?:app|main|timeline)\b/m,
    "editor root grid layout must live in the NNK and Aeg private stylesheets");
  assert.doesNotMatch(sharedStyles, /\.professional-editor \.vsplit\b|\.professional-editor \.hsplit\b/,
    "NNK-only resize handles must not be loaded as shared layout");
  assert.doesNotMatch(sharedStyles, /\.aeg-|editor-mode-aeg/);
});
