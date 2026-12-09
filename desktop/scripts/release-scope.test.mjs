import assert from "node:assert/strict";
import test from "node:test";
import { classify } from "./release-scope.mjs";

test("renderer and sidecar changes are hot", () => {
  const result = classify([
    "desktop/frontend/src/pages/AboutPage.tsx",
    "desktop/frontend/public/fonts/a.woff2",
    "desktop/frontend/editor.html",
    "desktop/frontend/package-lock.json",
    "src/nonoka_x/sidecar.py",
    "scripts/run_local_sidecar.py",
    "engines/finesub-correct/adapter/run.py",
    "engines/flowocr/src/flowocr/ocr.py",
  ]);
  assert.equal(result.hot.length, 8);
  assert.ok(result.eligible);
});

test("tests, docs and release tooling are ignored", () => {
  const result = classify([
    "src/nonoka_x/sidecar.py",
    "CHANGELOG.md",
    "README.md",
    "docs/x.md",
    "desktop/docs/UPDATE.md",
    "tests/test_sidecar.py",
    "desktop/frontend/test/a.test.ts",
    "desktop/frontend/src/app/App.test.tsx",
    "desktop/internal/app/run_test.go",
    "desktop/scripts/release-update.ps1",
    ".github/workflows/release.yml",
    "scripts/build_layers.py",
    "engines/finesub-correct/QUALITY_LOCK.json",
  ]);
  assert.deepEqual(result.hot, ["src/nonoka_x/sidecar.py"]);
  assert.equal(result.ignore.length, 12);
  assert.ok(result.eligible);
});

test("Go, bindings and dependencies force a full build", () => {
  for (const file of [
    "desktop/internal/app/run.go",
    "desktop/main.go",
    "desktop/go.sum",
    "desktop/build/config.yml",
    "desktop/Taskfile.yml",
    "desktop/frontend/bindings/github.com/Ricori/nonoka-x/desktop/internal/selfupdate/service.ts",
    "desktop/internal/plugins/system/batch/index.html",
    "pyproject.toml",
    "bootstrap-requirements.py312.txt",
    "scripts/screen-text-requirements.txt",
    "src/nonoka_x/resources/layers.json",
    "src/nonoka_x/resources/runtime-manifest.windows-x64.json",
  ]) {
    const result = classify(["desktop/frontend/src/main.tsx", file]);
    assert.deepEqual(result.hard, [file], file);
    assert.equal(result.eligible, false, file);
  }
});

test("unknown paths need a manual decision", () => {
  const result = classify(["src/nonoka_x/sidecar.py", "engines/finesub-correct/PACKAGE.json", "something/new.txt"]);
  assert.deepEqual(result.soft, ["engines/finesub-correct/PACKAGE.json", "something/new.txt"]);
  assert.equal(result.eligible, false);
});

test("nothing shipped changed is not eligible", () => {
  const result = classify(["CHANGELOG.md", "docs/a.md"]);
  assert.equal(result.eligible, false);
  assert.equal(result.hot.length, 0);
});

test("windows separators are normalised", () => {
  assert.deepEqual(classify(["desktop\\frontend\\src\\main.tsx"]).hot, ["desktop/frontend/src/main.tsx"]);
});
