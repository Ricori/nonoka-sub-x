// Command stage assembles the Python sidecar resources shipped with Nonoka X.
package main

import (
	"archive/zip"
	"bytes"
	"compress/flate"
	"crypto/sha256"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
)

type stagedFile struct {
	Path       string `json:"path"`
	SHA256     string `json:"sha256"`
	Size       int64  `json:"size"`
	Executable bool   `json:"executable,omitempty"`
}

// enginePackages are the engine packages shipped with the sidecar (plan 4.6 item 33), under `engines/`.
var enginePackages = []string{"finesub-transcribe", "finesub-correct", "finesub-knowledge", "flowocr"}

// packageFiles are what an engine package ships: its manifest, its code and the files that
// vouch for its FineSub sources. Its quality lock and change log are the repository's.
var packageFiles = []string{"PACKAGE.json", "adapter", "src", "LICENSE", "LICENSES.json", "UPSTREAM.json", "PROMPT_LICENSE.md", "LICENSES"}

// optionalPackageFiles may be missing from a package: only one carrying the prompt templates has their licence,
// and only the on-screen text package carries its models' notices (`LICENSES/`).
var optionalPackageFiles = map[string]bool{"PROMPT_LICENSE.md": true, "LICENSES": true}

// coreEntries are the rest of the sidecar resources, relative to the repository root.
var coreEntries = []string{
	"bootstrap-requirements.py312.txt",
	"scripts/run_local_sidecar.py",
	"src/nonoka_x",
}

// engineSources are the engine packages' code, precompiled while staging (plan 4.2 item 17):
// each package's own code and its FineSub sources.
func engineSources() []string {
	var sources []string
	for _, name := range enginePackages {
		sources = append(sources, "engines/"+name+"/adapter", "engines/"+name+"/src")
	}
	return sources
}

// entries are what the sidecar resources consist of, relative to the repository root.
func entries(repo string) []string {
	staged := append([]string{}, coreEntries...)
	for _, name := range enginePackages {
		for _, file := range packageFiles {
			entry := "engines/" + name + "/" + file
			if optionalPackageFiles[file] {
				if _, err := os.Stat(filepath.Join(repo, filepath.FromSlash(entry))); err != nil {
					continue
				}
			}
			staged = append(staged, entry)
		}
	}
	return staged
}

// interpreterManifest pins the interpreter of the Python environment layer. Its bytecode is what
// every engine process reads: the transcription package runs on that interpreter, and the
// launcher that runs the other two is the same minor version (bytecode is per minor version).
const interpreterManifest = "src/nonoka_x/resources/runtime-manifest.windows-x64.json"
const vsfilterModSHA256 = "87a9c3c1ab7614eda22b8fb367840a87fd34c0c7fb92d7c4d3aa6bb0b2a6ee6b"

func main() {
	repository := flag.String("repository", "..", "repository root")
	output := flag.String("output", "internal/app/bundled/nonoka_x", "staging directory")
	python := flag.String("python", "python", "interpreter that precompiles the engine code; its version must be the pinned one")
	var automationRuntimes []string
	flag.Func("automation-runtime", "built LuaJIT runtime directory (repeat for a universal macOS patch)", func(path string) error {
		automationRuntimes = append(automationRuntimes, path)
		return nil
	})
	vsfilterMod := flag.String("vsfiltermod", "", "fixed AMD64 VSFilterMod CSRI renderer DLL")
	external := flag.Bool("external-aeg", false, "omit Aeg from sidecar resources; the Windows x64 executable embeds it separately")
	flag.Parse()
	repo, err := filepath.Abs(*repository)
	must(err)
	destination, err := filepath.Abs(*output)
	must(err)
	must(stage(repo, destination, *python, automationRuntimes, *vsfilterMod, *external))
}

// archiveName is the compressed resource tree; go:embed itself compresses nothing.
const archiveName = "resources.zip"

// stage assembles the resources in a temporary directory, then writes them to destination
// as one archive next to STAGED.json.
func stage(repo, destination, python string, automationRuntimes []string, vsfilterMod string, external bool) error {
	tree, err := os.MkdirTemp("", "nonoka-stage-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tree)
	staged, err := assemble(repo, tree, python, automationRuntimes, vsfilterMod, external)
	if err != nil {
		return err
	}
	manifest, err := json.MarshalIndent(map[string]any{"schema": 1, "files": staged}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.RemoveAll(destination); err != nil {
		return err
	}
	if err := os.MkdirAll(destination, 0o755); err != nil {
		return err
	}
	if err := writeArchive(filepath.Join(destination, archiveName), tree, staged); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(destination, "STAGED.json"), append(manifest, '\n'), 0o644); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(destination, ".gitkeep"), nil, 0o644)
}

// assemble copies the resources into tree, precompiles the engine code and lists the files by path.
func assemble(repo, tree, python string, automationRuntimes []string, vsfilterMod string, external bool) ([]stagedFile, error) {
	var copied []stagedFile
	for _, entry := range entries(repo) {
		if err := copyEntry(filepath.Join(repo, filepath.FromSlash(entry)), filepath.Join(tree, filepath.FromSlash(entry)), tree, &copied); err != nil {
			return nil, err
		}
	}
	compiled, err := precompile(repo, tree, python)
	if err != nil {
		return nil, err
	}
	copied = append(copied, compiled...)
	if external {
		if len(automationRuntimes) != 0 || vsfilterMod != "" {
			return nil, fmt.Errorf("external Aeg conflicts with bundled resources")
		}
		sort.Slice(copied, func(i, j int) bool { return copied[i].Path < copied[j].Path })
		return copied, nil
	}
	automationResources := filepath.Join(repo, "desktop", "internal", "app", "automation")
	if err := copyEntry(automationResources, filepath.Join(tree, "automation"), tree, &copied); err != nil {
		return nil, fmt.Errorf("stage Aeg Automation scripts: %w", err)
	}
	if len(automationRuntimes) == 0 {
		return nil, fmt.Errorf("stage LuaJIT Automation runtime: -automation-runtime is required")
	}
	for _, runtimeDirectory := range automationRuntimes {
		runtimeSource, err := filepath.Abs(runtimeDirectory)
		if err != nil {
			return nil, fmt.Errorf("resolve Automation runtime: %w", err)
		}
		if err := verifyAutomationRuntime(repo, runtimeSource); err != nil {
			return nil, err
		}
		runtimeName := filepath.Base(runtimeSource)
		if runtimeName == "windows-amd64" && vsfilterMod == "" {
			return nil, fmt.Errorf("stage fixed Aeg renderer: -vsfiltermod is required for windows-amd64")
		}
		if err := copyEntry(runtimeSource, filepath.Join(tree, "automation-runtime", runtimeName), tree, &copied); err != nil {
			return nil, fmt.Errorf("stage LuaJIT Automation runtime: %w", err)
		}
	}
	if vsfilterMod != "" {
		rendererSource, err := filepath.Abs(vsfilterMod)
		if err != nil {
			return nil, fmt.Errorf("resolve VSFilterMod: %w", err)
		}
		digest, err := fileSHA256(rendererSource)
		if err != nil {
			return nil, fmt.Errorf("verify VSFilterMod: %w", err)
		}
		if digest != vsfilterModSHA256 {
			return nil, fmt.Errorf("VSFilterMod SHA-256 mismatch: expected %s, got %s", vsfilterModSHA256, digest)
		}
		rendererDirectory := filepath.Join(tree, "subtitle-renderer", "windows-amd64")
		if err := copyEntry(rendererSource, filepath.Join(rendererDirectory, "VSFilterMod.dll"), tree, &copied); err != nil {
			return nil, fmt.Errorf("stage fixed Aeg renderer: %w", err)
		}
		licenses := filepath.Join(repo, "desktop", "build", "resources", "subtitle-renderer", "windows-amd64", "LICENSES")
		if err := copyEntry(licenses, filepath.Join(rendererDirectory, "LICENSES"), tree, &copied); err != nil {
			return nil, fmt.Errorf("stage Aeg renderer licenses: %w", err)
		}
	}
	sort.Slice(copied, func(i, j int) bool { return copied[i].Path < copied[j].Path })
	return copied, nil
}

// writeArchive zips the staged files in order and without timestamps, so two stagings are identical.
func writeArchive(path, tree string, staged []stagedFile) error {
	output, err := os.Create(path)
	if err != nil {
		return err
	}
	defer output.Close()
	archive := zip.NewWriter(output)
	archive.RegisterCompressor(zip.Deflate, func(w io.Writer) (io.WriteCloser, error) {
		return flate.NewWriter(w, flate.BestCompression)
	})
	for _, file := range staged {
		contents, err := os.ReadFile(filepath.Join(tree, filepath.FromSlash(file.Path)))
		if err != nil {
			return err
		}
		entry, err := archive.CreateHeader(&zip.FileHeader{Name: file.Path, Method: zip.Deflate})
		if err != nil {
			return err
		}
		if _, err := entry.Write(contents); err != nil {
			return err
		}
	}
	if err := archive.Close(); err != nil {
		return err
	}
	return output.Close()
}

func verifyAutomationRuntime(repo, runtimeDirectory string) error {
	info, err := os.Stat(runtimeDirectory)
	if err != nil {
		return fmt.Errorf("Automation runtime directory is unavailable: %w", err)
	}
	if !info.IsDir() {
		return fmt.Errorf("Automation runtime path is not a directory: %s", runtimeDirectory)
	}
	var lock struct {
		Revision            string `json:"revision"`
		CompatibilityDefine string `json:"compatibilityDefine"`
	}
	lockPath := filepath.Join(repo, "desktop", "third_party", "luajit.lock.json")
	lockBytes, err := os.ReadFile(lockPath)
	if err != nil {
		return fmt.Errorf("read LuaJIT lock: %w", err)
	}
	if err := json.Unmarshal(lockBytes, &lock); err != nil {
		return fmt.Errorf("parse LuaJIT lock: %w", err)
	}
	if lock.Revision == "" || lock.CompatibilityDefine == "" {
		return fmt.Errorf("LuaJIT lock is missing its revision or compatibility profile")
	}
	revisionPath := filepath.Join(runtimeDirectory, "REVISION.txt")
	revisionBytes, err := os.ReadFile(revisionPath)
	if err != nil {
		return fmt.Errorf("read LuaJIT runtime identity: %w", err)
	}
	revisionText := string(revisionBytes)
	if !strings.Contains(revisionText, "revision="+lock.Revision+"\n") || !strings.Contains(revisionText, "compatibility_define="+lock.CompatibilityDefine+"\n") {
		return fmt.Errorf("LuaJIT runtime identity does not match lock %s", lock.Revision)
	}
	executable := "luajit"
	if strings.HasPrefix(filepath.Base(runtimeDirectory), "windows-") {
		executable += ".exe"
	}
	if info, err := os.Stat(filepath.Join(runtimeDirectory, executable)); err != nil || !info.Mode().IsRegular() {
		return fmt.Errorf("LuaJIT runtime executable is missing: %s", filepath.Join(runtimeDirectory, executable))
	}
	return nil
}

// pinnedInterpreterVersion is the version of the interpreter the Python environment layer is built on.
func pinnedInterpreterVersion(repo string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(repo, filepath.FromSlash(interpreterManifest)))
	if err != nil {
		return "", err
	}
	var manifest struct {
		Interpreter struct {
			Version string `json:"version"`
		} `json:"interpreter"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return "", fmt.Errorf("parse %s: %w", interpreterManifest, err)
	}
	if manifest.Interpreter.Version == "" {
		return "", fmt.Errorf("%s names no interpreter version", interpreterManifest)
	}
	return manifest.Interpreter.Version, nil
}

// precompile writes the engine packages' bytecode in unchecked-hash mode, so it stays valid
// wherever the resources are extracted and whatever their modification times; the
// engine process then never writes bytecode of its own. Only the pinned interpreter
// version is accepted: its bytecode is exactly what the layer's interpreter would write.
// The recorded source path is the relative one, so no build-machine path ends up in
// a file, and files are compiled one after another, so two stagings are identical.
func precompile(repo, destination, python string) ([]stagedFile, error) {
	pinned, err := pinnedInterpreterVersion(repo)
	if err != nil {
		return nil, err
	}
	version, err := run(python, "-I", "-c", "import sys; print('%d.%d.%d' % sys.version_info[:3])")
	if err != nil {
		return nil, fmt.Errorf("precompile the engine: %s does not run: %w", python, err)
	}
	if version != pinned {
		return nil, fmt.Errorf("precompile the engine: %s is Python %s, the environment layer pins %s", python, version, pinned)
	}
	var compiled []stagedFile
	for _, relative := range engineSources() {
		source := filepath.Join(destination, filepath.FromSlash(relative))
		if _, err := run(python, "-I", "-m", "compileall", "-q", "--invalidation-mode", "unchecked-hash",
			"-d", relative, source); err != nil {
			return nil, fmt.Errorf("precompile the engine: %w", err)
		}
		err = filepath.WalkDir(source, func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".pyc") {
				return nil
			}
			record, err := describe(path, destination)
			if err != nil {
				return err
			}
			compiled = append(compiled, record)
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return compiled, nil
}

func run(name string, arguments ...string) (string, error) {
	command := exec.Command(name, arguments...)
	var output bytes.Buffer
	command.Stdout = &output
	command.Stderr = &output
	err := command.Run()
	text := strings.TrimSpace(output.String())
	if err != nil {
		return "", fmt.Errorf("%w: %s", err, text)
	}
	return text, nil
}

func describe(path, root string) (stagedFile, error) {
	input, err := os.Open(path)
	if err != nil {
		return stagedFile{}, err
	}
	defer input.Close()
	hash := sha256.New()
	size, err := io.Copy(hash, input)
	if err != nil {
		return stagedFile{}, err
	}
	relative, err := filepath.Rel(root, path)
	if err != nil {
		return stagedFile{}, err
	}
	return stagedFile{Path: filepath.ToSlash(relative), SHA256: fmt.Sprintf("%x", hash.Sum(nil)), Size: size}, nil
}

func copyEntry(source, destination, root string, copied *[]stagedFile) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return copyFile(source, destination, root, copied, info.Mode())
	}
	return filepath.WalkDir(source, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() && entry.Name() == "__pycache__" {
			return filepath.SkipDir
		}
		if entry.IsDir() || strings.HasSuffix(entry.Name(), ".pyc") {
			return nil
		}
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		return copyFile(path, filepath.Join(destination, relative), root, copied, info.Mode())
	})
}

func copyFile(source, destination, root string, copied *[]stagedFile, mode fs.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		return err
	}
	input, err := os.Open(source)
	if err != nil {
		return err
	}
	defer input.Close()
	// Staged resources must remain replaceable on Windows even when the source
	// file is checked out read-only; the next stage run removes this tree first.
	destinationMode := mode.Perm() | 0o200
	output, err := os.OpenFile(destination, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, destinationMode)
	if err != nil {
		return err
	}
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(output, hash), input)
	if err != nil {
		output.Close()
		return err
	}
	if err = output.Close(); err != nil {
		return err
	}
	relative, err := filepath.Rel(root, destination)
	if err != nil {
		return err
	}
	*copied = append(*copied, stagedFile{
		Path: filepath.ToSlash(relative), SHA256: fmt.Sprintf("%x", hash.Sum(nil)), Size: size,
		Executable: mode.Perm()&0o111 != 0,
	})
	return nil
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func fileSHA256(path string) (string, error) {
	contents, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(contents)
	return fmt.Sprintf("%x", digest), nil
}
