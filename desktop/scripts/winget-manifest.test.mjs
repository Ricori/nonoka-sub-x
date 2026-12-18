import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const generator = path.join(import.meta.dirname, "winget-manifest.mjs");

function runGenerator(args) {
  const directory = mkdtempSync(path.join(tmpdir(), "nonoka-winget-"));
  const installer = path.join(directory, "Nonoka-Sub-X-0.9.5-windows-amd64.exe");
  writeFileSync(installer, Buffer.from("installer-bytes"));
  const output = path.join(directory, "out");
  const result = spawnSync(
    process.execPath,
    [generator, "--installer", installer, "--output", output, ...args],
    { encoding: "utf8" },
  );
  return { ...result, directory, output, installer };
}

test("generates the three portable WinGet manifests under the partition layout", () => {
  const result = runGenerator(["--version", "0.9.5", "--date", "2026-12-14"]);
  try {
    assert.equal(result.status, 0, result.stderr);
    const manifestDirectory = path.join(result.output, "manifests", "r", "Ricori", "NonokaSubX", "0.9.5");
    assert.ok(existsSync(manifestDirectory));
    assert.equal(path.resolve(result.stdout.trim()), path.resolve(manifestDirectory));

    const version = readFileSync(path.join(manifestDirectory, "Ricori.NonokaSubX.yaml"), "utf8");
    assert.match(version, /^PackageIdentifier: Ricori\.NonokaSubX$/m);
    assert.match(version, /^PackageVersion: 0\.9\.5$/m);
    assert.match(version, /^DefaultLocale: zh-CN$/m);
    assert.match(version, /^ManifestType: version$/m);
    assert.match(version, /^ManifestVersion: 1\.12\.0$/m);

    const sha256 = createHash("sha256").update(Buffer.from("installer-bytes")).digest("hex").toUpperCase();
    const installer = readFileSync(path.join(manifestDirectory, "Ricori.NonokaSubX.installer.yaml"), "utf8");
    assert.match(installer, /^InstallerType: portable$/m);
    assert.match(installer, /^Commands:\n- nonoka-sub-x$/m);
    assert.match(installer, /^ReleaseDate: 2026-12-14$/m);
    assert.match(installer, /^  InstallerUrl: https:\/\/github\.com\/Ricori\/nonoka-sub-x\/releases\/download\/v0\.9\.5\/Nonoka-Sub-X-0\.9\.5-windows-amd64\.exe$/m);
    assert.match(installer, new RegExp(`^  InstallerSha256: ${sha256}$`, "m"));
    assert.match(installer, /^- Architecture: x64$/m);
    assert.match(installer, /^ManifestType: installer$/m);

    const locale = readFileSync(path.join(manifestDirectory, "Ricori.NonokaSubX.locale.zh-CN.yaml"), "utf8");
    assert.match(locale, /^PackageLocale: zh-CN$/m);
    assert.match(locale, /^Publisher: Ricori$/m);
    assert.match(locale, /^PackageName: Nonoka Sub X$/m);
    assert.match(locale, /^License: GPL-3\.0$/m);
    assert.match(locale, /^ReleaseNotesUrl: https:\/\/github\.com\/Ricori\/nonoka-sub-x\/releases\/tag\/v0\.9\.5$/m);
    assert.match(locale, /^ManifestType: defaultLocale$/m);
  } finally {
    rmSync(result.directory, { recursive: true, force: true });
  }
});

test("honours --url and --repo overrides", () => {
  const result = runGenerator([
    "--version", "1.2.3",
    "--date", "2026-01-02",
    "--repo", "example/fork",
    "--url", "https://example.com/installer.exe",
  ]);
  try {
    assert.equal(result.status, 0, result.stderr);
    const manifestDirectory = path.join(result.output, "manifests", "r", "Ricori", "NonokaSubX", "1.2.3");
    const installer = readFileSync(path.join(manifestDirectory, "Ricori.NonokaSubX.installer.yaml"), "utf8");
    assert.match(installer, /^  InstallerUrl: https:\/\/example\.com\/installer\.exe$/m);
    const locale = readFileSync(path.join(manifestDirectory, "Ricori.NonokaSubX.locale.zh-CN.yaml"), "utf8");
    assert.match(locale, /^PublisherUrl: https:\/\/github\.com\/example\/fork$/m);
    assert.match(locale, /^ReleaseNotesUrl: https:\/\/github\.com\/example\/fork\/releases\/tag\/v1\.2\.3$/m);
  } finally {
    rmSync(result.directory, { recursive: true, force: true });
  }
});

test("rejects malformed versions, dates, URLs, and repositories", () => {
  const cases = [
    [["--version", "0.9", "--date", "2026-12-14"], /Usage:/],
    [["--version", "0.9.5", "--date", "2026/12/14"], /Invalid --date/],
    [["--version", "0.9.5", "--url", "--date", "2026-12-14"], /argument is ambiguous/],
    [["--version", "0.9.5", "--url", "ftp://example.com/app.exe"], /Invalid --url/],
    [["--version", "0.9.5", "--repo", "invalid"], /Invalid --repo/],
    [["--version", "0.9.5", "--unknown", "value"], /Unknown option/],
  ];
  for (const [args, expectedError] of cases) {
    const result = runGenerator(args);
    try {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expectedError);
    } finally {
      rmSync(result.directory, { recursive: true, force: true });
    }
  }
});
