package app

import (
	"runtime"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// The tray and the close prompt are Windows only; macOS keeps its Dock behaviour.
const trayEnabled = runtime.GOOS == "windows"

type quitStep int

const (
	quitNow quitStep = iota
	quitAfterExport
	quitAfterEditor
)

func (s *WindowService) attachTray(app *application.App, home *application.WebviewWindow, pluginJobRunning func() bool) {
	s.pluginJobRunning = pluginJobRunning
	if !trayEnabled {
		return
	}
	app.Event.On("home:ready", func(event *application.CustomEvent) {
		if event.Sender == "" || event.Sender == "home" {
			s.mu.Lock()
			s.homeReady = true
			s.mu.Unlock()
		}
	})
	home.RegisterHook(events.Common.WindowClosing, s.handleHomeClosing)

	menu := application.NewMenu()
	menu.Add("打开主窗口").OnClick(func(*application.Context) { s.revealWindow() })
	menu.AddSeparator()
	menu.Add("退出").OnClick(func(*application.Context) { s.RequestQuit() })
	tray := app.SystemTray.New()
	tray.SetTooltip("Nonoka Sub X")
	tray.SetMenu(menu)
	// The handler runs on the UI thread, which must not wait for s.mu.
	tray.OnClick(func() { go s.revealWindow() })
}

// handleHomeClosing leaves the decision to the page: it quits when nothing is
// running, and otherwise asks whether to quit or hide to the tray.
func (s *WindowService) handleHomeClosing(event *application.WindowEvent) {
	s.mu.Lock()
	app, ready := s.app, s.homeReady
	working := s.exportRunning
	s.quitRequested = false
	s.mu.Unlock()
	if app.Context().Err() != nil {
		return // Already quitting.
	}
	event.Cancel()
	if !ready {
		// A page that never loaded cannot ask.
		s.RequestQuit()
		return
	}
	app.Event.Emit("home:request-close", working || s.pluginJobRunning())
}

// MinimizeToTray hides home; the tray icon or a second launch brings it back.
func (s *WindowService) MinimizeToTray() {
	s.mu.Lock()
	home := s.home
	s.mu.Unlock()
	if home != nil && trayEnabled {
		home.Hide()
	}
}

// revealWindow brings back whichever window the user was last working in.
func (s *WindowService) revealWindow() {
	s.mu.Lock()
	var window *application.WebviewWindow
	starting := false
	switch {
	case s.onboarding != nil && s.onboardingVisible:
		window = s.onboarding
	case s.editor != nil && s.editorVisible:
		window = s.editor
	default:
		// Start-up is still deciding between onboarding and home.
		starting = s.home == nil || s.homeHiddenAtStart
	}
	s.mu.Unlock()
	if starting {
		return
	}
	if window == nil {
		s.ShowHome()
		return
	}
	window.Show()
	window.Focus()
}

// RequestQuit exits the app. A running export or an open editor is asked to
// close first, and its closing hook resumes the quit unless CancelQuit ran.
func (s *WindowService) RequestQuit() {
	s.mu.Lock()
	app := s.app
	if app == nil {
		s.mu.Unlock()
		return
	}
	s.quitRequested = true
	step := s.nextQuitStep()
	export, jobID := s.export, s.exportDraft.JobID
	editor, editorID := s.editor, s.editorID
	s.mu.Unlock()

	switch step {
	case quitAfterExport:
		export.Show()
		export.Focus()
		app.Event.Emit("export:request-close", jobID)
	case quitAfterEditor:
		editor.Show()
		editor.Focus()
		app.Event.Emit("editor:request-close", editorID)
	default:
		app.Quit()
	}
}

// CancelQuit is called when the user backs out of a window's close prompt.
func (s *WindowService) CancelQuit() {
	s.mu.Lock()
	s.quitRequested = false
	s.mu.Unlock()
}

// nextQuitStep requires s.mu.
func (s *WindowService) nextQuitStep() quitStep {
	if s.export != nil && s.exportRunning && !s.exportClosing {
		return quitAfterExport
	}
	if s.editor != nil && s.editorVisible && !s.closing {
		return quitAfterEditor
	}
	return quitNow
}
