import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { IMMUTABLE, openBucket } from "./r2.mjs";

const digest = readFileSync(new URL("../internal/app/aeg-windows-amd64.sha256", import.meta.url), "utf8").trim();
if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid Aeg digest");
const name = `aeg/windows-amd64/${digest}.zip`;
const file = readFileSync(new URL(`../../dist/${name}`, import.meta.url));
const sha = data => createHash("sha256").update(data).digest("hex");
if (sha(file) !== digest) throw new Error("Aeg archive digest mismatch");
const store = openBucket();
if (store.prefix !== "desktop-updates/" || store.bucket !== "nonoka-x-cloud") throw new Error("Unexpected release bucket or prefix");
const url = "https://cloudfile.nonoka.online/" + store.prefix + name;
await store.put(name, file, "application/zip", IMMUTABLE);
console.log("Uploaded", url);
const res = await fetch(url, {signal: AbortSignal.timeout(90000)});
if (!res.ok || sha(Buffer.from(await res.arrayBuffer())) !== digest) throw new Error("Public Aeg download verification failed: " + res.status);
console.log("Verified", digest, file.length);
