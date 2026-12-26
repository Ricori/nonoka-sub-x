package app

import (
	"archive/zip"
	"bytes"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"testing/fstest"
	"time"
)

const testStagedManifest = `{"schema":1,"files":[` +
	`{"path":"scripts/run_local_sidecar.py","sha256":"","size":15},` +
	`{"path":"vendor/runtime.json","sha256":"","size":3},` +
	`{"path":"automation-runtime/darwin-arm64/luajit","sha256":"9a3a45d01531a20e89ac6ae10b0b0beb0492acd7216a368aa062d1a5fecaf9cd","size":6,"executable":true}]}`

func testResourceSource(t *testing.T) fstest.MapFS {
	t.Helper()
	var compressed bytes.Buffer
	archive := zip.NewWriter(&compressed)
	for path, contents := range map[string]string{
		"scripts/run_local_sidecar.py":           "print('ready')\n",
		"vendor/runtime.json":                    "{}\n",
		"automation-runtime/darwin-arm64/luajit": "binary",
	} {
		entry, err := archive.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte(contents)); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return fstest.MapFS{
		"payload/STAGED.json":   {Data: []byte(testStagedManifest)},
		"payload/resources.zip": {Data: compressed.Bytes()},
	}
}

func TestExtractBundledResources(t *testing.T) {
	source := testResourceSource(t)
	dataDirectory := t.TempDir()
	root, err := extractBundledResources(source, "payload", dataDirectory)
	if err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(filepath.Join(root, "scripts", "run_local_sidecar.py"))
	if err != nil {
		t.Fatal(err)
	}
	if string(contents) != "print('ready')\n" {
		t.Fatalf("unexpected extracted script: %q", contents)
	}
	if info, err := os.Stat(filepath.Join(root, "vendor", "runtime.json")); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != fs.FileMode(0o600)) {
		t.Fatalf("expected private embedded resource, info=%v err=%v", info, err)
	}
	if info, err := os.Stat(filepath.Join(root, "automation-runtime", "darwin-arm64", "luajit")); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0) {
		t.Fatalf("expected staged LuaJIT executable bit, info=%v err=%v", info, err)
	}
	if _, err := os.Stat(root + ".staging"); !os.IsNotExist(err) {
		t.Fatalf("expected the staging directory to be renamed into place, err=%v", err)
	}
	again, err := extractBundledResources(source, "payload", dataDirectory)
	if err != nil || again != root {
		t.Fatalf("expected stable content-addressed root %q, got %q (%v)", root, again, err)
	}
}

// A tree that lost files after its manifest was committed is the failure this
// repairs: without it the matching manifest is taken as proof, and the sidecar
// script stays missing on every later launch.
func TestExtractBundledResourcesRepairsDamagedTree(t *testing.T) {
	source := testResourceSource(t)
	dataDirectory := t.TempDir()
	root, err := extractBundledResources(source, "payload", dataDirectory)
	if err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(root, "scripts", "run_local_sidecar.py")
	if err := os.RemoveAll(filepath.Dir(script)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "vendor", "runtime.json"), []byte("truncated"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "automation-runtime", "darwin-arm64", "luajit"), []byte("tamper"), 0o600); err != nil {
		t.Fatal(err)
	}
	repaired, err := extractBundledResources(source, "payload", dataDirectory)
	if err != nil || repaired != root {
		t.Fatalf("expected the damaged tree repaired in place, got %q (%v)", repaired, err)
	}
	if contents, err := os.ReadFile(script); err != nil || string(contents) != "print('ready')\n" {
		t.Fatalf("expected the sidecar script restored, contents=%q err=%v", contents, err)
	}
	if contents, err := os.ReadFile(filepath.Join(root, "vendor", "runtime.json")); err != nil || string(contents) != "{}\n" {
		t.Fatalf("expected the truncated resource restored, contents=%q err=%v", contents, err)
	}
	if contents, err := os.ReadFile(filepath.Join(root, "automation-runtime", "darwin-arm64", "luajit")); err != nil || string(contents) != "binary" {
		t.Fatalf("expected the same-sized modified Automation runtime restored, contents=%q err=%v", contents, err)
	}
}

func TestExtractBundledResourcesPrunesOldVersions(t *testing.T) {
	source := testResourceSource(t)
	dataDirectory := t.TempDir()
	root, err := extractBundledResources(source, "payload", dataDirectory)
	if err != nil {
		t.Fatal(err)
	}
	base := filepath.Dir(filepath.Dir(root))
	now := time.Now()
	for index, name := range []string{"0000000000000001", "0000000000000002", "0000000000000003"} {
		previous := filepath.Join(base, name, "nonoka_x")
		if err := os.MkdirAll(previous, 0o700); err != nil {
			t.Fatal(err)
		}
		stamp := now.Add(-time.Duration(index+1) * time.Hour)
		if err := os.Chtimes(filepath.Join(base, name), stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := extractBundledResources(source, "payload", dataDirectory); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(base)
	if err != nil {
		t.Fatal(err)
	}
	remaining := make([]string, 0, len(entries))
	for _, entry := range entries {
		remaining = append(remaining, entry.Name())
	}
	if len(remaining) != retainedResourceVersions {
		t.Fatalf("expected %d retained versions, got %v", retainedResourceVersions, remaining)
	}
	if _, err := os.Stat(filepath.Join(base, "0000000000000001", "nonoka_x")); err != nil {
		t.Fatalf("expected the newest spare version retained: %v", err)
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("expected the running version retained: %v", err)
	}
}
