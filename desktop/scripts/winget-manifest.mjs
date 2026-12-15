// Generates WinGet manifests (portable installer) for a published Windows build.
//   node scripts/winget-manifest.mjs --version 0.9.5 --installer <exe> --output <dir>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const PACKAGE_IDENTIFIER = "Ricori.NonokaSubX";
const MANIFEST_VERSION = "1.12.0";
const DEFAULT_LOCALE = "zh-CN";
const DEFAULT_REPOSITORY = "Ricori/nonoka-sub-x";
const COMMAND_ALIAS = "nonoka-sub-x";
const USAGE = "Usage: node scripts/winget-manifest.mjs --version <x.y.z> --installer <exe> --output <dir> [--url <url>] [--date YYYY-MM-DD] [--repo owner/name]";

const { values } = parseArgs({
  strict: true,
  options: {
    version: { type: "string" },
    installer: { type: "string" },
    output: { type: "string" },
    url: { type: "string" },
    date: { type: "string" },
    repo: { type: "string" },
  },
});

const version = values.version;
const installer = values.installer;
const output = values.output;
if (!version || !/^\d+\.\d+\.\d+$/.test(version) || !installer || !output) {
  throw new Error(USAGE);
}
const repository = values.repo ?? DEFAULT_REPOSITORY;
if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) {
  throw new Error(`Invalid --repo (expected owner/name): ${repository}`);
}
const installerName = `Nonoka-Sub-X-${version}-windows-amd64.exe`;
const installerUrl = values.url ?? `https://github.com/${repository}/releases/download/v${version}/${installerName}`;
if (!/^https?:\/\/\S+$/.test(installerUrl)) {
  throw new Error(`Invalid --url (expected http/https URL): ${installerUrl}`);
}
const releaseDate = values.date ?? new Date().toISOString().slice(0, 10);
if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
  throw new Error(`Invalid --date (expected YYYY-MM-DD): ${releaseDate}`);
}

const sha256 = createHash("sha256").update(readFileSync(installer)).digest("hex").toUpperCase();
const manifestDirectory = path.join(output, "manifests", PACKAGE_IDENTIFIER[0].toLowerCase(), ...PACKAGE_IDENTIFIER.split("."), version);

const versionManifest = `# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.${MANIFEST_VERSION}.schema.json

PackageIdentifier: ${PACKAGE_IDENTIFIER}
PackageVersion: ${version}
DefaultLocale: ${DEFAULT_LOCALE}
ManifestType: version
ManifestVersion: ${MANIFEST_VERSION}
`;

const installerManifest = `# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.${MANIFEST_VERSION}.schema.json

PackageIdentifier: ${PACKAGE_IDENTIFIER}
PackageVersion: ${version}
InstallerType: portable
Commands:
- ${COMMAND_ALIAS}
ReleaseDate: ${releaseDate}
Installers:
- Architecture: x64
  InstallerUrl: ${installerUrl}
  InstallerSha256: ${sha256}
ManifestType: installer
ManifestVersion: ${MANIFEST_VERSION}
`;

const localeManifest = `# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.${MANIFEST_VERSION}.schema.json

PackageIdentifier: ${PACKAGE_IDENTIFIER}
PackageVersion: ${version}
PackageLocale: ${DEFAULT_LOCALE}
Publisher: Ricori
PublisherUrl: https://github.com/${repository}
PublisherSupportUrl: https://github.com/${repository}/issues
PackageName: Nonoka Sub X
PackageUrl: https://github.com/${repository}
License: GPL-3.0
LicenseUrl: https://github.com/${repository}/blob/main/LICENSE
Copyright: © 2026 Ricori
ShortDescription: 像剪辑软件一样顺手、像 Aegisub 一样精细的 AI 桌面字幕工作台
Description: 多引擎语音转写与精翻、画面花字识别与擦除、ASS 特效实时预览的本地 / 云端桌面字幕工作台。
Moniker: nonoka-sub-x
Tags:
- subtitle
- captions
- ai
- video
- srt
- ass
ReleaseNotesUrl: https://github.com/${repository}/releases/tag/v${version}
ManifestType: defaultLocale
ManifestVersion: ${MANIFEST_VERSION}
`;

mkdirSync(manifestDirectory, { recursive: true });
writeFileSync(path.join(manifestDirectory, `${PACKAGE_IDENTIFIER}.yaml`), versionManifest, "utf8");
writeFileSync(path.join(manifestDirectory, `${PACKAGE_IDENTIFIER}.installer.yaml`), installerManifest, "utf8");
writeFileSync(path.join(manifestDirectory, `${PACKAGE_IDENTIFIER}.locale.${DEFAULT_LOCALE}.yaml`), localeManifest, "utf8");
console.log(manifestDirectory);
