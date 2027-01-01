package preferences

import (
	"encoding/json"
	"errors"
	"log"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/Ricori/nonoka-x/desktop/internal/netproxy"
)

const maxAegStyleCatalogBytes = 4 << 20

type State struct {
	Schema           int                     `json:"schema"`
	HomeTheme        string                  `json:"homeTheme"`
	EditorTheme      string                  `json:"editorTheme"`
	EditorMode       string                  `json:"editorMode"`
	SidebarCollapsed bool                    `json:"sidebarCollapsed"`
	LibraryView      string                  `json:"libraryView"`
	AegStyleCatalogs map[string]string       `json:"aegStyleCatalogs,omitempty"`
	AegStyleCatalog  string                  `json:"aegStyleCatalog,omitempty"`
	Bounds           map[string]WindowBounds `json:"bounds"`
	// TranscriptionEngine is the engine new tasks run on (WP6): a
	// `Capabilities.transcription_engines` id, or "finesub-cloud" for Nonoka
	// Cloud's FineSub. Tasks record it in their request; retries keep theirs.
	TranscriptionEngine string `json:"transcriptionEngine"`
	// Proxy is a custom proxy for everything the app sends off this machine,
	// or nil to follow the system proxy. The Python sidecar reads this key from
	// preferences.json too (`nonoka_x.download_route`).
	Proxy *netproxy.Custom `json:"proxy"`
	// OnboardingCompleted records whether the user has finished (or exited after
	// base environment readiness) the first-launch setup wizard.
	OnboardingCompleted bool `json:"onboardingCompleted"`
	// EditorShortcuts holds only the editor shortcuts the user changed: command
	// id to keys ("Ctrl+Shift+Z"). The editor knows the commands and defaults.
	EditorShortcuts map[string]string `json:"editorShortcuts"`
	// VideoExportDir is the user's chosen default folder for exported videos,
	// or empty to follow the source video's folder.
	VideoExportDir string `json:"videoExportDir,omitempty"`
}

// DefaultTranscriptionEngine is FineSub on this machine.
const DefaultTranscriptionEngine = "finesub"

// engineID is the registry's id shape (`nonoka_x.transcription.check_id`).
var engineID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

type WindowBounds struct {
	X          int  `json:"x"`
	Y          int  `json:"y"`
	Width      int  `json:"width"`
	Height     int  `json:"height"`
	Maximized  bool `json:"maximized"`
	FullScreen bool `json:"fullScreen"`
}

type Service struct {
	mu   sync.RWMutex
	path string
	data State
}

func New(dataDirectory string) (*Service, error) {
	root, err := filepath.Abs(dataDirectory)
	if err != nil {
		return nil, err
	}
	service := &Service{
		path: filepath.Join(root, "preferences.json"),
		data: State{Schema: 2, HomeTheme: "light", EditorTheme: "dark", LibraryView: "grid", TranscriptionEngine: DefaultTranscriptionEngine, Bounds: map[string]WindowBounds{}, EditorShortcuts: map[string]string{}},
	}
	service.load()
	netproxy.SetCustom(service.data.Proxy)
	return service, nil
}

func (s *Service) Get() State {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return cloneState(s.data)
}

func (s *Service) Save(patch map[string]any) (State, error) {
	if patch == nil {
		return s.Get(), errors.New("preferences patch is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.data
	if value, exists := patch["homeTheme"]; exists {
		theme, ok := value.(string)
		if !ok || (theme != "dark" && theme != "light") {
			return cloneState(s.data), errors.New("homeTheme must be dark or light")
		}
		next.HomeTheme = theme
	}
	if value, exists := patch["editorTheme"]; exists {
		theme, ok := value.(string)
		if !ok || (theme != "dark" && theme != "light") {
			return cloneState(s.data), errors.New("editorTheme must be dark or light")
		}
		next.EditorTheme = theme
	}
	if value, exists := patch["editorMode"]; exists {
		mode, ok := value.(string)
		if !ok || (mode != "nnk" && mode != "aeg") {
			return cloneState(s.data), errors.New("编辑模式必须为 nnk 或 aeg")
		}
		if mode == "aeg" && !aegEditorSupportedFor(runtime.GOOS, runtime.GOARCH) {
			return cloneState(s.data), errors.New(aegUnsupportedMessage(runtime.GOOS))
		}
		next.EditorMode = mode
	}
	if value, exists := patch["sidebarCollapsed"]; exists {
		collapsed, ok := value.(bool)
		if !ok {
			return cloneState(s.data), errors.New("sidebarCollapsed must be a boolean")
		}
		next.SidebarCollapsed = collapsed
	}
	if value, exists := patch["libraryView"]; exists {
		view, ok := value.(string)
		if !ok || (view != "grid" && view != "list") {
			return cloneState(s.data), errors.New("libraryView must be grid or list")
		}
		next.LibraryView = view
	}
	if value, exists := patch["aegStyleCatalogs"]; exists {
		catalogs, err := aegStyleCatalogMap(value)
		if err != nil {
			return cloneState(s.data), err
		}
		next.AegStyleCatalogs = catalogs
		if _, hasActive := patch["aegStyleCatalog"]; !hasActive && next.AegStyleCatalog != "" {
			if _, ok := next.AegStyleCatalogs[next.AegStyleCatalog]; !ok {
				next.AegStyleCatalog = ""
			}
		}
	}
	if value, exists := patch["aegStyleCatalog"]; exists {
		catalog, ok := value.(string)
		if !ok || len(catalog) > 128 {
			return cloneState(s.data), errors.New("aegStyleCatalog must be a name no longer than 128 bytes")
		}
		if catalog != "" {
			if _, exists := next.AegStyleCatalogs[catalog]; !exists {
				return cloneState(s.data), errors.New("aegStyleCatalog must name a saved catalog")
			}
		}
		next.AegStyleCatalog = catalog
	}
	if value, exists := patch["transcriptionEngine"]; exists {
		engine, ok := value.(string)
		if !ok || !engineID.MatchString(engine) {
			return cloneState(s.data), errors.New("transcriptionEngine must be an engine id")
		}
		next.TranscriptionEngine = engine
	}
	if value, exists := patch["proxy"]; exists {
		custom, err := decodeProxy(value)
		if err != nil {
			return cloneState(s.data), err
		}
		next.Proxy = custom
	}
	if value, exists := patch["onboardingCompleted"]; exists {
		completed, ok := value.(bool)
		if !ok {
			return cloneState(s.data), errors.New("onboardingCompleted must be a boolean")
		}
		next.OnboardingCompleted = completed
	}
	if value, exists := patch["editorShortcuts"]; exists {
		shortcuts, err := decodeShortcuts(value)
		if err != nil {
			return cloneState(s.data), err
		}
		next.EditorShortcuts = shortcuts
	}
	if value, exists := patch["videoExportDir"]; exists {
		dir, err := normalizeVideoExportDir(value)
		if err != nil {
			return cloneState(s.data), err
		}
		next.VideoExportDir = dir
	}
	if err := writeAtomic(s.path, next); err != nil {
		return cloneState(s.data), err
	}
	s.data = next
	netproxy.SetCustom(next.Proxy)
	return cloneState(s.data), nil
}

// ProxyStatus reports the route requests take right now, for the settings
// page: the custom or system proxy in effect, and whether it is answering.
func (s *Service) ProxyStatus() netproxy.Status {
	return netproxy.CurrentStatus()
}

// decodeProxy reads the "proxy" patch value: null follows the system proxy,
// an object is a custom proxy.
func decodeProxy(value any) (*netproxy.Custom, error) {
	if value == nil {
		return nil, nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil, errors.New("proxy must be an object or null")
	}
	var custom netproxy.Custom
	if err := json.Unmarshal(data, &custom); err != nil {
		return nil, errors.New("代理端口必须是数字")
	}
	normalized, err := custom.Normalize()
	if err != nil {
		return nil, err
	}
	return &normalized, nil
}

// decodeShortcuts reads the "editorShortcuts" patch value, which replaces the
// whole set. Only size is checked here; the editor drops what it does not know.
func decodeShortcuts(value any) (map[string]string, error) {
	entries, ok := value.(map[string]any)
	if !ok || len(entries) > 100 {
		return nil, errors.New("editorShortcuts must be an object of keys by command")
	}
	result := make(map[string]string, len(entries))
	for command, value := range entries {
		keys, ok := value.(string)
		if !ok || command == "" || keys == "" || len(command) > 64 || len(keys) > 64 {
			return nil, errors.New("editorShortcuts must be an object of keys by command")
		}
		result[command] = keys
	}
	return result, nil
}

func (s *Service) GetWindowBounds(kind string) (WindowBounds, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	bounds, ok := s.data.Bounds[kind]
	return bounds, ok
}

func (s *Service) SetWindowBounds(kind string, bounds WindowBounds) error {
	if kind != "home" && kind != "editor" {
		return errors.New("unknown window kind")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	next := cloneState(s.data)
	next.Bounds[kind] = bounds
	if err := writeAtomic(s.path, next); err != nil {
		return err
	}
	s.data = next
	return nil
}

func (s *Service) load() {
	// Window bounds and two theme choices. Damaged, they are worth exactly one
	// log line and the defaults every first launch gets -- the normalisation
	// below turns the zero State into precisely that, and the next save
	// rewrites the file. Returning the decode error instead made an empty
	// preferences file a reason for the desktop not to open at all.
	var state State
	data, err := os.ReadFile(s.path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("preferences: ignoring unreadable %s: %v", filepath.Base(s.path), err)
		}
	} else if err := json.Unmarshal(data, &state); err != nil {
		log.Printf("preferences: ignoring damaged %s: %v", filepath.Base(s.path), err)
		state = State{}
	}
	if state.HomeTheme != "dark" && state.HomeTheme != "light" {
		state.HomeTheme = "light"
	}
	if state.EditorTheme != "dark" && state.EditorTheme != "light" {
		state.EditorTheme = "dark"
	}
	state.EditorMode = normalizeEditorModeFor(state.EditorMode, runtime.GOOS, runtime.GOARCH)
	if state.LibraryView != "grid" && state.LibraryView != "list" {
		state.LibraryView = "grid"
	}
	// Before WP6 every task ran on FineSub here or in the cloud; a file
	// without the key keeps doing so here.
	if !engineID.MatchString(state.TranscriptionEngine) {
		state.TranscriptionEngine = DefaultTranscriptionEngine
	}
	state.Schema = 2
	if state.Bounds == nil {
		state.Bounds = map[string]WindowBounds{}
	}
	if state.EditorShortcuts == nil {
		state.EditorShortcuts = map[string]string{}
	}
	if state.AegStyleCatalog != "" {
		if _, ok := state.AegStyleCatalogs[state.AegStyleCatalog]; !ok {
			state.AegStyleCatalog = ""
		}
	}
	if state.Proxy != nil {
		// A hand-edited or damaged entry is dropped rather than half-applied:
		// following the system proxy is what an unset value means anyway.
		if normalized, err := state.Proxy.Normalize(); err != nil {
			log.Printf("preferences: ignoring invalid proxy: %v", err)
			state.Proxy = nil
		} else {
			state.Proxy = &normalized
		}
	}
	if state.VideoExportDir != "" {
		if normalized, err := normalizeVideoExportDir(state.VideoExportDir); err != nil {
			log.Printf("preferences: ignoring invalid videoExportDir: %v", err)
			state.VideoExportDir = ""
		} else {
			state.VideoExportDir = normalized
		}
	}
	s.data = state
}

func normalizeVideoExportDir(value any) (string, error) {
	if value == nil {
		return "", nil
	}
	raw, ok := value.(string)
	if !ok {
		return "", errors.New("videoExportDir must be a directory path")
	}
	dir := strings.TrimSpace(raw)
	if dir == "" {
		return "", nil
	}
	if len(dir) > 4096 || !utf8.ValidString(dir) || !filepath.IsAbs(dir) {
		return "", errors.New("videoExportDir must be an absolute directory path")
	}
	return filepath.Clean(dir), nil
}

func cloneState(state State) State {
	result := state
	result.AegStyleCatalogs = make(map[string]string, len(state.AegStyleCatalogs))
	for name, styles := range state.AegStyleCatalogs {
		result.AegStyleCatalogs[name] = styles
	}
	if state.Proxy != nil {
		proxy := *state.Proxy
		result.Proxy = &proxy
	}
	result.Bounds = make(map[string]WindowBounds, len(state.Bounds))
	for kind, bounds := range state.Bounds {
		result.Bounds[kind] = bounds
	}
	result.EditorShortcuts = maps.Clone(state.EditorShortcuts)
	return result
}

func aegStyleCatalogMap(value any) (map[string]string, error) {
	catalogs := make(map[string]string)
	switch typed := value.(type) {
	case map[string]string:
		for name, styles := range typed {
			catalogs[name] = styles
		}
	case map[string]any:
		for name, raw := range typed {
			styles, ok := raw.(string)
			if !ok {
				return nil, errors.New("aegStyleCatalogs values must be text")
			}
			catalogs[name] = styles
		}
	default:
		return nil, errors.New("aegStyleCatalogs must be a map of names to ASS text")
	}
	total := 0
	for name, styles := range catalogs {
		if name == "" || len(name) > 128 {
			return nil, errors.New("aeg style catalog names must be 1 to 128 bytes")
		}
		if !utf8.ValidString(name) || !utf8.ValidString(styles) {
			return nil, errors.New("aeg style catalogs must be valid UTF-8")
		}
		total += len(name) + len(styles)
		if total > maxAegStyleCatalogBytes {
			return nil, errors.New("aeg style catalogs are too large")
		}
	}
	return catalogs, nil
}

func aegEditorSupportedFor(goos, goarch string) bool {
	return goos == "windows" && goarch == "amd64"
}

func aegUnsupportedMessage(goos string) string {
	if goos == "darwin" {
		return "macOS 暂不支持 Aeg 编辑器"
	}
	return "当前平台暂不支持 Aeg 编辑器"
}

func normalizeEditorModeFor(mode, goos, goarch string) string {
	if !aegEditorSupportedFor(goos, goarch) || (mode != "nnk" && mode != "aeg") {
		return "nnk"
	}
	return mode
}

func writeAtomic(path string, value State) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), ".preferences-*.tmp")
	if err != nil {
		return err
	}
	name := temporary.Name()
	defer os.Remove(name)
	if err := temporary.Chmod(0o600); err == nil {
		_, err = temporary.Write(append(data, '\n'))
	}
	closeErr := temporary.Close()
	if err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(name, path)
	}
	return err
}
