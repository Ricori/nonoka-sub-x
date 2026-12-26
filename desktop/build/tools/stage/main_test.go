package main

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// stagingInterpreter is the interpreter the tests stage with: NONOKA_STAGE_PYTHON, else
// `python`. Skipped unless it is the pinned version, which is all `stage` accepts.
func stagingInterpreter(t *testing.T, repo string) string {
	t.Helper()
	python := os.Getenv("NONOKA_STAGE_PYTHON")
	if python == "" {
		python = "python"
	}
	if _, err := exec.LookPath(python); err != nil {
		t.Skipf("no %s to precompile with", python)
	}
	pinned, err := pinnedInterpreterVersion(repo)
	if err != nil {
		t.Fatal(err)
	}
	version, err := run(python, "-I", "-c", "import sys; print('%d.%d.%d' % sys.version_info[:3])")
	if err != nil || version != pinned {
		t.Skipf("%s is %q, not the pinned %s", python, version, pinned)
	}
	return python
}

func repositoryRoot(t *testing.T) string {
	t.Helper()
	repo, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(repo, "engines", "finesub-transcribe", "PACKAGE.json")); err != nil {
		t.Fatalf("not the repository root: %s", repo)
	}
	return repo
}

type manifest struct {
	Files []stagedFile `json:"files"`
}

func readManifest(t *testing.T, destination string) ([]byte, manifest) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(destination, "STAGED.json"))
	if err != nil {
		t.Fatal(err)
	}
	var decoded manifest
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	return raw, decoded
}

func stagingAegResources(t *testing.T, repo string) (string, string) {
	t.Helper()
	automationRuntime := filepath.Join(repo, ".tools", "automation-runtime", "bin", "windows-amd64")
	vsfilterMod := filepath.Join(repo, "desktop", "build", "resources", "subtitle-renderer", "windows-amd64", "VSFilterMod.dll")
	for _, path := range []string{automationRuntime, vsfilterMod} {
		if _, err := os.Stat(path); err != nil {
			t.Skipf("fixed Aeg staging resource is unavailable: %s: %v", path, err)
		}
	}
	return automationRuntime, vsfilterMod
}

// readArchive is the content of every file in the staged archive, by path.
func readArchive(t *testing.T, destination string) map[string][]byte {
	t.Helper()
	archive, err := zip.OpenReader(filepath.Join(destination, archiveName))
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	contents := map[string][]byte{}
	for _, file := range archive.File {
		input, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(input)
		input.Close()
		if err != nil {
			t.Fatal(err)
		}
		contents[file.Name] = raw
	}
	return contents
}

func TestStagingTwiceGivesTheSameFiles(t *testing.T) {
	repo := repositoryRoot(t)
	python := stagingInterpreter(t, repo)
	automationRuntime, vsfilterMod := stagingAegResources(t, repo)
	first, second := filepath.Join(t.TempDir(), "a"), filepath.Join(t.TempDir(), "b")
	for _, destination := range []string{first, second} {
		if err := stage(repo, destination, python, []string{automationRuntime}, vsfilterMod, false); err != nil {
			t.Fatal(err)
		}
	}
	one, _ := readManifest(t, first)
	two, _ := readManifest(t, second)
	if !bytes.Equal(one, two) {
		t.Fatal("two stagings of the same tree differ")
	}
	var archives [2][]byte
	for index, destination := range []string{first, second} {
		raw, err := os.ReadFile(filepath.Join(destination, archiveName))
		if err != nil {
			t.Fatal(err)
		}
		archives[index] = raw
	}
	if !bytes.Equal(archives[0], archives[1]) {
		t.Fatal("two archives of the same tree differ")
	}
}

// underEngineSource is the engine source `path` is in, if any.
func underEngineSource(path string) string {
	for _, source := range engineSources() {
		if strings.HasPrefix(path, source+"/") {
			return source
		}
	}
	return ""
}

func TestTheEnginePackagesAreStagedPrecompiledAndNothingElse(t *testing.T) {
	repo := repositoryRoot(t)
	python := stagingInterpreter(t, repo)
	automationRuntime, vsfilterMod := stagingAegResources(t, repo)
	destination := t.TempDir()
	if err := stage(repo, destination, python, []string{automationRuntime}, vsfilterMod, false); err != nil {
		t.Fatal(err)
	}
	_, staged := readManifest(t, destination)
	archived := readArchive(t, destination)
	if len(archived) != len(staged.Files) {
		t.Errorf("%d archived files, %d in the manifest", len(archived), len(staged.Files))
	}
	for _, file := range staged.Files {
		if raw, ok := archived[file.Path]; !ok || int64(len(raw)) != file.Size {
			t.Errorf("%s is not archived as the manifest records it", file.Path)
		}
	}
	sources := map[string]bool{}
	compiled := map[string]bool{}
	for _, file := range staged.Files {
		switch {
		case strings.HasSuffix(file.Path, ".pyc"):
			if underEngineSource(file.Path) == "" {
				t.Errorf("bytecode outside the engine code: %s", file.Path)
			}
			compiled[file.Path] = true
		case underEngineSource(file.Path) != "" && strings.HasSuffix(file.Path, ".py"):
			sources[file.Path] = true
		}
		if strings.HasPrefix(file.Path, "engines/") && underEngineSource(file.Path) == "" {
			parts := strings.SplitN(file.Path, "/", 3)
			switch parts[2] {
			case "PACKAGE.json", "LICENSE", "LICENSES.json", "PROMPT_LICENSE.md", "UPSTREAM.json":
			default:
				if strings.HasPrefix(parts[2], "LICENSES/") {
					break
				}
				t.Errorf("not a file an engine package ships: %s", file.Path)
			}
		}
		if strings.HasPrefix(file.Path, "third_party/") {
			t.Errorf("the vendored tree is gone: %s", file.Path)
		}
	}
	for _, source := range engineSources() {
		found := false
		for path := range sources {
			if strings.HasPrefix(path, source+"/") {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("no source staged under %s", source)
		}
	}
	tag := "cpython-312"
	for source := range sources {
		directory, name := filepath.ToSlash(filepath.Dir(source)), strings.TrimSuffix(filepath.Base(source), ".py")
		bytecode := directory + "/__pycache__/" + name + "." + tag + ".pyc"
		if !compiled[bytecode] {
			t.Errorf("%s was not precompiled", source)
			continue
		}
		raw := archived[bytecode]
		// PEP 552: flags 0b01 is a hash-based pyc whose source is never checked.
		if flags := binary.LittleEndian.Uint32(raw[4:8]); flags != 0b01 {
			t.Errorf("%s: flags %#b, want unchecked-hash", bytecode, flags)
		}
		if bytes.Contains(raw, []byte("nonoka-stage-")) {
			t.Errorf("%s records the staging directory", bytecode)
		}
	}
	if len(compiled) != len(sources) {
		t.Errorf("%d bytecode files for %d sources", len(compiled), len(sources))
	}
	resources := map[string]string{}
	for _, file := range staged.Files {
		resources[file.Path] = file.SHA256
	}
	if _, ok := resources["automation-runtime/windows-amd64/luajit.exe"]; !ok {
		t.Error("fixed LuaJIT runtime executable was not staged")
	}
	if got := resources["subtitle-renderer/windows-amd64/VSFilterMod.dll"]; got != vsfilterModSHA256 {
		t.Errorf("staged VSFilterMod SHA-256 = %q, want %q", got, vsfilterModSHA256)
	}
	for _, name := range []string{"README.md", "GPL-3.0.txt", "BaseClasses.txt", "libpng.txt", "VirtualDub.txt", "zlib.txt"} {
		if _, ok := archived["subtitle-renderer/windows-amd64/LICENSES/"+name]; !ok {
			t.Errorf("VSFilterMod license file %s was not staged", name)
		}
	}
}

func TestStageExternalAegExcludesAegPayloads(t *testing.T) {
	repo := repositoryRoot(t)
	python := stagingInterpreter(t, repo)
	output := t.TempDir()
	if err := stage(repo, output, python, nil, "", true); err != nil {
		t.Fatal(err)
	}
	rawManifest, err := os.ReadFile(filepath.Join(output, "STAGED.json"))
	if err != nil {
		t.Fatal(err)
	}
	var staged manifest
	if err := json.Unmarshal(rawManifest, &staged); err != nil {
		t.Fatal(err)
	}
	for _, file := range staged.Files {
		if strings.HasPrefix(file.Path, "automation-runtime/") ||
			strings.HasPrefix(file.Path, "subtitle-renderer/") ||
			strings.HasPrefix(file.Path, "automation/") {
			t.Errorf("external Aeg mode unexpectedly staged %s", file.Path)
		}
	}
	archiveBytes, err := os.ReadFile(filepath.Join(output, "resources.zip"))
	if err != nil {
		t.Fatal(err)
	}
	reader, err := zip.NewReader(bytes.NewReader(archiveBytes), int64(len(archiveBytes)))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range reader.File {
		if strings.HasPrefix(entry.Name, "automation-runtime/") ||
			strings.HasPrefix(entry.Name, "subtitle-renderer/") ||
			strings.HasPrefix(entry.Name, "automation/") {
			t.Errorf("external Aeg mode unexpectedly archived %s", entry.Name)
		}
	}
}

func TestAnotherInterpreterVersionIsRefused(t *testing.T) {
	repo := repositoryRoot(t)
	python := filepath.Join(t.TempDir(), "python")
	script := "#!/bin/sh\necho 3.11.9\n"
	name := python
	if filepath.Separator == '\\' {
		name = python + ".cmd"
		script = "@echo 3.11.9\r\n"
	}
	if err := os.WriteFile(name, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	err := stage(repo, filepath.Join(t.TempDir(), "out"), name, nil, "", false)
	if err == nil || !strings.Contains(err.Error(), "3.11.9") {
		t.Fatalf("want a refusal naming the version, got %v", err)
	}
}
