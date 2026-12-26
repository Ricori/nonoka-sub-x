package automation

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestRunScriptRestrictsFilesProcessesAndFFIByDefault(t *testing.T) {
	service := newTestService(t)
	scriptDirectory := t.TempDir()
	entry := filepath.Join(scriptDirectory, "sandbox.lua")
	writeLua(t, entry, `
assert(io == nil, "file library must be unavailable")
assert(type(os) == "table" and os.execute == nil, "process execution must be unavailable")
assert(debug == nil, "debug library must be unavailable")
assert(package == nil, "native module loading must be unavailable")
assert(loadfile == nil and dofile == nil, "unrestricted file loaders must be unavailable")

local ffiOk = pcall(require, "ffi")
assert(not ffiOk, "FFI must be unavailable")
for _, name in ipairs({"io", "os", "debug", "package"}) do
  local available = pcall(require, name)
  assert(not available, name .. " must not be recoverable with require")
end
local processOk = pcall(function() os.execute("exit 0") end)
assert(not processOk, "a sandboxed script must not spawn a process")
local fileOk = pcall(function() io.open("outside.txt", "r") end)
assert(not fileOk, "a sandboxed script must not open arbitrary files")

include("helper.lua")
assert(helperLoaded == "included")
local traversalOk, traversalError = pcall(include, "../outside.lua")
assert(not traversalOk and string.find(tostring(traversalError), "sandbox", 1, true))
local pluginOk = pcall(include, "sample.nonoka-plugin/main.lua")
assert(not pluginOk, "NNK plugin package Lua entered the Automation bundle")
assert(type(table.unpack) == "function" and type(table.pack) == "function")
print("sandbox-policy-ok")
`)
	writeLua(t, filepath.Join(scriptDirectory, "helper.lua"), `helperLoaded = "included"`)
	pluginDirectory := filepath.Join(scriptDirectory, "sample.nonoka-plugin")
	if err := os.MkdirAll(pluginDirectory, 0o700); err != nil {
		t.Fatal(err)
	}
	writeLua(t, filepath.Join(pluginDirectory, "main.lua"), `pluginPackageLoaded = true`)
	writeLua(t, filepath.Join(filepath.Dir(scriptDirectory), "outside.lua"), `error("outside include executed")`)

	result, err := service.RunScript(entry)
	if err != nil {
		t.Fatalf("run sandbox script: %v; output=%q", err, result.Stdout)
	}
	if result.Trusted {
		t.Fatal("script ran with full trust without an explicit grant")
	}
	if !strings.Contains(result.Stdout, "sandbox-policy-ok") {
		t.Fatalf("sandbox script did not finish its policy checks: %q", result.Stdout)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(scriptDirectory), "outside-ran.txt")); !os.IsNotExist(err) {
		t.Fatalf("sandbox traversed its include root: stat error=%v", err)
	}
}

func TestTrustIsPerScriptAndRevocable(t *testing.T) {
	service := newTestService(t)
	scriptDirectory := t.TempDir()
	trustedScript := filepath.Join(scriptDirectory, "trusted.lua")
	siblingScript := filepath.Join(scriptDirectory, "sibling.lua")
	writeLua(t, trustedScript, `
if io and os and os.execute then
  local ffi = require("ffi")
  ffi.cdef[[typedef struct { int value; } automation_probe;]]
  assert(ffi.new("automation_probe[1]")[0].value == 0)
  local result = os.execute("exit 0")
  assert(result == true or result == 0)
  local output = assert(io.open("trusted-write.txt", "w"))
  output:write("trusted")
  output:close()
  print("trusted-capabilities-ok")
else
  assert(io == nil)
  assert(type(os) == "table" and os.execute == nil)
  assert(not pcall(require, "ffi"))
  print("sandbox-after-revoke")
end
`)
	writeLua(t, siblingScript, `
assert(io == nil)
assert(type(os) == "table" and os.execute == nil)
assert(not pcall(require, "ffi"))
print("sibling-sandboxed")
`)

	trustedInfo, err := service.GrantTrust(trustedScript)
	if err != nil {
		t.Fatalf("grant trust to one script: %v", err)
	}
	if !trustedInfo.Trusted {
		t.Fatal("explicit trust grant was not recorded")
	}
	if trustedInfo.ID == "" {
		t.Fatal("trusted script has no stable identity")
	}

	trustedResult, err := service.RunScript(trustedScript)
	if err != nil {
		t.Fatalf("run explicitly trusted script: %v; output=%q; stderr=%q", err, trustedResult.Stdout, trustedResult.Stderr)
	}
	if !trustedResult.Trusted || !strings.Contains(trustedResult.Stdout, "trusted-capabilities-ok") {
		t.Fatalf("trusted script did not receive its granted capabilities: %+v", trustedResult)
	}
	if _, err := os.Stat(filepath.Join(scriptDirectory, "trusted-write.txt")); err != nil {
		t.Fatalf("trusted script could not write its working directory: %v", err)
	}

	siblingResult, err := service.RunScript(siblingScript)
	if err != nil {
		t.Fatalf("run untrusted sibling: %v; output=%q; stderr=%q", err, siblingResult.Stdout, siblingResult.Stderr)
	}
	if siblingResult.Trusted || !strings.Contains(siblingResult.Stdout, "sibling-sandboxed") {
		t.Fatalf("trust leaked to a sibling script: %+v", siblingResult)
	}

	if err := service.RevokeTrust(trustedInfo.ID); err != nil {
		t.Fatalf("revoke script trust: %v", err)
	}
	updatedInfo, err := service.InspectScript(trustedScript)
	if err != nil {
		t.Fatalf("inspect revoked script: %v", err)
	}
	if updatedInfo.Trusted {
		t.Fatal("revoked script still reports full trust")
	}
	resultAfterRevoke, err := service.RunScript(trustedScript)
	if err != nil {
		t.Fatalf("run script after revocation: %v; output=%q; stderr=%q", err, resultAfterRevoke.Stdout, resultAfterRevoke.Stderr)
	}
	if resultAfterRevoke.Trusted || !strings.Contains(resultAfterRevoke.Stdout, "sandbox-after-revoke") {
		t.Fatalf("revoked script did not return to the sandbox: %+v", resultAfterRevoke)
	}
}

func TestRevokingTrustStopsTheActiveScriptProcess(t *testing.T) {
	service := newTestService(t)
	scriptDirectory := t.TempDir()
	entry := filepath.Join(scriptDirectory, "long-running.lua")
	writeLua(t, entry, `
local ready = assert(io.open("started", "w"))
ready:close()
while true do end
`)
	info, err := service.GrantTrust(entry)
	if err != nil {
		t.Fatalf("grant trust: %v", err)
	}
	type runOutcome struct {
		result RunResult
		err    error
	}
	done := make(chan runOutcome, 1)
	go func() {
		result, runErr := service.RunScript(entry)
		done <- runOutcome{result: result, err: runErr}
	}()

	readyPath := filepath.Join(scriptDirectory, "started")
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(readyPath); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("trusted script did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := service.RevokeTrust(info.ID); err != nil {
		t.Fatalf("revoke active script: %v", err)
	}
	select {
	case outcome := <-done:
		if outcome.err == nil {
			t.Fatalf("revoked script process was not terminated: %+v", outcome.result)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("revoked script process remained active")
	}
}

func TestRevokingReplacementGrantStopsRunsFromSupersededBundle(t *testing.T) {
	service := newTestService(t)
	scriptDirectory := t.TempDir()
	entry := filepath.Join(scriptDirectory, "changing.lua")
	writeLua(t, entry, `
local ready = assert(io.open("started", "w"))
ready:close()
while true do end
`)
	firstGrant, err := service.GrantTrust(entry)
	if err != nil {
		t.Fatalf("grant initial bundle trust: %v", err)
	}
	type runOutcome struct {
		result RunResult
		err    error
	}
	done := make(chan runOutcome, 1)
	go func() {
		result, runErr := service.RunScript(entry)
		done <- runOutcome{result: result, err: runErr}
	}()
	defer func() { _ = service.StopAll() }()

	waitForTestFile(t, filepath.Join(scriptDirectory, "started"), "initial trusted bundle did not start")
	writeLua(t, entry, `print("replacement bundle")`)
	secondGrant, err := service.GrantTrust(entry)
	if err != nil {
		t.Fatalf("grant replacement bundle trust: %v", err)
	}
	if firstGrant.ID == secondGrant.ID {
		t.Fatal("editing the trusted bundle did not change its identity")
	}
	if err := service.RevokeTrust(secondGrant.ID); err != nil {
		t.Fatalf("revoke replacement bundle trust: %v", err)
	}
	select {
	case outcome := <-done:
		if outcome.err == nil || !outcome.result.Trusted {
			t.Fatalf("revoking the current grant did not stop the superseded trusted run: %+v, err=%v", outcome.result, outcome.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("superseded trusted run remained active after revocation")
	}
}

func TestStopAllTerminatesRunsAndClosesTheService(t *testing.T) {
	service := newTestService(t)
	scriptDirectory := t.TempDir()
	entry := filepath.Join(scriptDirectory, "service-shutdown.lua")
	writeLua(t, entry, `
local ready = assert(io.open("started", "w"))
ready:close()
while true do end
`)
	if _, err := service.GrantTrust(entry); err != nil {
		t.Fatalf("grant fixture trust: %v", err)
	}
	type runOutcome struct {
		result RunResult
		err    error
	}
	done := make(chan runOutcome, 1)
	go func() {
		result, runErr := service.RunScript(entry)
		done <- runOutcome{result: result, err: runErr}
	}()

	readyPath := filepath.Join(scriptDirectory, "started")
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(readyPath); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("trusted script did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := service.StopAll(); err != nil {
		t.Fatalf("stop Automation runs during shutdown: %v", err)
	}
	select {
	case outcome := <-done:
		if outcome.err == nil {
			t.Fatalf("service shutdown did not terminate the script process: %+v", outcome.result)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Automation script remained active after service shutdown")
	}
	if _, err := service.RunScript(entry); err == nil || !strings.Contains(err.Error(), "shutting down") {
		t.Fatalf("service accepted a new run after shutdown: %v", err)
	}
}

func TestFailedScriptCannotLeakStateIntoTheNextRun(t *testing.T) {
	service := newTestService(t)
	scriptDirectory := t.TempDir()
	failingScript := filepath.Join(scriptDirectory, "failure.lua")
	cleanScript := filepath.Join(scriptDirectory, "clean.lua")
	writeLua(t, failingScript, `_G.automationFixtureGlobal = "must not survive"; error("fixture failure")`)
	writeLua(t, cleanScript, `
assert(automationFixtureGlobal == nil, "a prior script state leaked into this run")
assert(io == nil and debug == nil and package == nil)
print("fresh-state-after-failure")
`)
	if _, err := service.RunScript(failingScript); err == nil {
		t.Fatal("failing script unexpectedly completed")
	}
	result, err := service.RunScript(cleanScript)
	if err != nil {
		t.Fatalf("run independent script after failure: %v; output=%q", err, result.Stdout)
	}
	if result.Trusted || !strings.Contains(result.Stdout, "fresh-state-after-failure") {
		t.Fatalf("second script did not run in a fresh sandbox state: %+v", result)
	}
}

func TestEditingScriptBundleInvalidatesItsTrustGrant(t *testing.T) {
	service := newTestServiceWithoutRuntime(t)
	scriptDirectory := t.TempDir()
	entry := filepath.Join(scriptDirectory, "main.lua")
	helper := filepath.Join(scriptDirectory, "helper.lua")
	writeLua(t, entry, `include("helper.lua")`)
	writeLua(t, helper, `return "v1"`)
	granted, err := service.GrantTrust(entry)
	if err != nil {
		t.Fatalf("grant trust: %v", err)
	}
	writeLua(t, helper, `return "v2"`)
	current, err := service.InspectScript(entry)
	if err != nil {
		t.Fatalf("inspect edited bundle: %v", err)
	}
	if current.ID == granted.ID || current.Trusted {
		t.Fatalf("edited Lua bundle inherited trust: before=%+v after=%+v", granted, current)
	}
}

func TestTrustedIncludeAndRequireUseHashedBundleSnapshot(t *testing.T) {
	service := newTestService(t)
	scriptDirectory := t.TempDir()
	entry := filepath.Join(scriptDirectory, "main.lua")
	helper := filepath.Join(scriptDirectory, "helper.lua")
	writeLua(t, entry, `
local ready = assert(io.open("started", "w"))
ready:close()
while true do
  local release = io.open("continue", "r")
  if release then release:close(); break end
end
local included = include("helper.lua")
local required = require("helper")
assert(included == "bundle-v1", "include loaded the mutable source instead of the trusted snapshot")
assert(required == "bundle-v1", "require loaded the mutable source instead of the trusted snapshot")
local lateRequireOk = pcall(require, "latehelper")
assert(not lateRequireOk, "require loaded a dependency added after the trusted bundle was hashed")
print("trusted-bundle-snapshot-ok")
`)
	writeLua(t, helper, `return "bundle-v1"`)
	if _, err := service.GrantTrust(entry); err != nil {
		t.Fatalf("grant bundle snapshot trust: %v", err)
	}
	type runOutcome struct {
		result RunResult
		err    error
	}
	done := make(chan runOutcome, 1)
	go func() {
		result, runErr := service.RunScript(entry)
		done <- runOutcome{result: result, err: runErr}
	}()
	defer func() { _ = service.StopAll() }()

	waitForTestFile(t, filepath.Join(scriptDirectory, "started"), "trusted snapshot fixture did not start")
	writeLua(t, helper, `return "mutable-source-v2"`)
	writeLua(t, filepath.Join(scriptDirectory, "latehelper.lua"), `return "unapproved-late-module"`)
	writeLua(t, filepath.Join(scriptDirectory, "continue"), "continue")
	select {
	case outcome := <-done:
		if outcome.err != nil {
			t.Fatalf("run trusted snapshot fixture: %v; output=%q; stderr=%q", outcome.err, outcome.result.Stdout, outcome.result.Stderr)
		}
		if !outcome.result.Trusted || !strings.Contains(outcome.result.Stdout, "trusted-bundle-snapshot-ok") {
			t.Fatalf("trusted dependency did not execute from the approved snapshot: %+v", outcome.result)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("trusted snapshot fixture did not finish")
	}
}

func TestNNKPluginDescriptorCannotBeLoadedAsAutomation(t *testing.T) {
	service := newTestServiceWithoutRuntime(t)
	pluginDescriptor := filepath.Join(t.TempDir(), "sample.nonoka-plugin")
	writeLua(t, pluginDescriptor, `error("NNK plugin descriptor executed as Lua")`)
	if _, err := service.InspectScript(pluginDescriptor); err == nil {
		t.Fatal("NNK .nonoka-plugin descriptor was accepted as Lua Automation")
	}
	if _, err := service.RunScript(pluginDescriptor); err == nil {
		t.Fatal("NNK .nonoka-plugin descriptor reached the Lua runtime")
	}
	pluginPackage := filepath.Join(t.TempDir(), "sample.nonoka-plugin")
	if err := os.MkdirAll(pluginPackage, 0o700); err != nil {
		t.Fatal(err)
	}
	pluginLua := filepath.Join(pluginPackage, "main.lua")
	writeLua(t, pluginLua, `error("NNK plugin Lua payload executed as Automation")`)
	if _, err := service.InspectScript(pluginLua); err == nil {
		t.Fatal("Lua file inside an NNK .nonoka-plugin package was accepted by Automation")
	}
	if _, err := service.RunScript(pluginLua); err == nil {
		t.Fatal("Lua file inside an NNK .nonoka-plugin package reached the runtime")
	}
}

func TestASSDocumentsAreNotAutomationScripts(t *testing.T) {
	service := newTestServiceWithoutRuntime(t)
	assDocument := filepath.Join(t.TempDir(), "saved-document.ass")
	sideEffect := filepath.Join(filepath.Dir(assDocument), "ass-payload-executed")
	if err := os.WriteFile(assDocument, []byte("[Script Info]\n; os.execute('touch ass-payload-executed')\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := service.InspectScript(assDocument); err == nil {
		t.Fatal("ASS document was accepted by the Automation script inspector")
	}
	if _, err := service.RunScript(assDocument); err == nil {
		t.Fatal("ASS document was accepted by the Automation script runner")
	}
	if _, err := os.Stat(sideEffect); !os.IsNotExist(err) {
		t.Fatalf("saved ASS content executed during inspection: stat error=%v", err)
	}
}

func TestInspectScriptDoesNotExecuteSavedSource(t *testing.T) {
	service := newTestServiceWithoutRuntime(t)
	entry := filepath.Join(t.TempDir(), "inspect-only.lua")
	writeLua(t, entry, `error("inspection executed the saved script")`)
	info, err := service.InspectScript(entry)
	if err != nil {
		t.Fatalf("inspect saved Lua source: %v", err)
	}
	if info.ID == "" || info.Trusted {
		t.Fatalf("inspection returned an invalid default script status: %+v", info)
	}
}

func TestTrustGrantAndRevocationPersistAcrossServiceRestart(t *testing.T) {
	dataDirectory := t.TempDir()
	entry := filepath.Join(t.TempDir(), "persistent.lua")
	writeLua(t, entry, `print("persistent trust fixture")`)
	newService := func() *Service {
		t.Helper()
		service, err := NewService(Config{DataDirectory: dataDirectory})
		if err != nil {
			t.Fatalf("create automation service: %v", err)
		}
		return service
	}

	first := newService()
	granted, err := first.GrantTrust(entry)
	if err != nil {
		t.Fatalf("persist trust grant: %v", err)
	}
	second := newService()
	current, err := second.InspectScript(entry)
	if err != nil {
		t.Fatalf("inspect trust after restart: %v", err)
	}
	if !current.Trusted || current.ID != granted.ID {
		t.Fatalf("grant did not persist for its script identity: %+v", current)
	}
	if err := second.RevokeTrust(granted.ID); err != nil {
		t.Fatalf("persist trust revocation: %v", err)
	}
	third := newService()
	current, err = third.InspectScript(entry)
	if err != nil {
		t.Fatalf("inspect revoked trust after restart: %v", err)
	}
	if current.Trusted {
		t.Fatal("trust revocation did not persist across service restart")
	}
}

func TestRuntimeProbeRecoversAfterRepair(t *testing.T) {
	realDir := testLuaRuntimeDirectory(t)
	tempRuntime := t.TempDir()
	name := "luajit"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	target := filepath.Join(tempRuntime, name)
	if err := os.WriteFile(target, []byte("not-an-executable"), 0o700); err != nil {
		t.Fatal(err)
	}
	service, err := NewService(Config{DataDirectory: t.TempDir(), RuntimeDirectory: tempRuntime})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.runtimeExecutable(); err == nil {
		t.Fatal("corrupt runtime was accepted")
	}
	realBytes, err := os.ReadFile(filepath.Join(realDir, name))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, realBytes, 0o700); err != nil {
		t.Fatal(err)
	}
	if got, err := service.runtimeExecutable(); err != nil || got != target {
		t.Fatalf("repaired runtime failed after transient probe failure: got=%q err=%v", got, err)
	}
}

func TestReloadAllPreservesManualScriptsWhenResourcesFail(t *testing.T) {
	failEnsure := false
	service, err := NewService(Config{
		DataDirectory: t.TempDir(),
		EnsureResources: func() error {
			if failEnsure {
				return os.ErrNotExist
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	manualPath := filepath.Join(t.TempDir(), "manual.lua")
	writeLua(t, manualPath, `aegisub.register_macro("Manual", "", function() end)`)
	service.storeScriptFailure(manualPath, false, os.ErrInvalid)
	failEnsure = true
	scripts := service.ReloadAll()
	var sawManual, sawAeg bool
	for _, item := range scripts {
		if item.Path == manualPath {
			sawManual = true
		}
		if item.Name == "Aeg" && item.Reason != "" {
			sawAeg = true
		}
	}
	if !sawManual || !sawAeg {
		t.Fatalf("ReloadAll lost manual script or Aeg error: %#v", scripts)
	}
}

func newTestService(t *testing.T) *Service {
	t.Helper()
	runtimeDirectory := testLuaRuntimeDirectory(t)
	service, err := NewService(Config{
		DataDirectory:    t.TempDir(),
		RuntimeDirectory: runtimeDirectory,
	})
	if err != nil {
		t.Fatalf("create automation service: %v", err)
	}
	return service
}

func newTestServiceWithoutRuntime(t *testing.T) *Service {
	t.Helper()
	service, err := NewService(Config{DataDirectory: t.TempDir()})
	if err != nil {
		t.Fatalf("create automation service: %v", err)
	}
	return service
}

func testLuaRuntimeDirectory(t *testing.T) string {
	t.Helper()
	if configured := os.Getenv("NONOKA_AUTOMATION_LUAJIT_DIR"); configured != "" {
		return configured
	}
	root, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	candidate := filepath.Join(root, "..", "..", "..", ".tools", "automation-runtime", "bin", runtime.GOOS+"-"+runtime.GOARCH)
	executable := "luajit"
	if runtime.GOOS == "windows" {
		executable += ".exe"
	}
	if _, err := os.Stat(filepath.Join(candidate, executable)); err == nil {
		return candidate
	}
	t.Skipf("LuaJIT runtime is not built for %s/%s; run the desktop automation runtime build task", runtime.GOOS, runtime.GOARCH)
	return ""
}

func waitForTestFile(t *testing.T, path, timeoutMessage string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(path); err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal(timeoutMessage)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func writeLua(t *testing.T, path, source string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(source), 0o600); err != nil {
		t.Fatalf("write Lua fixture %s: %v", path, err)
	}
}
