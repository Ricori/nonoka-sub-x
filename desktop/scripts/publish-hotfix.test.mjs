import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const publisher = path.join(import.meta.dirname, "publish-hotfix.mjs");

async function runPublisher(files, remote, args = ["--base", "0.9.2", "--patch", "1"]) {
  const directory = mkdtempSync(path.join(tmpdir(), "nonoka-hotfix-"));
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(directory, name), content);
  const requests = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers });
      if (request.method === "GET" && remote) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(remote));
      } else if (request.method === "GET") {
        response.writeHead(404, { "content-type": "application/xml" });
        response.end("<Error><Code>NoSuchKey</Code></Error>");
      } else {
        response.writeHead(200);
        response.end();
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await new Promise(resolve => {
      const child = spawn(process.execPath, [publisher, "--dir", directory, ...args], {
        env: {
          ...process.env,
          R2_ACCOUNT_ID: "test-account",
          R2_ACCESS_KEY_ID: "test-key",
          R2_SECRET_ACCESS_KEY: "test-secret",
          R2_BUCKET: "test-bucket",
          R2_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
          R2_FORCE_PATH_STYLE: "1",
        },
      });
      let output = "";
      child.stdout.on("data", chunk => { output += chunk; });
      child.stderr.on("data", chunk => { output += chunk; });
      child.on("close", status => resolve({ status, output }));
    });
    const published = result.status === 0 ? JSON.parse(readFileSync(path.join(directory, "hot.json"), "utf8")) : null;
    return { ...result, requests, published, files: readdirSync(directory) };
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("uploads archives with hashed names, then hot.json", async () => {
  const content = Buffer.from("windows-patch");
  const sha256 = createHash("sha256").update(content).digest("hex");
  const result = await runPublisher({ "nonoka-hot-0.9.2-1-windows.zip": content }, null);
  assert.equal(result.status, 0, result.output);
  const url = `nonoka-hot-0.9.2-1-windows-${sha256.slice(0, 8)}.zip`;
  assert.deepEqual(result.published, {
    schema: 1, base: "0.9.2", patch: 1,
    artifacts: [{ platform: "windows", url, sha256, size: content.length }],
  });
  assert.deepEqual(result.requests.map(request => request.method), ["GET", "PUT", "PUT"]);
  assert.match(result.requests[1].url, new RegExp(`/test-bucket/desktop-updates/${url}`));
  assert.match(result.requests[1].headers["cache-control"], /immutable/);
  assert.match(result.requests[2].url, /hot\.json/);
  assert.equal(result.requests[2].headers["cache-control"], "no-cache");
  assert.ok(result.files.includes(url));
});

test("keeps the other platform of the same patch", async () => {
  const darwin = { platform: "darwin", url: "nonoka-hot-0.9.2-1-darwin-aaaaaaaa.zip", sha256: "a".repeat(64), size: 3 };
  const result = await runPublisher(
    { "nonoka-hot-0.9.2-1-windows.zip": "w" },
    { schema: 1, base: "0.9.2", patch: 1, artifacts: [darwin] },
  );
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.published.artifacts.map(artifact => artifact.platform).sort(), ["darwin", "windows"]);
});

test("drops artifacts of an older patch", async () => {
  const darwin = { platform: "darwin", url: "old.zip", sha256: "a".repeat(64), size: 3 };
  const result = await runPublisher(
    { "nonoka-hot-0.9.2-2-windows.zip": "w" },
    { schema: 1, base: "0.9.2", patch: 1, artifacts: [darwin] },
    ["--base", "0.9.2", "--patch", "2"],
  );
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.published.artifacts.map(artifact => artifact.platform), ["windows"]);
});

test("refuses to roll hot.json back to an older patch", async () => {
  const result = await runPublisher(
    { "nonoka-hot-0.9.2-1-windows.zip": "w" },
    { schema: 1, base: "0.9.2", patch: 3, artifacts: [] },
  );
  assert.notEqual(result.status, 0);
  assert.equal(result.requests.filter(request => request.method === "PUT").length, 0);
});
