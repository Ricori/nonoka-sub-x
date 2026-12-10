package app

import (
	"embed"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/managedtools"
)

// withoutBundledResources makes a test see a source-only build: a local build
// leaves the staged sidecar and engines embedded in the test binary too.
func withoutBundledResources(t *testing.T) {
	t.Helper()
	staged := bundledResources
	bundledResources = embed.FS{}
	t.Cleanup(func() { bundledResources = staged })
}

func TestSidecarConfigHonoursExplicitPaths(t *testing.T) {
	withoutBundledResources(t)
	root := t.TempDir()
	script := filepath.Join(root, "run.py")
	engines := filepath.Join(root, "engines")
	data := filepath.Join(root, "tasks")
	if err := os.WriteFile(script, []byte("# fixture\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(engines, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv(managedtools.PythonEnvironment, "fixture-python")
	t.Setenv(scriptEnvironment, script)
	t.Setenv(enginesEnvironment, engines)
	t.Setenv(dataEnvironment, data)

	config, err := SidecarConfig()
	if err != nil {
		t.Fatalf("resolve config: %v", err)
	}
	if config.Executable != "fixture-python" || config.Args[0] != script || config.Args[2] != data ||
		config.Args[3] != "--engines" || config.Args[4] != engines {
		t.Fatalf("unexpected config: %#v", config)
	}
}

func TestSidecarConfigStartsWithoutEnginePackages(t *testing.T) {
	withoutBundledResources(t)
	root := t.TempDir()
	script := filepath.Join(root, "run.py")
	if err := os.WriteFile(script, []byte("# fixture\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(root)
	t.Setenv(managedtools.PythonEnvironment, "fixture-python")
	t.Setenv(scriptEnvironment, script)
	t.Setenv(enginesEnvironment, "")
	t.Setenv(dataEnvironment, filepath.Join(root, "tasks"))

	config, err := SidecarConfig()
	if err != nil {
		t.Fatalf("a missing engines directory must not stop the sidecar: %v", err)
	}
	for _, argument := range config.Args {
		if argument == "--engines" || argument == "--vendor" {
			t.Fatalf("passed %s with no engines directory: %v", argument, config.Args)
		}
	}
}

func TestFirstUsableExecutablePrefersBundledRuntime(t *testing.T) {
	root := t.TempDir()
	bundled := filepath.Join(root, "python")
	if err := os.WriteFile(bundled, []byte("fixture"), 0o700); err != nil {
		t.Fatal(err)
	}
	usable := func(string) bool { return true }
	if got := firstUsableExecutable(usable, filepath.Join(root, "missing"), bundled); got != bundled {
		t.Fatalf("expected bundled runtime %q, got %q", bundled, got)
	}
}

// An interpreter without httpx/pydantic starts a sidecar that answers requests
// but cannot build its provisioner, which is how the runtime page ended up with
// every button disabled and no way to install the managed Python.
func TestFirstUsableExecutableSkipsInterpretersMissingDependencies(t *testing.T) {
	root := t.TempDir()
	bare := filepath.Join(root, "bare-python")
	equipped := filepath.Join(root, "equipped-python")
	for _, path := range []string{bare, equipped} {
		if err := os.WriteFile(path, []byte("fixture"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	usable := func(candidate string) bool { return candidate == equipped }
	if got := firstUsableExecutable(usable, bare, equipped); got != equipped {
		t.Fatalf("expected the equipped interpreter %q, got %q", equipped, got)
	}
	if got := firstUsableExecutable(func(string) bool { return false }, bare); got != "" {
		t.Fatalf("expected no interpreter, got %q", got)
	}
}

// A usable system Python on PATH must not stand in for Nonoka X's own.
func TestFirstUsableExecutableIgnoresSystemPython(t *testing.T) {
	directory := t.TempDir()
	for _, name := range []string{"python3.12", "python3", "python", "python.exe"} {
		if err := os.WriteFile(filepath.Join(directory, name), []byte("fixture"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", directory)
	if got := firstUsableExecutable(func(string) bool { return true }, filepath.Join(directory, "missing")); got != "" {
		t.Fatalf("expected no interpreter, got %q", got)
	}
}

func TestInterpreterProbeRejectsSomethingThatIsNotAnInterpreter(t *testing.T) {
	fake := filepath.Join(t.TempDir(), "python")
	if err := os.WriteFile(fake, []byte("not an interpreter"), 0o700); err != nil {
		t.Fatal(err)
	}
	if interpreterCanRunSidecar(fake) {
		t.Fatal("a file that cannot be executed was accepted as an interpreter")
	}
}

// Only 3.12.x is accepted. Any other interpreter that happens to carry httpx and
// pydantic — 3.11 as much as 3.13 — must still hand over to the managed Python.
func TestInterpreterProbeScriptPinsTheExactVersion(t *testing.T) {
	for _, fragment := range []string{"sys.version_info[:2] == (3, 12)", "import httpx, pydantic"} {
		if !strings.Contains(interpreterProbeScript, fragment) {
			t.Fatalf("probe script lost %q: %s", fragment, interpreterProbeScript)
		}
	}
}

// Bundled interpreters are not topped up by TopUpLauncher, so
// they must carry opencc and (on Windows) tzdata as well; otherwise LLM test /
// correction fails on ZoneInfo("America/Los_Angeles").
func TestFullInterpreterProbeScriptRequiresHarnessPackages(t *testing.T) {
	for _, fragment := range []string{
		"sys.version_info[:2] == (3, 12)",
		"import httpx, pydantic, opencc, zstandard",
		"tzdata",
	} {
		if !strings.Contains(fullInterpreterProbeScript, fragment) {
			t.Fatalf("full probe script lost %q: %s", fragment, fullInterpreterProbeScript)
		}
	}
}

func TestFirstConfiguredPathPreservesAbsoluteCandidate(t *testing.T) {
	root := t.TempDir()
	candidate := filepath.Join(root, "resource.py")
	if err := os.WriteFile(candidate, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	const environment = "NONOKA_TEST_RESOURCE_PATH"
	t.Setenv(environment, "")
	if got := firstConfiguredPath(environment, filepath.Join(root, "working"), candidate); got != candidate {
		t.Fatalf("expected absolute candidate %q, got %q", candidate, got)
	}
}

func TestPlatformDataDirectoryUsesNonokaXApplicationDataRoot(t *testing.T) {
	windowsRoot := filepath.Join("C:", "Users", "chika", "AppData", "Roaming")
	windows, err := platformDataDirectory("windows", windowsRoot, "")
	if err != nil || windows != filepath.Join(windowsRoot, "Nonoka X") {
		t.Fatalf("windows data directory = %q, %v", windows, err)
	}
	mac, err := platformDataDirectory("darwin", "", "/Users/chika")
	expectedMac := filepath.Join("/Users/chika", "Library", "Application Support", "Nonoka X")
	if err != nil || mac != expectedMac {
		t.Fatalf("macOS data directory = %q, %v", mac, err)
	}
	if _, err := platformDataDirectory("linux", "", "/home/chika"); err == nil {
		t.Fatal("unsupported desktop platform was accepted")
	}
}

func TestRetryFileOperationRetriesRetryableErrorsAndStopsOnFatal(t *testing.T) {
	originalAttempts, originalBackoff := fileOpRetryAttempts, fileOpRetryBackoff
	t.Cleanup(func() {
		fileOpRetryAttempts = originalAttempts
		fileOpRetryBackoff = originalBackoff
	})
	fileOpRetryAttempts = 4
	fileOpRetryBackoff = time.Millisecond

	calls := 0
	if err := retryFileOperation(func() error {
		calls++
		if calls < 3 {
			return &os.PathError{Op: "rename", Path: "launcher.staging", Err: fs.ErrPermission}
		}
		return nil
	}); err != nil {
		t.Fatalf("expected retryable error to succeed on attempt 3, got %v", err)
	}
	if calls != 3 {
		t.Fatalf("calls = %d, want 3", calls)
	}

	calls = 0
	fatal := &os.PathError{Op: "rename", Path: "launcher.staging", Err: os.ErrNotExist}
	if err := retryFileOperation(func() error {
		calls++
		return fatal
	}); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected non-retryable error, got %v", err)
	}
	if calls != 1 {
		t.Fatalf("non-retryable error should not retry: calls = %d", calls)
	}
}

func TestRenameAndRemoveAllRetryWhileFileInsideDirectoryIsLocked(t *testing.T) {
	root := t.TempDir()
	staging := filepath.Join(root, "launcher.staging")
	launcher := filepath.Join(root, "launcher")
	if err := os.MkdirAll(filepath.Join(staging, "Scripts"), 0o700); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(staging, "Scripts", "python.exe")
	if err := os.WriteFile(binary, []byte("fixture"), 0o700); err != nil {
		t.Fatal(err)
	}

	handle, err := os.OpenFile(binary, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		time.Sleep(150 * time.Millisecond)
		_ = handle.Close()
	}()

	if err := renamePathWithRetry(staging, launcher); err != nil {
		t.Fatalf("renamePathWithRetry failed: %v", err)
	}
	movedBinary := filepath.Join(launcher, "Scripts", "python.exe")
	if _, err := os.Stat(movedBinary); err != nil {
		t.Fatalf("expected moved binary: %v", err)
	}

	handle, err = os.OpenFile(movedBinary, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		time.Sleep(150 * time.Millisecond)
		_ = handle.Close()
	}()

	if err := removeAllWithRetry(launcher); err != nil {
		t.Fatalf("removeAllWithRetry failed: %v", err)
	}
	if _, err := os.Stat(launcher); !os.IsNotExist(err) {
		t.Fatalf("expected launcher to be removed, err = %v", err)
	}
}

