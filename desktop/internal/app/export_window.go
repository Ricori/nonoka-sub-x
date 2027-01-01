package app

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/Ricori/nonoka-x/desktop/internal/library"
	"github.com/Ricori/nonoka-x/desktop/internal/preferences"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// VideoExportDraft describes the immutable snapshot held for an independent
// export window. The potentially large ASS text stays in Go and is never sent
// back through the webview bridge.
type VideoExportDraft struct {
	JobID        string          `json:"jobId"`
	ProgressID   string          `json:"progressId"`
	MediaID      string          `json:"mediaId"`
	DefaultName  string          `json:"defaultName"`
	// ExportDir is the initial export directory (saved default if available,
	// otherwise the source video's folder or a fallback user directory).
	ExportDir string `json:"exportDir"`
	// SourceDir is the source video's folder when available on disk.
	SourceDir string `json:"sourceDir"`
	// CustomDir reports whether ExportDir came from the saved default preference.
	CustomDir    bool            `json:"customDir"`
	T0           float64         `json:"t0"`
	T1           float64         `json:"t1"`
	Pieces       []library.Range `json:"pieces,omitempty"`
	RangeLabel   string          `json:"rangeLabel"`
	MissingFonts []string        `json:"missingFonts"`
	Aeg          bool            `json:"aeg"`
	// HasCoverBoxes is true when the subtitle snapshot contains on-screen text
	// cover boxes that can be erased with LaMa before burning.
	HasCoverBoxes bool `json:"hasCoverBoxes"`
	// Source lets the window estimate the output size as the knobs change.
	Source library.ExportSource `json:"source"`
}

type VideoExportResult struct {
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	Encoder string `json:"encoder"`
}

// OpenVideoExport creates one modeless native export window. One window is
// enough for now: while it exists a second request focuses it instead of
// replacing the subtitle snapshot of a running encode. pieces are the source
// ranges to join in order; ass is already in output time. When the document
// has on-screen text cover boxes, assNoPlates (output time, plates omitted)
// and platesAss (source time, plates only) enable the LaMa erase option.
func (s *WindowService) OpenVideoExport(mediaID, defaultName, ass, assNoPlates, platesAss string, pieces []library.Range, rangeLabel string, missingFonts []string) error {
	return s.openVideoExport(mediaID, defaultName, ass, assNoPlates, platesAss, pieces, rangeLabel, missingFonts, false)
}

// OpenAegVideoExport opens the same native encoder window with an Aeg ASS
// snapshot. Burned output uses the fixed VSFilterMod service.
func (s *WindowService) OpenAegVideoExport(mediaID, defaultName, ass string, pieces []library.Range, rangeLabel string, missingFonts []string) error {
	if err := s.prepareAegStrict(); err != nil {
		return err
	}
	return s.openVideoExport(mediaID, defaultName, ass, "", "", pieces, rangeLabel, missingFonts, true)
}

func (s *WindowService) openVideoExport(mediaID, defaultName, ass, assNoPlates, platesAss string, pieces []library.Range, rangeLabel string, missingFonts []string, aeg bool) error {
	if strings.TrimSpace(mediaID) == "" || strings.TrimSpace(ass) == "" || len(pieces) == 0 {
		return errors.New("invalid video export draft")
	}
	if _, err := s.library.Get(mediaID); err != nil {
		return err
	}

	s.mu.Lock()
	if s.app == nil {
		s.mu.Unlock()
		return errors.New("application window is not ready")
	}
	if s.export != nil {
		if err := exportModeMismatch(s.exportAeg, aeg); err != nil {
			s.mu.Unlock()
			return err
		}
		window := s.export
		visible := s.exportVisible
		s.mu.Unlock()
		if visible {
			window.Show()
			window.Focus()
		}
		return nil
	}

	s.exportSerial++
	jobID := fmt.Sprintf("video_export_%d", s.exportSerial)
	hasCover := strings.TrimSpace(platesAss) != "" && strings.TrimSpace(assNoPlates) != ""
	source := library.ProbeExportSource(s.library, mediaID)
	sourceDir := library.SourceDirectory(s.library, mediaID)
	savedDir := ""
	if s.preferences != nil {
		savedDir = s.preferences.Get().VideoExportDir
	}
	exportDir, customDir := resolveInitialExportDir(savedDir, sourceDir)
	draft := VideoExportDraft{
		JobID: jobID, ProgressID: "exp_" + mediaID,
		MediaID: mediaID, DefaultName: defaultName,
		ExportDir: exportDir, SourceDir: sourceDir, CustomDir: customDir,
		Pieces: append([]library.Range(nil), pieces...), RangeLabel: rangeLabel,
		MissingFonts:  append([]string(nil), missingFonts...),
		Aeg:           aeg,
		HasCoverBoxes: hasCover,
		Source:        source,
	}
	options, deferredState := deferWindowStart(exportWindowOptions(s.preferences, jobID, defaultName))
	window := s.app.Window.NewWithOptions(options)
	s.export = window
	s.exportDraft = draft
	s.exportASS = ass
	s.exportASSNoPlates = assNoPlates
	s.exportPlatesASS = platesAss
	s.exportAeg = aeg
	s.exportRunning = false
	s.exportClosing = false
	s.exportVisible = false
	s.exportStartState = deferredState
	tracker := trackWindowState(s.preferences, "export", s.app, window)
	s.activateExportTracking = tracker.Activate
	s.flushExportWindowState = tracker.Flush
	s.mu.Unlock()

	library.SetExportWindow(s.library, window)
	s.installExportHooks(window)
	return nil
}

func exportModeMismatch(existingAeg, requestedAeg bool) error {
	if existingAeg == requestedAeg {
		return nil
	}
	return errors.New("当前视频导出窗口使用另一编辑器的字幕快照，请先关闭该窗口后重试")
}

func exportWindowOptions(store *preferences.Service, jobID, defaultName string) application.WebviewWindowOptions {
	title := strings.TrimSuffix(defaultName, ".mp4")
	if title == "" {
		title = "视频"
	}
	return applyWindowOptions(store, "export", applyWindowTheme(store, "editor", application.WebviewWindowOptions{
		Name:            "export",
		Title:           "导出视频 · " + title,
		Width:           600,
		Height:          760,
		MinWidth:        520,
		MinHeight:       740,
		InitialPosition: application.WindowCentered,
		StartState:      application.WindowStateNormal,
		Hidden:          true,
		URL:             "/export.html?job=" + url.QueryEscape(jobID),
		// Same chrome as the editor: the page draws its own title bar.
		Frameless: runtime.GOOS == "windows",
		Mac: application.MacWindow{
			TitleBar:                application.MacTitleBarHiddenInsetUnified,
			InvisibleTitleBarHeight: 44,
			TabbingMode:             application.MacWindowTabbingModeDisallowed,
		},
		Windows: application.WindowsWindow{
			NonClientRegionSupport:     true,
			WebView2CompositionHosting: true,
		},
	}))
}

func (s *WindowService) handleExportReady(event *application.CustomEvent) {
	jobID, ok := event.Data.(string)
	if !ok || (event.Sender != "" && event.Sender != "export") {
		return
	}
	s.mu.Lock()
	if s.export == nil || s.exportDraft.JobID != jobID || s.exportClosing || s.exportVisible {
		s.mu.Unlock()
		return
	}
	window := s.export
	startState := s.exportStartState
	activateTracking := s.activateExportTracking
	s.exportVisible = true
	s.mu.Unlock()
	showDeferredWindow(window, startState)
	if activateTracking != nil {
		activateTracking()
	}
	window.Focus()
}

func (s *WindowService) VideoExportDraft(jobID string) (VideoExportDraft, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.export == nil || s.exportDraft.JobID != jobID {
		return VideoExportDraft{}, errors.New("video export draft is unavailable")
	}
	draft := s.exportDraft
	draft.MissingFonts = append([]string(nil), draft.MissingFonts...)
	draft.Pieces = append([]library.Range(nil), draft.Pieces...)
	return draft, nil
}

// ChooseVideoExportDir lets the user pick an export directory from the export
// window and remembers it as the default for future video exports. Returns ""
// when cancelled.
func (s *WindowService) ChooseVideoExportDir(currentDir string) (string, error) {
	s.mu.Lock()
	app := s.app
	window := s.export
	if window == nil {
		window = s.editor
	}
	if window == nil {
		window = s.home
	}
	sourceDir := s.exportDraft.SourceDir
	s.mu.Unlock()
	if app == nil || window == nil {
		return "", errors.New("application window is not ready")
	}
	dialog := app.Dialog.OpenFile().
		SetTitle("选择导出位置").
		AttachToWindow(window).
		CanChooseDirectories(true).
		CanChooseFiles(false).
		CanCreateDirectories(true)
	initial := strings.TrimSpace(currentDir)
	if !existingDir(initial) && s.preferences != nil {
		initial = s.preferences.Get().VideoExportDir
	}
	if !existingDir(initial) {
		initial = sourceDir
	}
	if existingDir(initial) {
		dialog.SetDirectory(filepath.Clean(initial))
	}
	picked, err := dialog.PromptForSingleSelection()
	if dialogDismissed(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	picked = strings.TrimSpace(picked)
	if picked == "" {
		return "", nil
	}
	resolved, err := filepath.Abs(picked)
	if err != nil {
		return "", err
	}
	if !existingDir(resolved) {
		return "", errors.New("选择的导出位置不可访问")
	}
	if s.preferences != nil {
		if _, err := s.preferences.Save(map[string]any{"videoExportDir": resolved}); err != nil {
			return "", err
		}
	}
	return resolved, nil
}

// ResetVideoExportDir clears the saved default export directory and returns the
// fallback folder for the current export draft (typically the source video folder).
func (s *WindowService) ResetVideoExportDir() (string, error) {
	if s.preferences != nil {
		if _, err := s.preferences.Save(map[string]any{"videoExportDir": ""}); err != nil {
			return "", err
		}
	}
	s.mu.Lock()
	sourceDir := s.exportDraft.SourceDir
	s.mu.Unlock()
	dir, _ := resolveInitialExportDir("", sourceDir)
	return dir, nil
}

func resolveInitialExportDir(savedDir, sourceDir string) (string, bool) {
	if dir := strings.TrimSpace(savedDir); dir != "" && existingDir(dir) {
		return filepath.Clean(dir), true
	}
	if dir := strings.TrimSpace(sourceDir); dir != "" && existingDir(dir) {
		return filepath.Clean(dir), false
	}
	if fallback := defaultFallbackExportDir(); fallback != "" {
		return fallback, false
	}
	return "", false
}

func defaultFallbackExportDir() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	desktop := filepath.Join(home, "Desktop")
	if existingDir(desktop) {
		return desktop
	}
	if existingDir(home) {
		return home
	}
	return ""
}

func existingDir(path string) bool {
	if strings.TrimSpace(path) == "" || !filepath.IsAbs(path) {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// RunVideoExport owns the long-running call on behalf of the export window.
// The source, subtitle text and output range come only from the stored draft;
// the renderer can change encoding knobs, output folder and file name but
// cannot silently swap the project. burn false leaves the subtitles out of the picture.
func (s *WindowService) RunVideoExport(jobID string, crf int, preset string, scaleH int, abr, container string, gpu, erase, burn bool, outputDir, fileName string) (VideoExportResult, error) {
	s.mu.Lock()
	if s.export == nil || s.exportDraft.JobID != jobID {
		s.mu.Unlock()
		return VideoExportResult{}, errors.New("video export draft is unavailable")
	}
	if s.exportRunning {
		s.mu.Unlock()
		return VideoExportResult{}, errors.New("video export is already running")
	}
	draft := s.exportDraft
	selection := selectVideoExport(draft, s.exportASS, s.exportASSNoPlates, s.exportPlatesASS, burn, erase, fileName)
	ass := selection.ass
	s.exportRunning = true
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if s.exportDraft.JobID == jobID {
			s.exportRunning = false
		}
		s.mu.Unlock()
	}()
	dir := strings.TrimSpace(outputDir)
	var result library.ExportResult
	var err error
	if selection.renderAeg {
		if s.aegSubtitles == nil {
			return VideoExportResult{}, errors.New("Aeg subtitle renderer is unavailable")
		}
		renderer := s.aegSubtitles
		prepareRenderer := func() (library.FrameCompositor, func(), error) {
			sessionID, openErr := renderer.OpenRenderer(ass)
			if openErr != nil {
				return nil, nil, openErr
			}
			composite := func(width, height int, seconds float64, frame []byte) ([]byte, error) {
				return renderer.CompositeBGRX(sessionID, width, height, seconds, frame)
			}
			return composite, func() { _ = renderer.CloseRenderer(sessionID) }, nil
		}
		result, err = library.ExportAegVideoPieces(
			s.library, draft.MediaID, dir, selection.name, draft.Pieces,
			crf, preset, scaleH, abr, container, gpu, prepareRenderer,
		)
	} else {
		result, err = library.ExportVideoPiecesWithEraseToDir(
			s.library, draft.MediaID, dir, selection.name, ass, draft.Pieces,
			crf, preset, scaleH, abr, container, gpu, selection.erase,
		)
	}
	return VideoExportResult{Path: result.Path, Size: result.Size, Encoder: result.Encoder}, err
}

type videoExportSelection struct {
	name      string
	ass       string
	erase     library.EraseOptions
	renderAeg bool
}

func selectVideoExport(draft VideoExportDraft, ass, assNoPlates, platesASS string, burn, erase bool, fileName string) videoExportSelection {
	selection := videoExportSelection{name: draft.DefaultName, ass: ass, renderAeg: draft.Aeg && burn}
	if !draft.Aeg && erase && draft.HasCoverBoxes {
		selection.ass = assNoPlates
		selection.erase = library.EraseOptions{Enabled: true, PlatesASS: platesASS}
	}
	if !burn {
		selection.ass = ""
		selection.name = cleanExportName(selection.name)
	}
	if custom := strings.TrimSpace(fileName); custom != "" {
		selection.name = custom
	}
	return selection
}

// cleanExportName marks a subtitle-free export so it does not land on top of
// the burned-in one.
func cleanExportName(name string) string {
	ext := filepath.Ext(name)
	return strings.TrimSuffix(name, ext) + " - 无字幕" + ext
}

func (s *WindowService) CloseVideoExport() {
	s.mu.Lock()
	window := s.export
	if window == nil {
		s.mu.Unlock()
		return
	}
	if s.exportClosing {
		s.mu.Unlock()
		return
	}
	s.exportClosing = true
	running := s.exportRunning
	mediaID := s.exportDraft.MediaID
	flush := s.flushExportWindowState
	s.mu.Unlock()

	if running {
		_ = s.library.CancelExport(mediaID)
	}
	if flush != nil {
		flush()
	}
	window.Close()
}

func (s *WindowService) installExportHooks(window *application.WebviewWindow) {
	window.RegisterHook(events.Common.WindowClosing, func(event *application.WindowEvent) {
		s.mu.Lock()
		if s.export != window {
			s.mu.Unlock()
			return
		}
		if !s.exportClosing {
			s.quitRequested = false
			app := s.app
			jobID := s.exportDraft.JobID
			s.mu.Unlock()
			event.Cancel()
			if app != nil {
				app.Event.Emit("export:request-close", jobID)
			}
			return
		}
		s.export = nil
		s.exportDraft = VideoExportDraft{}
		s.exportASS = ""
		s.exportASSNoPlates = ""
		s.exportPlatesASS = ""
		s.exportAeg = false
		s.exportRunning = false
		s.exportClosing = false
		s.exportVisible = false
		s.exportStartState = application.WindowStateNormal
		s.activateExportTracking = nil
		s.flushExportWindowState = nil
		quitting := s.quitRequested
		s.mu.Unlock()
		library.SetExportWindow(s.library, nil)
		if quitting {
			s.RequestQuit()
		}
	})
}
