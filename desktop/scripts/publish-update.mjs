import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IMMUTABLE, NO_CACHE, openBucket, readArgument } from "./r2.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(scriptsDir);

function artifactKey(artifact) {
  return `${artifact.platform}/${artifact.arch}`;
}

function validateManifest(manifest) {
  if (manifest?.schemaVersion !== 1 || !/^\d+\.\d+\.\d+$/.test(manifest.version || "")) {
    throw new Error("Invalid Wails update manifest");
  }
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    throw new Error("Update manifest has no artifacts");
  }
  for (const artifact of manifest.artifacts) {
    if (!["windows", "darwin"].includes(artifact.platform)) {
      throw new Error(`Unsupported update platform: ${artifact.platform}`);
    }
    if (!artifact.url || path.basename(artifact.url) !== artifact.url || artifact.url.includes("\\")) {
      throw new Error(`Unsafe artifact URL: ${artifact.url}`);
    }
  }
}

function verifyArtifact(directory, artifact) {
  const file = path.join(directory, artifact.url);
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`Missing artifact: ${file}`);
  const algorithm = String(artifact.digestAlgo || "").toLowerCase();
  if (!["sha256", "sha512"].includes(algorithm)) throw new Error(`Unsupported digest: ${algorithm}`);
  const digest = createHash(algorithm).update(readFileSync(file)).digest("base64");
  if (digest !== artifact.digest) throw new Error(`Digest mismatch: ${artifact.url}`);
  return file;
}

function mergeSameVersion(local, remote) {
  if (!remote || remote.version !== local.version) return local;
  validateManifest(remote);
  const artifacts = new Map(remote.artifacts.map(artifact => [artifactKey(artifact), artifact]));
  for (const artifact of local.artifacts) artifacts.set(artifactKey(artifact), artifact);
  return { ...local, artifacts: [...artifacts.values()] };
}

function contentType(file) {
  if (file.endsWith(".zip")) return "application/zip";
  if (file.endsWith(".exe")) return "application/vnd.microsoft.portable-executable";
  return "application/octet-stream";
}

const directoryArg = readArgument("--dir");
if (!directoryArg) throw new Error("Usage: node scripts/publish-update.mjs --dir bin/update/<version>");
const directory = path.resolve(root, directoryArg);
const manifestPath = path.join(directory, "latest.json");
if (!existsSync(manifestPath)) throw new Error(`Missing manifest: ${manifestPath}`);

const r2 = openBucket();
const localManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
validateManifest(localManifest);
const localFiles = new Map(localManifest.artifacts.map(artifact => [artifactKey(artifact), verifyArtifact(directory, artifact)]));
const remoteManifest = await r2.readJSON("latest.json");
const publishedManifest = mergeSameVersion(localManifest, remoteManifest);

for (const artifact of localManifest.artifacts) {
  const file = localFiles.get(artifactKey(artifact));
  const size = statSync(file).size;
  process.stdout.write(`Uploading ${r2.prefix}${artifact.url} (${(size / 1024 ** 2).toFixed(1)} MB)... `);
  await r2.put(artifact.url, readFileSync(file), contentType(file), IMMUTABLE);
  console.log("done");
}

const manifestBody = Buffer.from(`${JSON.stringify(publishedManifest, null, 2)}\n`);
await r2.put("latest.json", manifestBody, "application/json", NO_CACHE);
writeFileSync(manifestPath, manifestBody);
console.log(`Published v${publishedManifest.version} to r2://${r2.bucket}/${r2.prefix}`);
