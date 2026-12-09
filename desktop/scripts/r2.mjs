// R2 access shared by the release publishers.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Releases live under their own prefix in the nonoka-x-cloud bucket, served
// publicly as cloudfile.nonoka.online/desktop-updates/.
const DEFAULT_PREFIX = "desktop-updates/";

export function readArgument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? "" : process.argv[index + 1] || "";
}

function loadEnvFile(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match && !(match[1] in process.env)) process.env[match[1]] = match[2];
  }
}

function normalisePrefix(value) {
  const clean = value.replace(/^\/+|\/+$/g, "");
  if (!clean || clean.includes("..")) throw new Error(`Invalid R2 prefix: ${value}`);
  return `${clean}/`;
}

function isMissingObject(error) {
  return error?.name === "NoSuchKey" || error?.$metadata?.httpStatusCode === 404;
}

/** Opens the bucket named in desktop/.env.release (or the environment). */
export function openBucket() {
  loadEnvFile(path.join(root, ".env.release"));
  const missing = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"]
    .filter(name => !process.env[name]);
  if (missing.length) throw new Error(`Missing R2 credentials: ${missing.join(", ")}`);
  const client = new S3Client({
    region: "auto",
    endpoint: process.env.R2_ENDPOINT || `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    forcePathStyle: process.env.R2_FORCE_PATH_STYLE === "1",
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
  });
  const bucket = process.env.R2_BUCKET;
  const prefix = normalisePrefix(process.env.R2_WAILS_PREFIX || DEFAULT_PREFIX);
  return {
    bucket,
    prefix,
    /** Reads a JSON object under the prefix, or null when it does not exist. */
    async readJSON(name) {
      try {
        const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: `${prefix}${name}` }));
        return JSON.parse(await response.Body.transformToString("utf8"));
      } catch (error) {
        if (isMissingObject(error)) return null;
        throw error;
      }
    },
    async put(name, body, contentType, cacheControl) {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: `${prefix}${name}`,
        Body: body,
        ContentLength: body.length,
        ContentType: contentType,
        CacheControl: cacheControl,
      }));
    },
  };
}

export const IMMUTABLE = "public, max-age=31536000, immutable";
export const NO_CACHE = "no-cache";
