// Package provider exposes the versioned Local ExecutionProvider contract to
// Wails without exposing sidecar transport details or its bearer token.
package provider

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/sidecar"
	"github.com/Ricori/nonoka-x/desktop/internal/telemetry"
	"github.com/wailsapp/wails/v3/pkg/application"
)

var validTaskID = regexp.MustCompile(`^[0-9a-f]{32}$`)

// runtimeTargets is the closed set InstallRuntime forwards to the sidecar: the
// bulk targets plus OPTIONAL_TOOLS from nonoka_x/provision.py. The rejection
// message is derived from it rather than written out again, because the two
// drifted apart once already -- aria2c was added to the Python side and this
// list still refused it, naming the old tools in the error.
var runtimeTargets = []string{"media", "runtime", "models", "models-moss", "models-joint", "screen-text", "readings", "all", "optional-models", "repair", "yt-dlp", "tokcount", "aria2c", "node", "pot-provider", "video-tools"}

// taskIDPattern is the shape of a local task id (a uuid4 hex).
var taskIDPattern = regexp.MustCompile(`^[0-9a-f]{1,64}$`)

// engineID is the registry's id shape (`nonoka_x.transcription.check_id`).
var engineID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// unusedEndpoint is the "clean up unused" route for the current transcription
// engine; an empty engine keeps every layer, so only old versions are offered.
func unusedEndpoint(engine string) (string, error) {
	if engine == "" {
		return "/v1/runtime/provision/unused", nil
	}
	if !engineID.MatchString(engine) {
		return "", fmt.Errorf("invalid transcription engine id: %q", engine)
	}
	return "/v1/runtime/provision/unused?engine=" + url.QueryEscape(engine), nil
}

type caller interface {
	DoJSON(context.Context, string, string, any, any) error
	Snapshot() sidecar.Snapshot
}

type pythonBootstrap interface {
	Status() map[string]any
	Install() (map[string]any, error)
}

type Service struct {
	mu              sync.RWMutex
	app             *application.App
	window          *application.WebviewWindow
	telemetry       *telemetry.Service
	provider        caller
	pythonBootstrap pythonBootstrap
}

func New(local caller, bootstrap ...pythonBootstrap) (*Service, error) {
	if local == nil {
		return nil, errors.New("local provider is required")
	}
	service := &Service{provider: local}
	if len(bootstrap) > 0 {
		service.pythonBootstrap = bootstrap[0]
	}
	return service, nil
}

func Attach(s *Service, app *application.App, window *application.WebviewWindow) {
	s.mu.Lock()
	s.app = app
	s.window = window
	s.mu.Unlock()
}

func SetTelemetry(s *Service, t *telemetry.Service) { s.telemetry = t }

// ReportStartFailure accepts only fixed preflight codes, never frontend error text.
func (s *Service) ReportStartFailure(executionProvider, code string) {
	if s.telemetry != nil && (executionProvider == "local" || executionProvider == "cloud") {
		s.telemetry.StartFailure(executionProvider, code)
	}
}

func (s *Service) SidecarStatus() sidecar.Snapshot {
	return s.provider.Snapshot()
}

func (s *Service) PythonBootstrapStatus() map[string]any {
	if s.pythonBootstrap == nil {
		return map[string]any{"schema": 1, "supported": false, "state": "unavailable", "message": "Python bootstrap is unavailable"}
	}
	return s.pythonBootstrap.Status()
}

func (s *Service) InstallPython() (map[string]any, error) {
	if s.pythonBootstrap == nil {
		return nil, errors.New("Python bootstrap is unavailable")
	}
	return s.pythonBootstrap.Install()
}

func (s *Service) Capabilities() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodGet, "/v1/capabilities", nil, &result)
	return result, err
}

func (s *Service) RuntimeProvisionStatus() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodGet, "/v1/runtime/provision", nil, &result)
	return result, err
}

// OfflineArchivePick is the file chosen for per-layer offline installation.
type OfflineArchivePick struct {
	Layer     string `json:"layer"`
	Path      string `json:"path,omitempty"`
	Cancelled bool   `json:"cancelled,omitempty"`
}

var layerDialogLabels = map[string]string{
	"tools":        "工具层",
	"python":       "Python 环境层",
	"models":       "Whisper 模型层",
	"models-moss":  "MOSS 模型层",
	"models-joint": "转写增强模型",
	"screen-text":  "文字识别层",
	"readings":     "日语读音库",
}

func dialogDismissed(err error) bool {
	if err == nil {
		return false
	}
	text := strings.ToLower(err.Error())
	return errors.Is(err, context.Canceled) || strings.Contains(text, "cancel")
}

// ChooseLayerOfflineArchive opens a native file picker for a single prebuilt
// layer archive (.tar.zst, identical to the R2 object).
func (s *Service) ChooseLayerOfflineArchive(layer string) (OfflineArchivePick, error) {
	if !slices.Contains(runtimeLayers, layer) {
		return OfflineArchivePick{}, fmt.Errorf("unknown runtime layer: %q", layer)
	}
	s.mu.RLock()
	app, window := s.app, s.window
	s.mu.RUnlock()
	if app == nil || window == nil {
		return OfflineArchivePick{}, errors.New("application window is not ready")
	}
	dialogOwner := application.Window(window)
	if current := app.Window.Current(); current != nil {
		dialogOwner = current
	}
	label := layerDialogLabels[layer]
	if label == "" {
		label = layer
	}
	picked, err := app.Dialog.OpenFile().
		SetTitle("选择 "+label+" 离线包（.tar.zst）").
		AttachToWindow(dialogOwner).
		AddFilter("运行环境层离线包 (*.tar.zst)", "*.tar.zst").
		AddFilter("所有文件 (*.*)", "*.*").
		PromptForSingleSelection()
	if dialogDismissed(err) {
		return OfflineArchivePick{Layer: layer, Cancelled: true}, nil
	}
	if err != nil {
		return OfflineArchivePick{}, err
	}
	picked = strings.TrimSpace(picked)
	if picked == "" {
		return OfflineArchivePick{Layer: layer, Cancelled: true}, nil
	}
	return OfflineArchivePick{Layer: layer, Path: picked}, nil
}

// InstallLayerOffline asks the sidecar to verify and install one prebuilt layer
// directly from the local .tar.zst archive without touching the network.
func (s *Service) InstallLayerOffline(layer, archivePath string) (map[string]any, error) {
	if !slices.Contains(runtimeLayers, layer) {
		return nil, fmt.Errorf("unknown runtime layer: %q", layer)
	}
	archivePath = strings.TrimSpace(archivePath)
	if archivePath == "" {
		return nil, errors.New("archive path is required")
	}
	var result map[string]any
	err := s.provider.DoJSON(
		context.Background(),
		http.MethodPost,
		"/v1/runtime/provision/offline",
		map[string]any{"layer": layer, "path": archivePath},
		&result,
	)
	return result, err
}

func (s *Service) InstallRuntime(target string) (map[string]any, error) {
	if !slices.Contains(runtimeTargets, target) {
		return nil, fmt.Errorf("runtime target must be one of: %s", strings.Join(runtimeTargets, ", "))
	}
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodPost, "/v1/runtime/provision", map[string]any{"target": target}, &result)
	return result, err
}

// RemoveRuntime removes replaceable managed environments and caches. The
// sidecar preserves tasks, subtitle documents, and user settings.
func (s *Service) RemoveRuntime() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodDelete, "/v1/runtime/provision", nil, &result)
	return result, err
}

// RemoveModels removes only the models layer, keeping the default tools and
// Python environment layers, tasks, subtitle documents, and user settings.
func (s *Service) RemoveModels() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodDelete, "/v1/runtime/provision?layer=models", nil, &result)
	return result, err
}

// RemoveModelsMoss removes only the models-moss layer (local MOSS 0.9B).
func (s *Service) RemoveModelsMoss() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodDelete, "/v1/runtime/provision?layer=models-moss", nil, &result)
	return result, err
}

// ScreenTextCheck says whether the editor's on-screen text add-on can run here, on which card,
// and why not when it cannot (`GET /v1/screen-text/check`).
func (s *Service) ScreenTextCheck(device string) (map[string]any, error) {
	if device == "" {
		device = "auto"
	}
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodGet, "/v1/screen-text/check?device="+url.QueryEscape(device), nil, &result)
	return result, err
}

// ScreenTextResult is a finished on-screen text task's tracks as they would be appended (a trial's preview).
func (s *Service) ScreenTextResult(taskID string) (map[string]any, error) {
	if !taskIDPattern.MatchString(taskID) {
		return nil, fmt.Errorf("invalid task id: %q", taskID)
	}
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodGet, "/v1/screen-text/result?task="+url.QueryEscape(taskID), nil, &result)
	return result, err
}

// ScreenTextGameTexts lists the game-script bundles installed for FlowOCR matching.
func (s *Service) ScreenTextGameTexts() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodGet, "/v1/screen-text/gametext", nil, &result)
	return result, err
}

// ImportScreenTextGameText opens a native file picker for a gtd-bundle/1 zip and installs it
// into FlowOCR's gametext directory via the sidecar.
func (s *Service) ImportScreenTextGameText() (map[string]any, error) {
	s.mu.RLock()
	app, window := s.app, s.window
	s.mu.RUnlock()
	if app == nil || window == nil {
		return nil, errors.New("application window is not ready")
	}
	dialogOwner := application.Window(window)
	if current := app.Window.Current(); current != nil {
		dialogOwner = current
	}
	picked, err := app.Dialog.OpenFile().
		SetTitle("选择游戏剧本包（.zip）").
		AttachToWindow(dialogOwner).
		AddFilter("游戏剧本包 (*.zip)", "*.zip").
		PromptForSingleSelection()
	if dialogDismissed(err) {
		return map[string]any{"cancelled": true}, nil
	}
	if err != nil {
		return nil, err
	}
	picked = strings.TrimSpace(picked)
	if picked == "" {
		return map[string]any{"cancelled": true}, nil
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodPost, "/v1/screen-text/gametext", map[string]string{"path": picked}, &result)
	return result, err
}

// RemoveScreenText removes only the on-screen text layer (FlowOCR's runtime and models).
func (s *Service) RemoveScreenText() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodDelete, "/v1/runtime/provision?layer=screen-text", nil, &result)
	return result, err
}

// optionalLayers are the layers no engine needs, removable from their own row.
var optionalLayers = []string{"models-joint", "readings"}

// RemoveOptionalLayer removes one of optionalLayers.
func (s *Service) RemoveOptionalLayer(layer string) (map[string]any, error) {
	if !slices.Contains(optionalLayers, layer) {
		return nil, fmt.Errorf("unknown optional layer: %q", layer)
	}
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodDelete, "/v1/runtime/provision?layer="+url.QueryEscape(layer), nil, &result)
	return result, err
}

// RuntimeCacheStatus measures the runtime's download caches: the uv package
// cache, the runtime wheels and the resource archives under the install root.
func (s *Service) RuntimeCacheStatus() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodGet, "/v1/runtime/cache", nil, &result)
	return result, err
}

// ClearRuntimeCache empties those caches and reports what was freed. The
// installed runtime, the models and FineSub's state file are left alone; the
// sidecar refuses while an install or a local task is running.
func (s *Service) ClearRuntimeCache() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodDelete, "/v1/runtime/cache", nil, &result)
	return result, err
}

// UnusedRuntime lists what "clean up unused" would delete for the current
// transcription engine: the layers neither it nor the correction package
// needs, and the layer versions nothing uses, each with its size and, when an
// unfinished task may use it, why it stays.
func (s *Service) UnusedRuntime(engine string) (map[string]any, error) {
	endpoint, err := unusedEndpoint(engine)
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	return result, err
}

// runtimeLayers are the layers a user may tick for removal as a whole.
var runtimeLayers = []string{"tools", "python", "models", "models-moss", "models-joint", "screen-text", "readings"}

// RemoveUnusedRuntime deletes the old layer versions UnusedRuntime(engine)
// lists, and of the whole layers it offers only those the user ticked
// (layers), worked out again by the sidecar at that moment; it reports what
// went and what stayed. The sidecar refuses while an install runs.
func (s *Service) RemoveUnusedRuntime(engine string, layers []string) (map[string]any, error) {
	endpoint, err := unusedEndpoint(engine)
	if err != nil {
		return nil, err
	}
	if len(layers) > 0 {
		for _, layer := range layers {
			if !slices.Contains(runtimeLayers, layer) {
				return nil, fmt.Errorf("unknown runtime layer: %q", layer)
			}
		}
		separator := "?"
		if strings.Contains(endpoint, "?") {
			separator = "&"
		}
		endpoint += separator + "layers=" + url.QueryEscape(strings.Join(layers, ","))
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodDelete, endpoint, nil, &result)
	return result, err
}

// CancelRuntimeInstall stops the running provisioning job. The sidecar cancels
// cooperatively and keeps whatever it already downloaded, so this is a stop
// rather than a rollback.
func (s *Service) CancelRuntimeInstall() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodPost, "/v1/runtime/provision/cancel", map[string]any{}, &result)
	return result, err
}

func (s *Service) Settings() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodGet, "/v1/settings", nil, &result)
	return result, err
}

// Knowledge runs one operation of the knowledge page. Two of them wait on more
// than the store: a game glossary is downloaded, and a style's migration asks
// the user's model.
func (s *Service) Knowledge(request map[string]any) (map[string]any, error) {
	timeout := 120 * time.Second
	switch request["action"] {
	case "migrate_style", "glossary_fetch":
		timeout = llmCallTimeout + timeout
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	var result map[string]any
	err := s.provider.DoJSON(ctx, http.MethodPost, "/v1/knowledge", request, &result)
	return result, err
}

func (s *Service) SaveKeys(keys map[string]any) (map[string]any, error) {
	if keys == nil {
		return nil, errors.New("keys are required")
	}
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodPut, "/v1/settings/keys", map[string]any{"keys": keys}, &result)
	return result, err
}

// SaveEngineOptions keeps an engine's own choices from the settings page (going
// on past the free quota, who writes the lines). The sidecar knows which engine
// has which; a nil value forgets one.
func (s *Service) SaveEngineOptions(engine string, options map[string]any) (map[string]any, error) {
	if options == nil {
		return nil, errors.New("options are required")
	}
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodPut, "/v1/settings/engine-options",
		map[string]any{"engine": engine, "options": options}, &result)
	return result, err
}

// CodexLogin reads the subtitle engine's own Codex login, after acting on it:
// "login" opens the user's browser and returns while it waits, "cancel" ends
// that, "logout" forgets the login, "" only reads.
func (s *Service) CodexLogin(action string) (map[string]any, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Second)
	defer cancel()
	var result map[string]any
	if action == "" {
		err := s.provider.DoJSON(ctx, http.MethodGet, "/v1/settings/codex-login", nil, &result)
		return result, err
	}
	if !slices.Contains([]string{"login", "cancel", "logout"}, action) {
		return nil, fmt.Errorf("unknown Codex login action: %q", action)
	}
	err := s.provider.DoJSON(ctx, http.MethodPost, "/v1/settings/codex-login", map[string]any{"action": action}, &result)
	return result, err
}

// sideTrackFilters are the files a task's side track of each kind can be, as
// the sidecar checks them (`local_provider.SIDE_TRACK_FILES`).
var sideTrackFilters = map[string][2]string{
	"media": {"作品字幕 (*.srt, *.vtt, *.ass, *.ssa)", "*.srt;*.vtt;*.ass;*.ssa"},
	"chat":  {"弹幕 (YouTube *.live_chat.json, B 站 *.xml, 字幕)", "*.json;*.xml;*.srt;*.vtt;*.ass;*.ssa"},
}

// ChooseSideTrack opens a native picker for a work's subtitles ("media") or a
// chat replay ("chat"); empty when the user picked nothing.
func (s *Service) ChooseSideTrack(kind string) (string, error) {
	filter, known := sideTrackFilters[kind]
	if !known {
		return "", fmt.Errorf("unknown side track kind: %q", kind)
	}
	s.mu.RLock()
	app, window := s.app, s.window
	s.mu.RUnlock()
	if app == nil || window == nil {
		return "", errors.New("application window is not ready")
	}
	dialogOwner := application.Window(window)
	if current := app.Window.Current(); current != nil {
		dialogOwner = current
	}
	picked, err := app.Dialog.OpenFile().
		SetTitle(map[string]string{"media": "选择作品字幕", "chat": "选择弹幕文件"}[kind]).
		AttachToWindow(dialogOwner).
		AddFilter(filter[0], filter[1]).
		PromptForSingleSelection()
	if dialogDismissed(err) {
		return "", nil
	}
	return strings.TrimSpace(picked), err
}

// llmCallTimeout outlives the sidecar's own LLM_CALL_TIMEOUT_SEC on purpose.
// The sidecar is the side that knows a call went nowhere and can say so --
// naming the model, the endpoint's own words -- so it must be the one whose
// clock runs out first; this deadline only exists so a sidecar that stopped
// answering at all cannot hold the window forever.
//
// The default 30s that covers every other provider call is far too short here:
// the first call also spawns the LLM worker and imports the engine, and the
// call itself waits on a model, or on a local agent CLI's whole session.
const llmCallTimeout = 330 * time.Second

// LLMComplete runs one routed LLM call on the user's configured models. The
// sidecar owns the whole request shape -- roles, prompt size, output budget --
// so this is a forwarder rather than a second validator that could disagree
// with the first.
func (s *Service) LLMComplete(request map[string]any) (map[string]any, error) {
	if request == nil {
		return nil, errors.New("LLM request is required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), llmCallTimeout)
	defer cancel()
	var result map[string]any
	err := s.provider.DoJSON(ctx, http.MethodPost, "/v1/llm/complete", request, &result)
	return result, err
}

func (s *Service) Document(videoID string) (map[string]any, error) {
	endpoint, err := documentEndpoint(videoID, "")
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	return result, err
}

func (s *Service) DocumentBackups(videoID string) (map[string]any, error) {
	endpoint, err := documentEndpoint(videoID, "backups")
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	return result, err
}

func (s *Service) ReadDocumentBackup(videoID string, request map[string]any) (map[string]any, error) {
	if request == nil {
		return nil, errors.New("document restore request is required")
	}
	endpoint, err := documentEndpoint(videoID, "backup")
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodPost, endpoint, request, &result)
	return result, err
}

// DocumentAss returns the current ASS source, or the source selected by a recovery draft.
// ASS files with embedded fonts can exceed the default sidecar response cap.
func (s *Service) DocumentAss(videoID string, sha string) (map[string]any, error) {
	endpoint, err := documentEndpoint(videoID, "ass")
	if err != nil {
		return nil, err
	}
	if sha != "" {
		endpoint += "?" + url.Values{"sha": {sha}}.Encode()
	}
	var result map[string]any
	type limitedCaller interface {
		DoJSONWithLimit(ctx context.Context, method, endpoint string, requestBody, responseBody any, limit int64) error
	}
	if lc, ok := s.provider.(limitedCaller); ok {
		err = lc.DoJSONWithLimit(context.Background(), http.MethodGet, endpoint, nil, &result, 320<<20)
	} else {
		err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	}
	return result, err
}

func (s *Service) DocumentPeaks(videoID string) (map[string]any, error) {
	endpoint, err := documentEndpoint(videoID, "peaks")
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	return result, err
}

func (s *Service) SaveDocument(videoID string, document map[string]any) (map[string]any, error) {
	if document == nil {
		return nil, errors.New("document is required")
	}
	endpoint, err := documentEndpoint(videoID, "")
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodPut, endpoint, document, &result)
	return result, err
}

// DocumentHistory lists a document's earlier versions, newest first.
func (s *Service) DocumentHistory(videoID string) (map[string]any, error) {
	endpoint, err := documentEndpoint(videoID, "history")
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	return result, err
}

// DocumentVersion reads one earlier version of a document.
func (s *Service) DocumentVersion(videoID string, version int) (map[string]any, error) {
	endpoint, err := versionEndpoint(videoID, version)
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	return result, err
}

// RestoreDocument makes an earlier version the document again. rev is the
// revision the caller has open; a newer one on disk is a conflict.
func (s *Service) RestoreDocument(videoID string, version, rev int) (map[string]any, error) {
	endpoint, err := versionEndpoint(videoID, version)
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodPost, endpoint+"/restore", map[string]any{"rev": rev}, &result)
	return result, err
}

// SetDocumentAxis records the imported subtitle axis a run on this video must
// land on, or clears it when axis is nil. It is stored beside the document
// rather than carried in the TaskRequest because the projection consumes it,
// and a cloud task's artifacts are projected locally without its request ever
// reaching the sidecar.
func (s *Service) SetDocumentAxis(videoID string, axis map[string]any) (map[string]any, error) {
	endpoint, err := documentEndpoint(videoID, "axis")
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodPut, endpoint, map[string]any{"axis": axis}, &result)
	return result, err
}

// ImportDocument turns a finished subtitle axis into an editable document
// without running a task: a bilingual or translated file has nothing left for
// the engine to compute.
func (s *Service) ImportDocument(payload map[string]any) (map[string]any, error) {
	if payload == nil {
		return nil, errors.New("import payload is required")
	}
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodPost, "/v1/documents/import", payload, &result)
	return result, err
}

func (s *Service) StartTask(request map[string]any) (map[string]any, error) {
	if s.telemetry != nil && !s.provider.Snapshot().Running {
		s.telemetry.StartFailure("local", "sidecar_unavailable")
	}
	if request == nil {
		return nil, errors.New("task request is required")
	}
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodPost, "/v1/tasks", request, &result)
	return result, err
}

func (s *Service) ListTasks() (map[string]any, error) {
	var result map[string]any
	err := s.provider.DoJSON(context.Background(), http.MethodGet, "/v1/tasks?limit=100", nil, &result)
	return result, err
}

func (s *Service) TaskStatus(taskID string) (map[string]any, error) {
	endpoint, err := taskEndpoint(taskID, "")
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	return result, err
}

func (s *Service) TaskEvents(taskID string, afterCursor int) (map[string]any, error) {
	if afterCursor < 0 {
		return nil, errors.New("event cursor must not be negative")
	}
	endpoint, err := taskEndpoint(taskID, "events")
	if err != nil {
		return nil, err
	}
	endpoint += "?after=" + strconv.Itoa(afterCursor)
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	return result, err
}

func (s *Service) TaskArtifacts(taskID string) (map[string]any, error) {
	endpoint, err := taskEndpoint(taskID, "artifacts")
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodGet, endpoint, nil, &result)
	return result, err
}

func (s *Service) CancelTask(taskID string) (map[string]any, error) {
	return s.taskAction(taskID, "cancel", map[string]any{})
}

func (s *Service) RetryTask(taskID string) (map[string]any, error) {
	return s.taskAction(taskID, "retry", map[string]any{})
}

// RetryTaskAsIs goes on with a task past the stretch it stopped at: what no
// retry put right is kept as it is (`error.can_accept_flawed` offers it).
func (s *Service) RetryTaskAsIs(taskID string) (map[string]any, error) {
	return s.taskAction(taskID, "retry", map[string]any{"accept_flawed": true})
}

func (s *Service) ResumeTask(taskID string) (map[string]any, error) {
	return s.taskAction(taskID, "resume", map[string]any{})
}

func (s *Service) taskAction(taskID, action string, body map[string]any) (map[string]any, error) {
	endpoint, err := taskEndpoint(taskID, action)
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = s.provider.DoJSON(context.Background(), http.MethodPost, endpoint, body, &result)
	return result, err
}

func taskEndpoint(taskID, suffix string) (string, error) {
	if !validTaskID.MatchString(taskID) {
		return "", fmt.Errorf("invalid task id %q", taskID)
	}
	endpoint := "/v1/tasks/" + taskID
	if suffix != "" {
		endpoint += "/" + suffix
	}
	return endpoint, nil
}

func versionEndpoint(videoID string, version int) (string, error) {
	if version < 0 {
		return "", errors.New("invalid document version")
	}
	return documentEndpoint(videoID, "history/"+strconv.Itoa(version))
}

func documentEndpoint(videoID, suffix string) (string, error) {
	if len(videoID) == 0 || len(videoID) > 80 {
		return "", errors.New("invalid document id")
	}
	for _, character := range videoID {
		if (character < 'a' || character > 'z') && (character < 'A' || character > 'Z') && (character < '0' || character > '9') && character != '_' && character != '-' {
			return "", errors.New("invalid document id")
		}
	}
	endpoint := "/v1/documents/" + videoID
	if suffix != "" {
		endpoint += "/" + suffix
	}
	return endpoint, nil
}
