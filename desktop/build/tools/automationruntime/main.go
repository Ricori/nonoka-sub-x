// Command automationruntime builds the pinned LuaJIT profile used by Aeg mode.
package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/storage"
)

type lockFile struct {
	Name                string `json:"name"`
	Repository          string `json:"repository"`
	Revision            string `json:"revision"`
	AegisubReference    string `json:"aegisubReferenceCommit"`
	AegisubDeclared     string `json:"aegisubDeclaredRevision"`
	CompatibilityDefine string `json:"compatibilityDefine"`
	WindowsAMD64SHA256  string `json:"windowsAmd64SHA256"`
	License             string `json:"license"`
}

const compatibilityProbe = `
assert(_VERSION == "Lua 5.1")
assert(jit and jit.version:match("^LuaJIT 2%.1"))
assert(type(table.pack) == "function" and type(table.unpack) == "function")
goto compatible
error("goto unavailable")
::compatible::
local packed = table.pack(4, 8)
assert(packed.n == 2 and table.unpack(packed) == 4)
local ffi = require("ffi")
ffi.cdef[[typedef struct { int value; } runtime_probe;]]
assert(ffi.new("runtime_probe[1]")[0].value == 0)
print("luajit-automation-profile-ok")
`

const fileOperationRetryAttempts = 8
const fileOperationRetryBackoff = 250 * time.Millisecond

func main() {
	projectRoot := flag.String("project-root", "..", "repository root")
	desktopRoot := flag.String("desktop-root", ".", "desktop directory containing the lock file")
	goos := flag.String("goos", runtime.GOOS, "target operating system")
	goarch := flag.String("goarch", runtime.GOARCH, "target architecture")
	fromSource := flag.Bool("from-source", false, "rebuild LuaJIT from the pinned source even when a prebuilt runtime exists")
	flag.Parse()
	if err := build(*projectRoot, *desktopRoot, *goos, *goarch, *fromSource); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func build(projectRoot, desktopRoot, goos, goarch string, fromSource bool) error {
	projectRoot, err := filepath.Abs(projectRoot)
	if err != nil {
		return fmt.Errorf("resolve project root: %w", err)
	}
	desktopRoot, err = filepath.Abs(desktopRoot)
	if err != nil {
		return fmt.Errorf("resolve desktop root: %w", err)
	}
	lock, err := readLock(filepath.Join(desktopRoot, "third_party", "luajit.lock.json"))
	if err != nil {
		return err
	}
	if goos != "windows" && goos != "darwin" {
		return fmt.Errorf("LuaJIT automation runtime is not configured for %s", goos)
	}
	if goarch != "amd64" && goarch != "arm64" {
		return fmt.Errorf("LuaJIT automation runtime is not configured for %s/%s", goos, goarch)
	}
	if goos == "windows" && goarch != "amd64" {
		return errors.New("Windows Automation runtime currently supports amd64 only")
	}
	if goos != runtime.GOOS {
		return fmt.Errorf("building the %s runtime requires a native %s host", goos, goos)
	}

	toolRoot := filepath.Join(projectRoot, ".tools", "automation-runtime")
	outputRoot := filepath.Join(toolRoot, "bin", goos+"-"+goarch)
	if err := requireChildPath(toolRoot, outputRoot); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(outputRoot), 0o755); err != nil {
		return err
	}
	stagingRoot, err := os.MkdirTemp(filepath.Dir(outputRoot), goos+"-"+goarch+".staging-")
	if err != nil {
		return err
	}
	defer removeAllWithRetry(stagingRoot)
	if goos == "windows" && !fromSource {
		err = stagePrebuilt(filepath.Join(desktopRoot, "third_party", "luajit", "windows-amd64.zip"), stagingRoot, lock)
	} else {
		err = stageSource(toolRoot, stagingRoot, goos, goarch, lock)
	}
	if err != nil {
		return err
	}
	executable := "luajit"
	if goos == "windows" {
		executable += ".exe"
	}
	if err := verifyBuiltRuntime(filepath.Join(stagingRoot, executable)); err != nil {
		return err
	}
	if err := removeAllWithRetry(outputRoot); err != nil {
		return fmt.Errorf("replace LuaJIT runtime: %w", err)
	}
	if err := renameWithRetry(stagingRoot, outputRoot); err != nil {
		return fmt.Errorf("install LuaJIT runtime: %w", err)
	}
	fmt.Printf("Prepared %s %s for %s/%s\n", lock.Name, lock.Revision, goos, goarch)
	return nil
}

func stagePrebuilt(path, stagingRoot string, lock lockFile) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read prebuilt LuaJIT: %w", err)
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != lock.WindowsAMD64SHA256 {
		return errors.New("prebuilt LuaJIT SHA-256 mismatch")
	}
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	identity, err := fs.ReadFile(archive, "REVISION.txt")
	want := fmt.Sprintf("%s\nrevision=%s\ncompatibility_define=%s\nbuild_mode=static\n", lock.Name, lock.Revision, lock.CompatibilityDefine)
	if err != nil || !bytes.HasPrefix(identity, []byte(want)) {
		return errors.New("prebuilt LuaJIT does not match the pinned revision and profile")
	}
	for _, name := range []string{"luajit.exe", "COPYRIGHT", "jit/vmdef.lua"} {
		if info, err := fs.Stat(archive, name); err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return fmt.Errorf("invalid prebuilt LuaJIT file %s", name)
		}
	}
	return os.CopyFS(stagingRoot, archive)
}

func stageSource(toolRoot, stagingRoot, goos, goarch string, lock lockFile) error {
	sourceRoot := filepath.Join(toolRoot, "luajit-src")
	if err := ensurePinnedSource(sourceRoot, lock); err != nil {
		return err
	}
	buildRoot := filepath.Join(toolRoot, "build", goos+"-"+goarch)
	if err := requireChildPath(toolRoot, buildRoot); err != nil {
		return err
	}
	if err := removeAllWithRetry(buildRoot); err != nil {
		return fmt.Errorf("reset LuaJIT build directory: %w", err)
	}
	sourceFiles, err := trackedSourceFiles(sourceRoot)
	if err != nil {
		return err
	}
	if err := copyTrackedSources(sourceRoot, buildRoot, sourceFiles); err != nil {
		return fmt.Errorf("prepare pinned LuaJIT source: %w", err)
	}
	sourceDir := filepath.Join(buildRoot, "src")
	if goos == "windows" {
		err = buildWindows(sourceDir)
	} else {
		err = buildDarwin(sourceDir, goarch)
	}
	if err != nil {
		return err
	}
	executableName := "luajit"
	if goos == "windows" {
		executableName += ".exe"
	}
	builtExecutable := filepath.Join(sourceDir, executableName)
	if err := copyFile(builtExecutable, filepath.Join(stagingRoot, executableName)); err != nil {
		return fmt.Errorf("stage LuaJIT executable: %w", err)
	}
	if err := copyLuaFiles(filepath.Join(sourceDir, "jit"), filepath.Join(stagingRoot, "jit")); err != nil {
		return fmt.Errorf("stage LuaJIT modules: %w", err)
	}
	if err := copyFile(filepath.Join(sourceRoot, "COPYRIGHT"), filepath.Join(stagingRoot, "COPYRIGHT")); err != nil {
		return fmt.Errorf("stage LuaJIT license: %w", err)
	}
	metadata := fmt.Sprintf("%s\nrevision=%s\ncompatibility_define=%s\nbuild_mode=static\n", lock.Name, lock.Revision, lock.CompatibilityDefine)
	if err := os.WriteFile(filepath.Join(stagingRoot, "REVISION.txt"), []byte(metadata), 0o644); err != nil {
		return fmt.Errorf("write LuaJIT revision metadata: %w", err)
	}
	return nil
}

func removeAllWithRetry(path string) error {
	var err error
	for attempt := range fileOperationRetryAttempts {
		err = os.RemoveAll(path)
		if err == nil {
			return nil
		}
		if !storage.RetryableFileError(err) || attempt == fileOperationRetryAttempts-1 {
			return err
		}
		time.Sleep(time.Duration(attempt+1) * fileOperationRetryBackoff)
	}
	return err
}

func renameWithRetry(source, destination string) error {
	var err error
	for attempt := range fileOperationRetryAttempts {
		err = os.Rename(source, destination)
		if err == nil {
			return nil
		}
		if !storage.RetryableFileError(err) || attempt == fileOperationRetryAttempts-1 {
			return err
		}
		time.Sleep(time.Duration(attempt+1) * fileOperationRetryBackoff)
	}
	return err
}

func readLock(path string) (lockFile, error) {
	contents, err := os.ReadFile(path)
	if err != nil {
		return lockFile{}, fmt.Errorf("read LuaJIT dependency lock: %w", err)
	}
	var lock lockFile
	if err := json.Unmarshal(contents, &lock); err != nil {
		return lockFile{}, fmt.Errorf("parse LuaJIT dependency lock: %w", err)
	}
	if lock.Name == "" || lock.Repository == "" || lock.Revision == "" || lock.CompatibilityDefine != "LUAJIT_ENABLE_LUA52COMPAT" {
		return lockFile{}, errors.New("LuaJIT dependency lock is incomplete or has unexpected compatibility flags")
	}
	return lock, nil
}

func ensurePinnedSource(sourceRoot string, lock lockFile) error {
	cloned := false
	if _, err := os.Stat(filepath.Join(sourceRoot, ".git")); errors.Is(err, os.ErrNotExist) {
		if _, statErr := os.Stat(sourceRoot); statErr == nil {
			return fmt.Errorf("LuaJIT source directory exists without Git metadata: %s", sourceRoot)
		}
		if err := os.MkdirAll(filepath.Dir(sourceRoot), 0o755); err != nil {
			return fmt.Errorf("create LuaJIT source cache: %w", err)
		}
		command := exec.Command("git", "clone", "--filter=blob:none", "--no-checkout", lock.Repository, sourceRoot)
		if output, err := command.CombinedOutput(); err != nil {
			return fmt.Errorf("clone pinned LuaJIT source: %w: %s", err, strings.TrimSpace(string(output)))
		}
		cloned = true
	} else if err != nil {
		return fmt.Errorf("inspect LuaJIT source cache: %w", err)
	}
	current, err := gitOutput(sourceRoot, "rev-parse", "HEAD")
	if err != nil && !cloned {
		return err
	}
	if err != nil || current != lock.Revision {
		if err := gitRun(sourceRoot, "fetch", "--depth", "1", "origin", lock.Revision); err != nil {
			return fmt.Errorf("fetch pinned LuaJIT revision %s: %w", lock.Revision, err)
		}
		if err := gitRun(sourceRoot, "checkout", "--force", "--detach", lock.Revision); err != nil {
			return fmt.Errorf("select pinned LuaJIT revision: %w", err)
		}
	}
	current, err = gitOutput(sourceRoot, "rev-parse", "HEAD")
	if err != nil {
		return err
	}
	if current != lock.Revision {
		return fmt.Errorf("LuaJIT source revision mismatch: expected %s, got %s", lock.Revision, current)
	}
	dirty, err := gitOutput(sourceRoot, "status", "--porcelain", "--untracked-files=no")
	if err != nil {
		return err
	}
	if dirty != "" {
		return errors.New("pinned LuaJIT checkout has modified tracked files")
	}
	return nil
}

func gitOutput(directory string, args ...string) (string, error) {
	commandArgs := append([]string{"-C", directory}, args...)
	command := exec.Command("git", commandArgs...)
	var output strings.Builder
	var diagnostic strings.Builder
	command.Stdout = &output
	command.Stderr = &diagnostic
	err := command.Run()
	if err != nil {
		return "", fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(diagnostic.String()))
	}
	return strings.TrimSpace(output.String()), nil
}

func gitRun(directory string, args ...string) error {
	_, err := gitOutput(directory, args...)
	return err
}

func trackedSourceFiles(sourceRoot string) ([]string, error) {
	output, err := gitOutput(sourceRoot, "ls-files", "-z")
	if err != nil {
		return nil, err
	}
	files := strings.Split(output, "\x00")
	if len(files) > 0 && files[len(files)-1] == "" {
		files = files[:len(files)-1]
	}
	return files, nil
}

func copyTrackedSources(sourceRoot, destinationRoot string, files []string) error {
	for _, relative := range files {
		if relative == "" || filepath.IsAbs(relative) || strings.Contains(relative, "..") {
			return fmt.Errorf("unsafe tracked LuaJIT source path %q", relative)
		}
		if err := copyFile(filepath.Join(sourceRoot, relative), filepath.Join(destinationRoot, relative)); err != nil {
			return fmt.Errorf("copy %s: %w", relative, err)
		}
	}
	return nil
}

func buildWindows(sourceDir string) error {
	if runtime.GOOS != "windows" {
		return errors.New("building Windows LuaJIT requires MSVC on Windows")
	}
	var script strings.Builder
	script.WriteString("@echo off\r\n")
	if os.Getenv("INCLUDE") != "" {
		script.WriteString("set \"CL=/MT\"\r\n")
	} else {
		devCommand, err := findVsDevCmd()
		if err != nil {
			return err
		}
		script.WriteString(fmt.Sprintf("call \"%s\" -arch=x64 -host_arch=x64 -no_logo\r\n", devCommand))
		script.WriteString("if errorlevel 1 exit /b %errorlevel%\r\n")
		script.WriteString("set \"CL=/MT\"\r\n")
	}
	script.WriteString("call msvcbuild.bat lua52compat static\r\n")
	script.WriteString("exit /b %errorlevel%\r\n")
	buildScript := filepath.Join(sourceDir, "build_luajit.cmd")
	if err := os.WriteFile(buildScript, []byte(script.String()), 0o600); err != nil {
		return fmt.Errorf("write MSVC build script: %w", err)
	}
	command := exec.Command("cmd.exe", "/d", "/c", "build_luajit.cmd")
	command.Dir = sourceDir
	command.Stdout = os.Stdout
	command.Stderr = os.Stderr
	if err := command.Run(); err != nil {
		return fmt.Errorf("build LuaJIT with MSVC: %w", err)
	}
	return nil
}

func findVsDevCmd() (string, error) {
	if configured := os.Getenv("NONOKA_VSDEVCMD"); configured != "" {
		if _, err := os.Stat(configured); err != nil {
			return "", fmt.Errorf("NONOKA_VSDEVCMD is unavailable: %w", err)
		}
		return configured, nil
	}
	if installation := os.Getenv("VSINSTALLDIR"); installation != "" {
		candidate := filepath.Join(installation, "Common7", "Tools", "VsDevCmd.bat")
		if _, err := os.Stat(candidate); err == nil {
			return candidate, nil
		}
	}
	programRoots := []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles")}
	for _, root := range programRoots {
		if root == "" {
			continue
		}
		vswhere := filepath.Join(root, "Microsoft Visual Studio", "Installer", "vswhere.exe")
		if _, err := os.Stat(vswhere); err == nil {
			command := exec.Command(vswhere, "-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath")
			if output, runErr := command.Output(); runErr == nil {
				candidate := filepath.Join(strings.TrimSpace(string(output)), "Common7", "Tools", "VsDevCmd.bat")
				if _, statErr := os.Stat(candidate); statErr == nil {
					return candidate, nil
				}
			}
		}
		patterns := []string{
			filepath.Join(root, "Microsoft Visual Studio", "*", "BuildTools", "Common7", "Tools", "VsDevCmd.bat"),
			filepath.Join(root, "Microsoft Visual Studio", "2022", "BuildTools", "Common7", "Tools", "VsDevCmd.bat"),
		}
		for _, pattern := range patterns {
			matches, _ := filepath.Glob(pattern)
			for index := len(matches) - 1; index >= 0; index-- {
				if _, err := os.Stat(matches[index]); err == nil {
					return matches[index], nil
				}
			}
		}
	}
	return "", errors.New("Visual Studio Build Tools with the x64 C/C++ workload are required; set NONOKA_VSDEVCMD to VsDevCmd.bat")
}

func buildDarwin(sourceDir, goarch string) error {
	if runtime.GOOS != "darwin" {
		return errors.New("building macOS LuaJIT requires the native macOS SDK and clang")
	}
	arch := map[string]string{"amd64": "x86_64", "arm64": "arm64"}[goarch]
	if arch == "" {
		return fmt.Errorf("unsupported macOS LuaJIT architecture %s", goarch)
	}
	clean := exec.Command("make", "clean")
	clean.Dir = sourceDir
	if output, err := clean.CombinedOutput(); err != nil {
		return fmt.Errorf("clean LuaJIT source: %w: %s", err, strings.TrimSpace(string(output)))
	}
	arguments := []string{
		"BUILDMODE=static",
		"CC=clang",
		"HOST_CC=clang",
		"TARGET_SYS=Darwin",
		"TARGET_FLAGS=-arch " + arch,
		"MACOSX_DEPLOYMENT_TARGET=12.0",
		"XCFLAGS=-DLUAJIT_ENABLE_LUA52COMPAT",
	}
	command := exec.Command("make", arguments...)
	command.Dir = sourceDir
	command.Stdout = os.Stdout
	command.Stderr = os.Stderr
	if err := command.Run(); err != nil {
		return fmt.Errorf("build LuaJIT for macOS/%s: %w", goarch, err)
	}
	return nil
}

func verifyBuiltRuntime(executable string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, executable, "-E", "-e", compatibilityProbe)
	output, err := command.CombinedOutput()
	if err != nil {
		return fmt.Errorf("built LuaJIT failed its Lua 5.2/FFI behavior probe: %w: %s", err, strings.TrimSpace(string(output)))
	}
	if !strings.Contains(string(output), "luajit-automation-profile-ok") {
		return fmt.Errorf("built LuaJIT did not confirm the required compatibility profile: %q", string(output))
	}
	return nil
}

func copyLuaFiles(sourceRoot, destinationRoot string) error {
	return filepath.WalkDir(sourceRoot, func(source string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if source == sourceRoot || entry.IsDir() || !entry.Type().IsRegular() || strings.ToLower(filepath.Ext(entry.Name())) != ".lua" {
			return nil
		}
		relative, err := filepath.Rel(sourceRoot, source)
		if err != nil {
			return err
		}
		return copyFile(source, filepath.Join(destinationRoot, relative))
	})
}

func copyFile(source, destination string) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("source is not a regular file: %s", source)
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		return err
	}
	contents, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	mode := fs.FileMode(0o644)
	if info.Mode()&0o111 != 0 {
		mode = 0o755
	}
	return os.WriteFile(destination, contents, mode)
}

func requireChildPath(root, child string) error {
	resolvedRoot, err := filepath.Abs(root)
	if err != nil {
		return err
	}
	resolvedChild, err := filepath.Abs(child)
	if err != nil {
		return err
	}
	relative, err := filepath.Rel(resolvedRoot, resolvedChild)
	if err != nil {
		return err
	}
	if relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) || filepath.IsAbs(relative) {
		return fmt.Errorf("refusing to modify path outside tool directory: %s", resolvedChild)
	}
	return nil
}
