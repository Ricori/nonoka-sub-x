package automation

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	maxScriptOutputBytes = 1 << 20
	maxScriptSourceBytes = 4 << 20
	maxScriptBundleBytes = 16 << 20
	maxScriptFiles       = 2048
)

var ErrRuntimeUnavailable = errors.New("LuaJIT automation runtime is unavailable")

// Config identifies the private data directory and the staged LuaJIT runtime.
// RuntimeDirectory contains the executable and LuaJIT's trusted jit modules.
type Config struct {
	EnsureResources     func() error
	DataDirectory       string
	RuntimeDirectory    string
	AutomationDirectory string
	EventEmitter        func(name string, payload any)
}

// ScriptInfo is the identity of one exact script bundle. Editing any Lua file
// beside the entry script produces a new ID and requires a fresh trust grant.
type ScriptInfo struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Path        string      `json:"path"`
	Trusted     bool        `json:"trusted"`
	Description string      `json:"description"`
	Author      string      `json:"author"`
	Version     string      `json:"version"`
	Loaded      bool        `json:"loaded"`
	Autoload    bool        `json:"autoload"`
	Reason      string      `json:"reason"`
	Macros      []MacroInfo `json:"macros"`
}

// MacroInfo is the user-visible part of an Automation macro registration.
type MacroInfo struct {
	Name          string `json:"name"`
	Description   string `json:"description"`
	HasValidation bool   `json:"hasValidation"`
	HasActive     bool   `json:"hasActive"`
	Enabled       bool   `json:"enabled"`
	Active        bool   `json:"active"`
	Help          string `json:"help"`
}

// RunResult contains bounded diagnostics from one isolated Lua process.
type RunResult struct {
	ScriptID   string `json:"scriptId"`
	Trusted    bool   `json:"trusted"`
	ExitCode   int    `json:"exitCode"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	OutputJSON string `json:"outputJson"`
}

// Service owns script loading, one-run-per-process isolation, and trust state.
// It deliberately has no hook from ASS import, preview, or NNK plugin loading:
// a script runs only after an explicit RunScript call.
type Service struct {
	ensureResources  func() error
	runtimeDirectory string
	dataDirectory    string
	bundledAutoload  string
	includeRoots     []string
	eventEmitter     func(name string, payload any)
	protocolToken    string
	trust            *trustStore

	mu                  sync.Mutex
	active              map[string]map[uint64]*activeRun
	activeByID          map[string]*activeRun
	scripts             map[string]ScriptInfo
	nextRun             uint64
	shuttingDown        bool
	probeMu             sync.Mutex
	runtimeVerifiedPath string
}

type activeRun struct {
	entryPath  string
	frontendID string
	macroTitle string
	cancel     context.CancelFunc
	done       chan struct{}
	dialogs    map[string]chan DialogResponse
}

func NewService(config Config) (*Service, error) {
	if strings.TrimSpace(config.DataDirectory) == "" {
		return nil, errors.New("automation data directory is required")
	}
	dataDirectory, err := filepath.Abs(config.DataDirectory)
	if err != nil {
		return nil, fmt.Errorf("resolve automation data directory: %w", err)
	}
	if err := os.MkdirAll(filepath.Join(dataDirectory, "automation"), 0o700); err != nil {
		return nil, fmt.Errorf("create automation data directory: %w", err)
	}
	userIncludeDirectory := filepath.Join(dataDirectory, "automation", "include")
	if err := os.MkdirAll(userIncludeDirectory, 0o700); err != nil {
		return nil, fmt.Errorf("create Automation include directory: %w", err)
	}
	userAutoloadDirectory := filepath.Join(dataDirectory, "automation", "autoload")
	if err := os.MkdirAll(userAutoloadDirectory, 0o700); err != nil {
		return nil, fmt.Errorf("create Automation autoload directory: %w", err)
	}
	includeRoots := []string{}
	bundledAutoload := ""
	if root := strings.TrimSpace(config.AutomationDirectory); root != "" {
		resolved, resolveErr := filepath.Abs(root)
		if resolveErr != nil {
			return nil, fmt.Errorf("resolve bundled Automation directory: %w", resolveErr)
		}
		includeRoots = append(includeRoots, filepath.Join(resolved, "include"))
		bundledAutoload = filepath.Join(resolved, "autoload")
	}
	includeRoots = append(includeRoots, userIncludeDirectory)
	runtimeDirectory := strings.TrimSpace(config.RuntimeDirectory)
	if runtimeDirectory != "" {
		runtimeDirectory, err = filepath.Abs(runtimeDirectory)
		if err != nil {
			return nil, fmt.Errorf("resolve LuaJIT runtime directory: %w", err)
		}
	}
	trust, err := newTrustStore(filepath.Join(dataDirectory, "automation", "trust.json"))
	if err != nil {
		return nil, err
	}
	protocolRandom := make([]byte, 24)
	if _, err := rand.Read(protocolRandom); err != nil {
		return nil, fmt.Errorf("initialize Automation protocol: %w", err)
	}
	return &Service{
		runtimeDirectory: runtimeDirectory,
		ensureResources:  config.EnsureResources,
		dataDirectory:    dataDirectory,
		bundledAutoload:  bundledAutoload,
		includeRoots:     includeRoots,
		eventEmitter:     config.EventEmitter,
		protocolToken:    hex.EncodeToString(protocolRandom),
		trust:            trust,
		active:           make(map[string]map[uint64]*activeRun),
		activeByID:       make(map[string]*activeRun),
		scripts:          make(map[string]ScriptInfo),
	}, nil
}

// InspectScript validates an explicit .lua file without executing it.
func (s *Service) InspectScript(path string) (ScriptInfo, error) {
	bundle, err := readScriptBundle(path)
	if err != nil {
		return ScriptInfo{}, err
	}
	info := scriptInfo(bundle)
	s.mu.Lock()
	info.Trusted = s.trust.contains(bundle.id)
	s.mu.Unlock()
	return info, nil
}

// RunScript starts one fresh Lua state in one child process. Scripts are
// sandboxed until a user grants trust for this exact bundle through GrantTrust.
func (s *Service) RunScript(path string) (RunResult, error) {
	bundle, err := readScriptBundle(path)
	if err != nil {
		return RunResult{}, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, runID, trusted, err := s.registerRun(bundle, "", cancel)
	if err != nil {
		return RunResult{}, err
	}
	defer s.finishRun(bundle.id, runID)

	return s.runBundle(ctx, bundle, trusted)
}

// registerRun gives every child process the same shutdown/revocation lifecycle,
// including registration-only inspections that do not publish a macro result.
func (s *Service) registerRun(bundle *scriptBundle, frontendID string, cancel context.CancelFunc) (*activeRun, uint64, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shuttingDown {
		return nil, 0, false, errors.New("Automation service is shutting down")
	}
	s.nextRun++
	runID := s.nextRun
	if frontendID == "" {
		frontendID = fmt.Sprintf("run-%d", runID)
	}
	if s.activeByID[frontendID] != nil {
		return nil, 0, false, errors.New("Automation run ID is already active")
	}
	if s.active[bundle.id] == nil {
		s.active[bundle.id] = make(map[uint64]*activeRun)
	}
	run := &activeRun{
		entryPath: bundle.entryPath, frontendID: frontendID, cancel: cancel,
		done: make(chan struct{}), dialogs: make(map[string]chan DialogResponse),
	}
	s.active[bundle.id][runID] = run
	s.activeByID[frontendID] = run
	return run, runID, s.trust.contains(bundle.id), nil
}

// GrantTrust gives full process, file, and FFI access to one exact script
// bundle. A user interface must call this only after an explicit per-script
// confirmation; any edit to the Lua bundle changes its identity.
func (s *Service) GrantTrust(path string) (ScriptInfo, error) {
	bundle, err := readScriptBundle(path)
	if err != nil {
		return ScriptInfo{}, err
	}
	info := scriptInfo(bundle)
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.trust.grant(info); err != nil {
		return ScriptInfo{}, err
	}
	info.Trusted = true
	key := scriptPathKey(info.Path)
	if current, exists := s.scripts[key]; exists && current.ID == info.ID {
		current.Trusted = true
		s.scripts[key] = current
	}
	return info, nil
}

// RevokeTrust removes one exact grant and terminates any run using it.
func (s *Service) RevokeTrust(scriptID string) error {
	s.mu.Lock()
	record, hasGrant := s.trust.record(scriptID)
	if err := s.trust.revoke(scriptID); err != nil {
		s.mu.Unlock()
		return err
	}
	var active []*activeRun
	for activeID, runs := range s.active {
		for _, run := range runs {
			if activeID == scriptID || (hasGrant && sameScriptPath(run.entryPath, record.Path)) {
				run.cancel()
				active = append(active, run)
			}
		}
	}
	for path, info := range s.scripts {
		if info.ID == scriptID {
			info.Trusted = false
			s.scripts[path] = info
		}
	}
	s.mu.Unlock()
	return waitForRuns(active)
}

// TrustedScripts returns stored grants and marks only the current matching
// script bundle as trusted. Missing or edited files never inherit an old grant.
func (s *Service) TrustedScripts() []ScriptInfo {
	s.mu.Lock()
	records := s.trust.allRecords()
	s.mu.Unlock()
	result := make([]ScriptInfo, 0, len(records))
	for _, record := range records {
		info := ScriptInfo{ID: record.ID, Name: record.Name, Path: record.Path}
		if current, err := readScriptBundle(record.Path); err == nil {
			info.Trusted = current.id == record.ID
		}
		result = append(result, info)
	}
	return result
}

// StopAll cancels every script process owned by the service and waits for the
// process trees to exit. Application shutdown uses this to keep Automation work
// from surviving its host.
func (s *Service) StopAll() error {
	s.mu.Lock()
	s.shuttingDown = true
	var active []*activeRun
	for _, runs := range s.active {
		for _, run := range runs {
			run.cancel()
			active = append(active, run)
		}
	}
	s.mu.Unlock()
	return waitForRuns(active)
}

func (s *Service) finishRun(scriptID string, runID uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	runs := s.active[scriptID]
	if run := runs[runID]; run != nil {
		close(run.done)
		delete(s.activeByID, run.frontendID)
	}
	delete(runs, runID)
	if len(runs) == 0 {
		delete(s.active, scriptID)
	}
}

func scriptInfo(bundle *scriptBundle) ScriptInfo {
	return ScriptInfo{ID: bundle.id, Name: filepath.Base(bundle.entryPath), Path: bundle.entryPath}
}

func waitForRuns(active []*activeRun) error {
	var failures []error
	for _, run := range active {
		select {
		case <-run.done:
		case <-time.After(5 * time.Second):
			failures = append(failures, errors.New("Automation process did not stop after cancellation"))
		}
	}
	return errors.Join(failures...)
}

func (s *Service) runtimeExecutable() (string, error) {
	if s.ensureResources != nil {
		if err := s.ensureResources(); err != nil {
			return "", err
		}
	}
	if s.runtimeDirectory == "" {
		return "", ErrRuntimeUnavailable
	}
	name := "luajit"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	executable := filepath.Join(s.runtimeDirectory, name)
	if info, err := os.Stat(executable); err != nil || info.IsDir() {
		if err == nil {
			err = errors.New("path is a directory")
		}
		return "", fmt.Errorf("%w: %s: %v", ErrRuntimeUnavailable, executable, err)
	}
	s.probeMu.Lock()
	if s.runtimeVerifiedPath != executable {
		if err := verifyRuntime(executable); err != nil {
			s.probeMu.Unlock()
			return "", fmt.Errorf("%w: %v", ErrRuntimeUnavailable, err)
		}
		s.runtimeVerifiedPath = executable
	}
	s.probeMu.Unlock()
	return executable, nil
}

func (s *Service) runBundle(ctx context.Context, bundle *scriptBundle, trusted bool) (RunResult, error) {
	return s.runBundleMode(ctx, bundle, trusted, "script")
}

func (s *Service) runBundleMode(ctx context.Context, bundle *scriptBundle, trusted bool, mode string) (RunResult, error) {
	result := RunResult{ScriptID: bundle.id, Trusted: trusted, ExitCode: -1}
	command, _, cleanup, err := s.prepareAutomationCommand(bundle, trusted, mode, nil)
	if err != nil {
		return result, err
	}
	defer cleanup()
	stdout := newOutputBuffer(maxScriptOutputBytes)
	stderr := newOutputBuffer(maxScriptOutputBytes)
	command.Stdout = stdout
	command.Stderr = stderr
	commandErr := runAutomationProcess(ctx, command)
	result.Stdout = stdout.String()
	result.Stderr = stderr.String()
	if commandErr == nil {
		result.ExitCode = 0
		return result, nil
	}
	if ctx.Err() != nil {
		return result, ctx.Err()
	}
	var exitError *exec.ExitError
	if errors.As(commandErr, &exitError) {
		result.ExitCode = exitError.ExitCode()
	}
	return result, fmt.Errorf("run Lua Automation script: %w: %s", commandErr, strings.TrimSpace(result.Stderr))
}

func (s *Service) prepareAutomationCommand(bundle *scriptBundle, trusted bool, mode string, input any) (*exec.Cmd, string, func(), error) {
	executable, err := s.runtimeExecutable()
	if err != nil {
		return nil, "", func() {}, err
	}
	workDirectory, err := os.MkdirTemp("", "nonoka-automation-")
	if err != nil {
		return nil, "", func() {}, fmt.Errorf("create automation run directory: %w", err)
	}
	cleanup := func() { _ = os.RemoveAll(workDirectory) }
	_ = os.Chmod(workDirectory, 0o700)
	if err := bundle.writeTo(filepath.Join(workDirectory, "scripts")); err != nil {
		cleanup()
		return nil, "", func() {}, fmt.Errorf("stage automation script bundle: %w", err)
	}
	if err := copyLuaTree(filepath.Join(s.runtimeDirectory, "jit"), filepath.Join(workDirectory, "runtime", "jit")); err != nil && !os.IsNotExist(err) {
		cleanup()
		return nil, "", func() {}, fmt.Errorf("stage trusted LuaJIT modules: %w", err)
	}
	includeRoot := filepath.Join(workDirectory, "include")
	for _, root := range s.includeRoots {
		if err := copyLuaTree(root, includeRoot); err != nil && !os.IsNotExist(err) {
			cleanup()
			return nil, "", func() {}, fmt.Errorf("stage Automation include files: %w", err)
		}
	}
	workerPath := filepath.Join(workDirectory, "sandbox.lua")
	if err := os.WriteFile(workerPath, sandboxWorker, 0o600); err != nil {
		cleanup()
		return nil, "", func() {}, fmt.Errorf("write automation worker: %w", err)
	}
	inputPath := ""
	if input != nil {
		inputPath = filepath.Join(workDirectory, "macro-input.lua")
		inputSource, encodeErr := luaInputSource(input)
		if encodeErr != nil {
			cleanup()
			return nil, "", func() {}, encodeErr
		}
		if err := os.WriteFile(inputPath, inputSource, 0o600); err != nil {
			cleanup()
			return nil, "", func() {}, fmt.Errorf("write Automation macro input: %w", err)
		}
	}
	if mode == "script" {
		mode = "sandbox"
		if trusted {
			mode = "trusted"
		}
	}
	args := []string{
		"-E", workerPath, mode,
		filepath.ToSlash(bundle.entryRelative),
		filepath.ToSlash(filepath.Join(workDirectory, "scripts")),
		filepath.ToSlash(filepath.Join(workDirectory, "runtime")),
		filepath.ToSlash(includeRoot),
	}
	if inputPath != "" {
		args = append(args, filepath.ToSlash(inputPath))
	} else {
		args = append(args, "")
	}
	if trusted {
		args = append(args, "trusted")
	} else {
		args = append(args, "sandbox")
	}
	args = append(args, s.protocolToken)
	command := exec.Command(executable, args...)
	command.Dir = workDirectory
	if trusted {
		command.Dir = filepath.Dir(bundle.entryPath)
	}
	configureAutomationProcess(command)
	return command, workDirectory, cleanup, nil
}

type outputBuffer struct {
	mu        sync.Mutex
	limit     int
	buffer    strings.Builder
	truncated bool
}

func newOutputBuffer(limit int) *outputBuffer { return &outputBuffer{limit: limit} }

func (b *outputBuffer) Write(value []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	count := len(value)
	remaining := b.limit - b.buffer.Len()
	if remaining > 0 {
		if len(value) > remaining {
			value = value[:remaining]
			b.truncated = true
		}
		_, _ = b.buffer.Write(value)
	} else if len(value) > 0 {
		b.truncated = true
	}
	return count, nil
}

func (b *outputBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	value := b.buffer.String()
	if b.truncated {
		value += "\n[automation output truncated]"
	}
	return value
}
