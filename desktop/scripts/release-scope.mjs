// Decides whether the changes since a release can ship as a hot patch (renderer
// and Python sidecar only) or need a full build. See docs/UPDATE.md.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Paths are repository-relative with forward slashes. Order matters: the first match wins.
const RULES = [
  // Not shipped to users at all.
  ["ignore", /(^|\/)[^/]+_test\.go$/],
  ["ignore", /\.test\.[cm]?[jt]sx?$/],
  ["ignore", /^(docs|tests|test_data)\//],
  ["ignore", /^desktop\/(docs|scripts|examples)\//],
  ["ignore", /^desktop\/frontend\/(test|dist)\//],
  ["ignore", /^\.github\//],
  ["ignore", /^(\.gitignore|\.gitattributes|LICENSE)$/],
  ["ignore", /^engines\/[^/]+\/(QUALITY_LOCK\.json|LOCAL_CHANGES\.md|run\/|tests\/)/],

  // Go, generated bindings, build config and dependencies: only a full build carries these.
  ["hard", /^desktop\/(internal\/|main\.go$|go\.(mod|sum)$|build\/|Taskfile\.yml$)/],
  ["hard", /^desktop\/frontend\/bindings\//],
  ["hard", /^(pyproject\.toml|bootstrap-requirements[^/]*\.txt)$/],
  ["hard", /^scripts\/[^/]*requirements[^/]*\.txt$/],
  ["hard", /^src\/nonoka_x\/resources\/(layers\.json|runtime-manifest[^/]*\.json)$/],

  // What a hot patch carries.
  ["hot", /^desktop\/frontend\/(src|public)\//],
  ["hot", /^desktop\/frontend\/([^/]+\.html|vite\.config\.ts|tsconfig\.json|package(-lock)?\.json)$/],
  ["hot", /^src\/nonoka_x\//],
  ["hot", /^scripts\/run_local_sidecar\.py$/],
  ["hot", /^engines\/[^/]+\/(adapter|src)\//],

  // Remaining docs and build helpers.
  ["ignore", /^(?!engines\/).*\.md$/],
  ["ignore", /^scripts\//],
];

/** Sorts changed paths into hot / hard / soft / ignore. */
export function classify(paths) {
  const result = { hot: [], hard: [], soft: [], ignore: [] };
  for (const raw of paths) {
    const file = raw.trim().replaceAll("\\", "/");
    if (!file) continue;
    const rule = RULES.find(([, pattern]) => pattern.test(file));
    result[rule ? rule[0] : "soft"].push(file);
  }
  // Eligible when something hot changed and nothing forces a full build.
  result.eligible = result.hot.length > 0 && result.hard.length === 0 && result.soft.length === 0;
  return result;
}

/** Paths changed between base and head, plus uncommitted changes when head is the working tree. */
export function changedPaths(repo, base, head = "") {
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  const range = head ? [base, head] : [base];
  // --no-renames lists both sides of a move, so a file leaving a hard path still counts.
  const files = git("diff", "--name-only", "--no-renames", ...range, "--").split(/\r?\n/);
  if (!head) files.push(...git("ls-files", "--others", "--exclude-standard").split(/\r?\n/));
  return [...new Set(files.filter(Boolean))];
}

function readArgument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? "" : process.argv[index + 1] || "";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const base = readArgument("--base");
  if (!base) throw new Error("Usage: node scripts/release-scope.mjs --base v<version> [--head <ref>] [--check [--allow-soft]]");
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const result = classify(changedPaths(repo, base, readArgument("--head")));
  console.log(JSON.stringify(result, null, 2));
  // --check: exit non-zero unless a hot patch is allowed (CI guard).
  if (process.argv.includes("--check")) {
    const allowSoft = process.argv.includes("--allow-soft");
    const ok = result.hot.length > 0 && result.hard.length === 0 && (allowSoft || result.soft.length === 0);
    if (!ok) process.exit(1);
  }
}
