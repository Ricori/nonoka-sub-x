// Publishes a hot patch: the per-platform archives in --dir, then hot.json.
//   node scripts/publish-hotfix.mjs --dir bin/hotfix/<base>-<patch> --base <x.y.z> --patch <n>
// Archives are named nonoka-hot-<base>-<patch>-<platform>.zip (as hotfix.yml builds them).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IMMUTABLE, NO_CACHE, openBucket, readArgument } from "./r2.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PLATFORMS = ["windows", "darwin"];

const directory = path.resolve(root, readArgument("--dir"));
const base = readArgument("--base");
const patch = Number(readArgument("--patch"));
if (!readArgument("--dir") || !/^\d+\.\d+\.\d+$/.test(base) || !Number.isInteger(patch) || patch < 1) {
  throw new Error("Usage: node scripts/publish-hotfix.mjs --dir <dir> --base <x.y.z> --patch <n>");
}

const stem = `nonoka-hot-${base}-${patch}-`;
const artifacts = [];
for (const name of readdirSync(directory).sort()) {
  const match = new RegExp(`^${stem.replaceAll(".", "\\.")}(${PLATFORMS.join("|")})(-[0-9a-f]{8})?\\.zip$`).exec(name);
  if (!match) continue;
  const body = readFileSync(path.join(directory, name));
  const sha256 = createHash("sha256").update(body).digest("hex");
  // The CDN caches archives for a year: a hash in the name keeps a rebuild from hitting a stale copy.
  const url = `${stem}${match[1]}-${sha256.slice(0, 8)}.zip`;
  if (url !== name) renameSync(path.join(directory, name), path.join(directory, url));
  artifacts.push({ platform: match[1], url, sha256, size: body.length, body });
}
if (artifacts.length === 0) throw new Error(`No ${stem}<platform>.zip in ${directory}`);

const r2 = openBucket();
const remote = await r2.readJSON("hot.json");
if (remote?.base === base && remote?.patch > patch) {
  throw new Error(`hot.json already has patch ${remote.patch} for ${base}`);
}
// Publishing one platform keeps the other's archive from the same patch.
const merged = new Map();
if (remote?.base === base && remote?.patch === patch) {
  for (const artifact of remote.artifacts || []) merged.set(artifact.platform, artifact);
}
for (const { platform, url, sha256, size } of artifacts) merged.set(platform, { platform, url, sha256, size });
const manifest = { schema: 1, base, patch, artifacts: [...merged.values()] };

for (const artifact of artifacts) {
  process.stdout.write(`Uploading ${r2.prefix}${artifact.url} (${(artifact.size / 1024 ** 2).toFixed(1)} MB)... `);
  await r2.put(artifact.url, artifact.body, "application/zip", IMMUTABLE);
  console.log("done");
}
const body = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
await r2.put("hot.json", body, "application/json", NO_CACHE);
writeFileSync(path.join(directory, "hot.json"), body);
console.log(`Published hot patch ${base} #${patch} to r2://${r2.bucket}/${r2.prefix}`);
