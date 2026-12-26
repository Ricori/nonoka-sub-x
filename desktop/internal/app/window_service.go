package app

import (
	"errors"
	"net/url"
	"runtime"
	"sync"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/aegsubtitles"
	"github.com/Ricori/nonoka-x/desktop/internal/library"
	"github.com/Ricori/nonoka-x/desktop/internal/preferences"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// WindowService coordinates the home, editor and independent video-export
// windows. The editor owns its unsaved-change UI; native close requests are
// forwarded to it and only CloseEditor is allowed to destroy that window.
type WindowService struct {
	mu                     sync.Mutex
	app                    *application.App
	home                   *application.WebviewWindow
	editor                 *application.WebviewWindow
	editorID               string
	backupDraft            map[string]any
	editorClosed           chan struct{}
	closing                bool
	editorVisible          bool
	editorStartState       application.WindowState
	activateEditorTracking func()
	flushEditorWindowState func()
	screenPicker           *screenColorPickerController
	export                 *application.WebviewWindow
	exportDraft            VideoExportDraft
	exportASS              string
	exportASSNoPlates      string
	exportPlatesASS        string
	exportAeg              bool
	exportSerial           uint64
	exportRunning          bool
	exportClosing          bool
	exportVisible          bool
	exportStartState       application.WindowState
	activateExportTracking func()
	flushExportWindowState func()
	onboarding             *application.WebviewWindow
	onboardingVisible      bool
	onboardingClosing      bool
	onboardingReopened     bool
	homeHiddenAtStart      bool
	homeStartState         application.WindowState
	activateHomeTracking   func()
	homeReady              bool
	quitRequested          bool
	pluginJobRunning       func() bool
	readyListenerInstalled bool
	preferences            *preferences.Service
	library                *library.Service
	aegSubtitles           *aegsubtitles.Service
	prepareAeg             func() error
	aegSupported           func() bool
	aegPreparedAt          time.Time
	aegEntryVerified       bool
	aegEntryVerifiedAt     time.Time
}

func NewWindowService(preferencesService *preferences.Service, libraryService *library.Service, aegSubtitleService *aegsubtitles.Service) *WindowService {
	return &WindowService{
		preferences:  preferencesService,
		library:      libraryService,
		aegSubtitles: aegSubtitleService,
		screenPicker: newScreenColorPickerController(),
	}
}

func (s *WindowService) attach(app *application.App, home *application.WebviewWindow) {
	s.mu.Lock()
	s.app = app
	s.home = home
	installReadyListener := !s.readyListenerInstalled
	s.readyListenerInstalled = true
	if installReadyListener {
		app.Window.OnCreate(s.installEditorHooksForWindow)
	}
	s.mu.Unlock()
	if installReadyListener {
		app.Event.On("editor:ready", s.handleEditorReady)
		app.Event.On("export:ready", s.handleExportReady)
		app.Event.On("onboarding:ready", s.handleOnboardingReady)
	}
}

const aegEntryHandoffWindow = 10 * time.Second

func (s *WindowService) isAegSupported() bool {
	if s.aegSupported != nil {
		return s.aegSupported()
	}
	return runtime.GOOS == "windows" && runtime.GOARCH == "amd64"
}

func (s *WindowService) prepareAegStrict() error {
	if !s.isAegSupported() || s.prepareAeg == nil {
		return errors.New("当前平台暂不支持 Aeg 编辑器，请使用 Nonoka 工作台")
	}
	return s.prepareAeg()
}

// PrepareAeg checks the native dependencies before switching or opening a draft.
// A fresh check performed right before OpenEditor or SwitchAegDraft transfers
// once to the newly opened editor window so normal opens do not run the full
// pack, LuaJIT, and VSFilterMod probes twice back-to-back.
func (s *WindowService) PrepareAeg() error {
	s.mu.Lock()
	if s.editor != nil && s.aegEntryVerified {
		valid := s.aegEntryVerifiedAt.IsZero() || time.Since(s.aegEntryVerifiedAt) <= aegEntryHandoffWindow
		s.aegEntryVerified = false
		s.aegEntryVerifiedAt = time.Time{}
		s.mu.Unlock()
		if valid {
			return nil
		}
	} else {
		s.mu.Unlock()
	}
	if err := s.prepareAegStrict(); err != nil {
		return err
	}
	s.mu.Lock()
	if s.editor == nil {
		s.aegPreparedAt = time.Now()
	}
	s.mu.Unlock()
	return nil
}

// SwitchAegDraft transfers an unsaved document once across the editor page reload.
func (s *WindowService) SwitchAegDraft(from, id string, draft map[string]any) error {
	if err := s.prepareAegStrict(); err != nil {
		return err
	}
	entry, err := s.library.Get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.editor == nil || s.closing || s.editorID != from || draft["document_id"] != id || draft["video_id"] != id {
		return errors.New("编辑器或备份所属媒体已变化")
	}
	if err := s.library.SetActiveMedia(id); err != nil {
		return err
	}
	s.editorID = id
	s.backupDraft = draft
	s.aegEntryVerified = true
	s.aegEntryVerifiedAt = time.Now()
	s.editor.SetTitle("Nonoka X · " + entry.Title)
	return nil
}

func (s *WindowService) TakeAegDraft(id string) map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	if id != s.editorID {
		return nil
	}
	draft := s.backupDraft
	s.backupDraft = nil
	return draft
}

func (s *WindowService) OpenEditor(id string) error {
	entry, err := s.library.Get(id)
	if err != nil {
		return err
	}

	var editor *application.WebviewWindow
	for {
		s.mu.Lock()
		if s.closing {
			closed := s.editorClosed
			s.mu.Unlock()
			if closed == nil {
				return errors.New("editor is closing")
			}
			<-closed
			continue
		}
		if s.app == nil || s.home == nil {
			s.mu.Unlock()
			return errors.New("application window is not ready")
		}
		if s.editor != nil {
			editor = s.editor
			visible := s.editorVisible
			s.mu.Unlock()
			if visible {
				editor.Show()
				editor.Focus()
			}
			return nil
		}

		options := editorWindowOptions(s.preferences, id, entry.Title)
		options, deferredState := deferWindowStart(options)
		editor = s.app.Window.NewWithOptions(options)
		closed := make(chan struct{})
		s.editorID = id
		s.editorClosed = closed
		s.editorVisible = false
		s.editorStartState = deferredState
		app := s.app
		tracker := trackWindowState(s.preferences, "editor", app, editor)
		s.activateEditorTracking = tracker.Activate
		s.flushEditorWindowState = tracker.Flush
		library.SetEditorWindow(s.library, editor)
		_ = s.library.SetActiveMedia(id)
		// Publish the closeable editor only after its hooks and shared state are
		// ready. The WindowManager creation hook is installed before this window
		// is run, so startup failures cannot race hook installation.
		s.editor = editor
		openingAeg := s.preferences != nil && s.preferences.Get().EditorMode == "aeg"
		if openingAeg && !s.aegPreparedAt.IsZero() && time.Since(s.aegPreparedAt) <= aegEntryHandoffWindow {
			s.aegEntryVerified = true
			s.aegEntryVerifiedAt = time.Now()
		} else {
			s.aegEntryVerified = false
			s.aegEntryVerifiedAt = time.Time{}
		}
		s.aegPreparedAt = time.Time{}
		s.mu.Unlock()
		break
	}
	return nil
}

func (s *WindowService) handleEditorReady(event *application.CustomEvent) {
	id, ok := event.Data.(string)
	if !ok || (event.Sender != "" && event.Sender != "editor") {
		return
	}
	s.mu.Lock()
	if s.editor == nil || s.editorID != id || s.closing || s.editorVisible {
		s.mu.Unlock()
		return
	}
	editor, home := s.editor, s.home
	startState := s.editorStartState
	activateTracking := s.activateEditorTracking
	s.editorVisible = true
	s.mu.Unlock()

	showDeferredWindow(editor, startState)
	if activateTracking != nil {
		activateTracking()
	}
	editor.Focus()
	if home != nil {
		home.Hide()
	}
}

func editorWindowOptions(store *preferences.Service, id, title string) application.WebviewWindowOptions {
	return applyWindowOptions(store, "editor", applyWindowTheme(store, "editor", application.WebviewWindowOptions{
		Name:            "editor",
		Title:           "Nonoka X · " + title,
		Width:           1440,
		Height:          900,
		MinWidth:        960,
		MinHeight:       620,
		InitialPosition: application.WindowCentered,
		StartState:      application.WindowStateNormal,
		Hidden:          true,
		URL:             "/editor.html?id=" + url.QueryEscape(id),
		Frameless:       runtime.GOOS == "windows",
		Mac: application.MacWindow{
			TitleBar:                application.MacTitleBarHiddenInsetUnified,
			InvisibleTitleBarHeight: 48,
			TabbingMode:             application.MacWindowTabbingModeDisallowed,
		},
		Windows: application.WindowsWindow{
			NonClientRegionSupport:     true,
			WebView2CompositionHosting: true,
		},
	}))
}

// CloseEditor is called only after the editor has resolved its unsaved state.
func (s *WindowService) CloseEditor() {
	s.mu.Lock()
	if s.closing {
		closed := s.editorClosed
		s.mu.Unlock()
		if closed != nil {
			<-closed
		}
		return
	}
	editor := s.editor
	if editor == nil {
		home := s.home
		s.mu.Unlock()
		if home != nil {
			home.Show()
			home.Focus()
		}
		return
	}
	s.closing = true
	closed := s.editorClosed
	flushWindowState := s.flushEditorWindowState
	s.mu.Unlock()
	s.StopScreenColorPicker("")
	if flushWindowState != nil {
		flushWindowState()
	}
	editor.Close()
	if closed != nil {
		<-closed
	}
}

func (s *WindowService) installEditorHooks(editor *application.WebviewWindow) {
	editor.RegisterHook(events.Common.WindowClosing, func(event *application.WindowEvent) {
		s.StopScreenColorPicker("")
		s.mu.Lock()
		if s.editor != editor {
			s.mu.Unlock()
			return
		}
		if !s.closing {
			s.quitRequested = false
			app := s.app
			editorID := s.editorID
			s.mu.Unlock()
			event.Cancel()
			if app != nil {
				app.Event.Emit("editor:request-close", editorID)
			}
			return
		}
		closed := s.editorClosed
		s.editor = nil
		s.editorID = ""
		s.backupDraft = nil
		s.aegEntryVerified = false
		s.aegPreparedAt = time.Time{}
		s.editorVisible = false
		s.editorStartState = application.WindowStateNormal
		s.activateEditorTracking = nil
		s.flushEditorWindowState = nil
		home := s.home
		app := s.app
		quitting := s.quitRequested
		s.mu.Unlock()

		library.SetEditorWindow(s.library, nil)
		_ = s.library.SetActiveMedia("")
		if quitting {
			// Finish CloseEditor's wait before asking Wails to quit.
			go func() {
				if closed != nil {
					s.releaseEditorAfterWindowRemoval(editor.ID(), closed)
				}
				s.RequestQuit()
			}()
			return
		}
		if home != nil {
			home.Show()
			home.Focus()
		}
		if app != nil {
			app.Event.Emit("home:refresh", true)
		}
		if closed != nil {
			go s.releaseEditorAfterWindowRemoval(editor.ID(), closed)
		}
	})
}

func (s *WindowService) installEditorHooksForWindow(window application.Window) {
	if window.Name() != "editor" {
		return
	}
	editor, ok := window.(*application.WebviewWindow)
	if !ok {
		return
	}
	s.installEditorHooks(editor)
}

func (s *WindowService) releaseEditorAfterWindowRemoval(id uint, closed chan struct{}) {
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		if _, exists := s.app.Window.GetByID(id); !exists {
			break
		}
		<-ticker.C
	}

	s.mu.Lock()
	if s.editorClosed == closed {
		s.editorClosed = nil
		s.closing = false
	}
	s.mu.Unlock()
	close(closed)
}

// PickScreenColor picks a desktop pixel for the NNK style editor.
func (s *WindowService) PickScreenColor() (string, error) {
	return pickScreenColor()
}

// StartScreenColorPicker starts a temporary native session for the Aeg Style Editor.
// The Windows driver samples only while that session is active.
func (s *WindowService) StartScreenColorPicker(sessionID string) error {
	s.mu.Lock()
	app := s.app
	editor := s.editor
	picker := s.screenPicker
	s.mu.Unlock()
	if app == nil || editor == nil {
		return errors.New("editor window is not ready")
	}
	if picker == nil {
		return errors.New("screen color picker is unavailable")
	}
	return picker.start(sessionID, func(event screenColorPickerEvent) {
		app.Event.Emit(screenColorPickerEventName, event)
	})
}

// StopScreenColorPicker stops the matching temporary sampling session. A stale stop
// from a previously closed dialog cannot stop a newer picker session.
func (s *WindowService) StopScreenColorPicker(sessionID string) {
	s.mu.Lock()
	picker := s.screenPicker
	s.mu.Unlock()
	if picker != nil {
		picker.stop(sessionID)
	}
}

// editorIsOpen reports whether the editor window is holding a session, which
// defers a mandatory update install until the user closes it.
func (s *WindowService) editorIsOpen() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.editor != nil
}
