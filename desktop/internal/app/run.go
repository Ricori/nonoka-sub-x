package app

import (
	"context"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/aegaudio"
	"github.com/Ricori/nonoka-x/desktop/internal/aegsubtitles"
	"github.com/Ricori/nonoka-x/desktop/internal/assstyles"
	"github.com/Ricori/nonoka-x/desktop/internal/automation"
	"github.com/Ricori/nonoka-x/desktop/internal/batchqueue"
	"github.com/Ricori/nonoka-x/desktop/internal/cloud"
	"github.com/Ricori/nonoka-x/desktop/internal/hotpatch"
	"github.com/Ricori/nonoka-x/desktop/internal/library"
	"github.com/Ricori/nonoka-x/desktop/internal/managedtools"
	"github.com/Ricori/nonoka-x/desktop/internal/plugins"
	"github.com/Ricori/nonoka-x/desktop/internal/preferences"
	"github.com/Ricori/nonoka-x/desktop/internal/provider"
	"github.com/Ricori/nonoka-x/desktop/internal/screentext"
	"github.com/Ricori/nonoka-x/desktop/internal/selfupdate"
	"github.com/Ricori/nonoka-x/desktop/internal/sidecar"
	"github.com/Ricori/nonoka-x/desktop/internal/sysfonts"
	"github.com/Ricori/nonoka-x/desktop/internal/taskhistory"
	"github.com/Ricori/nonoka-x/desktop/internal/telemetry"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const lifecycleTimeout = 20 * time.Second

var bundledFontNames = []string{"FZZhunYuan.woff2", "JingNanBoBoHei.woff2"}

func init() {
	application.RegisterEvent[[]string]("files:dropped")
	application.RegisterEvent[bool]("files:dragging")
	application.RegisterEvent[[]library.Entry]("library:changed")
	application.RegisterEvent[string]("editor:request-close")
	application.RegisterEvent[string]("document:replaced")
	application.RegisterEvent[string]("export:ready")
	application.RegisterEvent[string]("export:request-close")
	application.RegisterEvent[bool]("onboarding:ready")
	application.RegisterEvent[bool]("home:ready")
	application.RegisterEvent[bool]("home:refresh")
	application.RegisterEvent[bool]("home:request-close")
	application.RegisterEvent[string]("home:open-settings")
	application.RegisterEvent[bool]("runtime:changed")
	application.RegisterEvent[selfupdate.Status]("update:status")
	application.RegisterEvent[map[string]string]("update:ready")
	application.RegisterEvent[RelocationProgress]("storage:progress")
	application.RegisterEvent[automation.DialogEvent]("automation:dialog")
	application.RegisterEvent[automation.TextExtentsEvent]("automation:text-extents")
	application.RegisterEvent[automation.ProgressEvent]("automation:progress")
	application.RegisterEvent[automation.LogEvent]("automation:log")
	application.RegisterEvent[map[string]any](screentext.ProgressEvent)
	application.RegisterEvent[map[string]any](screentext.DocumentChangedEvent)
}

// Run owns the desktop lifecycle. Sidecar startup failure is intentionally
// non-fatal: the shell remains available so the settings/runtime UI can explain
// what is missing. The failure is retained in the manager's safe Snapshot.
func Run(assets fs.FS) error {
	// Before anything resolves an executable: a macOS app started from Finder
	// inherits launchd's bare PATH, so the user's own CLIs (local agents, a bare
	// NONOKA_PYTHON name) would otherwise be missed. Nonoka X's tools never use it.
	managedtools.EnsureSearchPath()
	announceOfflinePack()
	selfupdate.CleanupReplacedExecutables()
	dataDirectory, err := DataDirectory()
	if err != nil {
		return err
	}
	running, claimed := claimInstance(dataDirectory)
	if !claimed {
		return nil
	}
	defer running.release()
	// After the instance claim: every Select counts one trial launch of the patch.
	hotStore := hotpatch.Open(dataDirectory, selfupdate.Version)
	if selfupdate.HotPatchAllowed() {
		activePatch = hotStore.Select()
	}
	if activePatch != nil {
		log.Printf("running hot patch %d", activePatch.Patch)
		assets = activePatch.Frontend()
	}
	resourceRoot, resourceErr := ensureBundledResources(dataDirectory)
	if resourceErr != nil {
		log.Printf("bundled resources for Automation: %v", resourceErr)
	}
	if resourceRoot == "" {
		resourceRoot = packagedResourceRoot()
	}
	var ensureAeg func() error
	var pack *aegPack
	if runtime.GOOS == "windows" && runtime.GOARCH == "amd64" {
		pack = newAegPack(dataDirectory, aegBase, aegWindowsDigest)
		resourceRoot = pack.root
		ensureAeg = pack.ensure
	}
	automationRuntimeDirectory := ""
	automationDirectory := ""
	if resourceRoot != "" {
		automationRuntimeDirectory = filepath.Join(resourceRoot, "automation-runtime", runtime.GOOS+"-"+runtime.GOARCH)
		automationDirectory = filepath.Join(resourceRoot, "automation")
	}
	var applicationInstance *application.App
	automationService, err := automation.NewService(automation.Config{
		DataDirectory:       dataDirectory,
		RuntimeDirectory:    automationRuntimeDirectory,
		EnsureResources:     ensureAeg,
		AutomationDirectory: automationDirectory,
		EventEmitter: func(name string, payload any) {
			if applicationInstance != nil {
				applicationInstance.Event.Emit(name, payload)
			}
		},
	})
	if err != nil {
		return err
	}
	libraryService, err := library.New(dataDirectory)
	if err != nil {
		return err
	}
	aegAudioService := aegaudio.New(dataDirectory, func(mediaID string) (aegaudio.Source, error) {
		path, protectedPaths, err := library.ResolveAudioClipSource(libraryService, mediaID)
		if err != nil {
			return aegaudio.Source{}, err
		}
		return aegaudio.Source{Path: path, ProtectedPaths: protectedPaths}, nil
	})
	aegSubtitleService := aegsubtitles.NewService()
	aegsubtitles.SetResourceLoader(aegSubtitleService, ensureAeg)
	if resourceRoot != "" {
		aegsubtitles.SetRendererResource(aegSubtitleService, filepath.Join(resourceRoot, "subtitle-renderer", "windows-amd64", "VSFilterMod.dll"))
	}
	fonts := make(map[string][]byte, len(bundledFontNames))
	for _, name := range bundledFontNames {
		data, readErr := fs.ReadFile(assets, "fonts/"+name)
		if readErr != nil {
			log.Printf("bundled font %s: %v", name, readErr)
			continue
		}
		fonts[name] = data
	}
	library.SetBundledFonts(libraryService, fonts)
	preferencesService, err := preferences.New(dataDirectory)
	if err != nil {
		return err
	}
	assStyleService, err := assstyles.New(dataDirectory)
	if err != nil {
		return err
	}
	systemFontService := sysfonts.New()
	// Constructed after preferences so the first launch can lift any history
	// still sitting in preferences.json before that file is rewritten.
	taskHistoryService, err := taskhistory.New(dataDirectory)
	if err != nil {
		return err
	}
	batchQueueService, err := batchqueue.New(dataDirectory)
	if err != nil {
		return err
	}
	pluginService, err := plugins.New(dataDirectory, libraryService)
	if err != nil {
		return err
	}
	config, configErr := SidecarConfig()
	manager := sidecar.New(config)
	pythonBootstrap := NewPythonBootstrap(dataDirectory, manager)
	// A launcher from before the harness packages gets them in the
	// background; the sidecar keeps running on it meanwhile.
	go pythonBootstrap.TopUpLauncher()
	if configErr != nil {
		log.Printf("sidecar configuration: %v", configErr)
	}
	// No interpreter carries the bootstrap dependencies yet. Starting nothing
	// keeps the sidecar reported as down, which is what puts the managed-Python
	// installer in front of the user instead of a sidecar that cannot provision.
	if config.Executable != "" {
		startupContext, cancel := context.WithTimeout(context.Background(), lifecycleTimeout)
		_, startErr := manager.Start(startupContext)
		cancel()
		if startErr != nil {
			log.Printf("sidecar startup: %v", startErr)
			// Not vouched for this launch; repeated failures drop the patch.
			if activePatch != nil {
				activePatch.Fail()
			}
		}
	}
	providerService, err := provider.New(manager, pythonBootstrap)
	if err != nil {
		return err
	}
	// Diagnostic failures must never prevent opening the desktop.
	diagnosticService, diagnosticErr := telemetry.New(dataDirectory, selfupdate.Version, manager)
	if diagnosticErr == nil {
		provider.SetTelemetry(providerService, diagnosticService)
	}
	// Plugins reach subtitle documents through the same provider the editor
	// uses, so a plugin write goes through the sidecar's revision check rather
	// than touching document.json behind the editor's back.
	plugins.SetDocuments(pluginService, providerService)
	// And the engine itself: LLM calls, stage runs and the artifacts a run
	// leaves behind. Same provider, granted separately, because it is a much
	// wider surface than the document one and the call site should say so.
	plugins.SetEngine(pluginService, providerService)
	// The editor's on-screen text add-on: its tasks run on the same provider.
	screenTextService := screentext.New(providerService, libraryService)
	library.SetInpaintEngine(libraryService, providerService)
	cloudService, err := cloud.New(dataDirectory, manager, libraryService)
	if err != nil {
		return err
	}
	cloud.SetAccountPublisher(cloudService, func(ctx context.Context, backend, key string) error {
		return manager.DoJSON(ctx, http.MethodPut, "/v1/settings/cloud", map[string]string{"backend": backend, "key": key}, nil)
	})
	if diagnosticErr == nil {
		cloud.SetTelemetry(cloudService, diagnosticService)
		diagnosticService.Start()
		defer diagnosticService.Close()
	}
	windowService := NewWindowService(preferencesService, libraryService, aegSubtitleService)
	if pack != nil {
		windowService.prepareAeg = func() error { return pack.prepareEditor(aegSubtitleService) }
	}
	storageService := NewStorageService(dataDirectory, manager, libraryService)
	updateService, err := selfupdate.New(dataDirectory)
	if err != nil {
		return err
	}
	selfupdate.AttachHotPatch(updateService, hotStore, activePatch)

	shutdown := sync.OnceValue(func() error {
		running.release()
		// Relays first: a driver polling a sidecar that is shutting down would
		// count that as the sidecar being away. Their state is on disk, and the
		// next launch resumes each one.
		cloudService.Close()
		automationErr := automationService.StopAll()
		shutdownContext, cancel := context.WithTimeout(context.Background(), lifecycleTimeout)
		stopErr := manager.Stop(shutdownContext)
		cancel()
		closeErr := libraryService.Close()
		aegSubtitleCloseErr := aegsubtitles.CloseService(aegSubtitleService)
		// Last thing before the process ends: a build downloaded during this
		// session is swapped in by a helper that waits for us to exit, so the next
		// launch comes up on it.
		selfupdate.InstallOnExit(updateService)
		return errors.Join(automationErr, stopErr, closeErr, aegSubtitleCloseErr)
	})
	// On macOS quitting ends the process inside AppKit and Run never returns, so
	// the shutdown has to happen in the last hook before that. On Windows Run
	// returns, and closing the last window does not reach the hook at all.
	var postShutdown func()
	if runtime.GOOS == "darwin" {
		postShutdown = func() {
			if err := shutdown(); err != nil {
				log.Printf("shutdown: %v", err)
			}
		}
	}

	applicationInstance = application.New(application.Options{
		Name:        "Nonoka Sub X",
		Description: "Nonoka Sub X",
		Services: []application.Service{
			application.NewService(automationService),
			application.NewService(aegAudioService),
			application.NewService(providerService),
			application.NewService(aegSubtitleService),
			application.NewService(libraryService),
			application.NewService(cloudService),
			application.NewService(pluginService),
			application.NewService(preferencesService),
			application.NewService(assStyleService),
			application.NewService(systemFontService),
			application.NewService(taskHistoryService),
			application.NewService(batchQueueService),
			application.NewService(windowService),
			application.NewService(storageService),
			application.NewService(updateService),
			application.NewService(screenTextService),
		},
		Assets: application.AssetOptions{
			Handler:    application.AssetFileServerFS(assets),
			Middleware: sysfonts.Middleware(systemFontService),
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: true,
		},
		Windows:      application.WindowsOptions{WebviewUserDataPath: filepath.Join(dataDirectory, "webview")},
		PostShutdown: postShutdown,
	})
	homeOptions := applyWindowOptions(preferencesService, "home", applyWindowTheme(preferencesService, "home", application.WebviewWindowOptions{
		Name:            "home",
		Title:           "Nonoka Sub X",
		Width:           1180,
		Height:          760,
		MinWidth:        1020,
		MaxWidth:        1418,
		MinHeight:       620,
		InitialPosition: application.WindowCentered,
		URL:             "/index.html",
		EnableFileDrop:  true,
		Frameless:       runtime.GOOS == "windows",
		Mac: application.MacWindow{
			TitleBar: application.MacTitleBarHiddenInsetUnified,
			// Every press in this strip starts a window drag, so it must end where the
			// page's own controls begin: .workspace-scroll's 24px top padding.
			InvisibleTitleBarHeight: 24,
			TabbingMode:             application.MacWindowTabbingModeDisallowed,
		},
		Windows: application.WindowsWindow{
			// Composition hosting is what turns --wails-non-client-region into real
			// WM_NCHITTEST results, so the custom titlebar drags, snap-layouts and
			// caption buttons behave like a native frame instead of a JS mousemove.
			NonClientRegionSupport:     true,
			WebView2CompositionHosting: true,
		},
	}))
	homeOptions, deferredState := deferWindowStart(homeOptions)
	deferHomeForOnboarding := !preferencesService.Get().OnboardingCompleted
	if deferHomeForOnboarding {
		homeOptions.Hidden = true
	}
	home := applicationInstance.Window.NewWithOptions(homeOptions)
	windowService.attach(applicationInstance, home)
	windowService.attachTray(applicationInstance, home, func() bool { return plugins.MediaJobRunning(pluginService) })
	storageService.attach(applicationInstance, home)
	provider.Attach(providerService, applicationInstance, home)
	plugins.Attach(pluginService, applicationInstance, home)
	screentext.Attach(screenTextService, applicationInstance)
	// A missing or unreachable manifest must not block startup: the shell
	// simply stays on the current build.
	if err := selfupdate.Attach(updateService, applicationInstance); err != nil {
		log.Printf("auto update: %v", err)
	} else {
		selfupdate.Start(updateService, windowService.editorIsOpen)
	}
	homeTracker := trackWindowState(preferencesService, "home", applicationInstance, home)
	windowService.configureHomeStart(deferHomeForOnboarding, deferredState, homeTracker.Activate)
	if deferHomeForOnboarding {
		home.OnWindowEvent(events.Common.WindowRuntimeReady, func(_ *application.WindowEvent) {
			time.AfterFunc(3*time.Second, windowService.ensureInitialWindowVisible)
		})
	} else {
		if deferredState != application.WindowStateNormal {
			home.OnWindowEvent(events.Common.WindowRuntimeReady, func(_ *application.WindowEvent) { showDeferredWindow(home, deferredState) })
		}
		homeTracker.Activate()
	}
	library.Attach(libraryService, applicationInstance, home)
	home.OnWindowEvent(events.Common.WindowFilesDropped, func(event *application.WindowEvent) {
		applicationInstance.Event.Emit("files:dropped", event.Context().DroppedFiles())
	})
	attachFileDrop(applicationInstance, home)
	running.listen(windowService.revealWindow)
	runErr := applicationInstance.Run()
	return errors.Join(runErr, shutdown())
}
