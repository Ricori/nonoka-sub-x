package preferences

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/Ricori/nonoka-x/desktop/internal/netproxy"
)

func TestPreferencesPersistValidatedPartialUpdates(t *testing.T) {
	root := t.TempDir()
	service, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	mode := "aeg"
	if !aegEditorSupportedFor(runtime.GOOS, runtime.GOARCH) {
		mode = "nnk"
		if _, err := service.Save(map[string]any{"editorMode": "aeg"}); err == nil {
			t.Fatal("unsupported platform accepted Aeg")
		}
	}
	updated, err := service.Save(map[string]any{"homeTheme": "dark", "editorTheme": "light", "editorMode": mode, "sidebarCollapsed": true})
	if err != nil || updated.HomeTheme != "dark" || updated.EditorTheme != "light" || updated.EditorMode != mode || !updated.SidebarCollapsed || updated.LibraryView != "grid" {
		t.Fatalf("updated = %#v, %v", updated, err)
	}
	reloaded, err := New(root)
	if err != nil || !reflect.DeepEqual(reloaded.Get(), updated) {
		t.Fatalf("reloaded = %#v, %v", reloaded.Get(), err)
	}
	if _, err := service.Save(map[string]any{"libraryView": "tiles"}); err == nil {
		t.Fatal("invalid view was accepted")
	}
	if _, err := service.Save(map[string]any{"editorMode": "legacy"}); err == nil {
		t.Fatal("invalid editor mode was accepted")
	}
	info, err := os.Stat(filepath.Join(root, "preferences.json"))
	if err != nil || (runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0) {
		t.Fatalf("preferences permissions = %v, %v", info.Mode().Perm(), err)
	}
}

func TestEditorModePlatformNormalization(t *testing.T) {
	if !aegEditorSupportedFor("windows", "amd64") || normalizeEditorModeFor("aeg", "windows", "amd64") != "aeg" {
		t.Fatal("windows/amd64 should allow Aeg")
	}
	for _, platform := range [][2]string{{"darwin", "arm64"}, {"darwin", "amd64"}, {"windows", "arm64"}, {"linux", "amd64"}} {
		if aegEditorSupportedFor(platform[0], platform[1]) {
			t.Fatalf("%s/%s should not support Aeg", platform[0], platform[1])
		}
		if got := normalizeEditorModeFor("aeg", platform[0], platform[1]); got != "nnk" {
			t.Fatalf("%s/%s normalized aeg to %q, want nnk", platform[0], platform[1], got)
		}
	}
	if !strings.Contains(aegUnsupportedMessage("darwin"), "macOS") {
		t.Fatalf("unexpected darwin message: %q", aegUnsupportedMessage("darwin"))
	}
}

func TestPreferencesDefaultsEditorToDarkTheme(t *testing.T) {
	service, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	state := service.Get()
	if state.HomeTheme != "light" || state.EditorTheme != "dark" || state.EditorMode != "nnk" {
		t.Fatalf("defaults = %#v, want light / dark / nnk", state)
	}
}

func TestPreferencesSaveWindowThemesIndependently(t *testing.T) {
	service, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	state, err := service.Save(map[string]any{"editorTheme": "dark"})
	if err != nil {
		t.Fatal(err)
	}
	if state.HomeTheme != "light" || state.EditorTheme != "dark" {
		t.Fatalf("themes = %q / %q, want light / dark", state.HomeTheme, state.EditorTheme)
	}
	state, err = service.Save(map[string]any{"homeTheme": "dark"})
	if err != nil {
		t.Fatal(err)
	}
	if state.HomeTheme != "dark" || state.EditorTheme != "dark" {
		t.Fatalf("themes = %q / %q, want dark / dark", state.HomeTheme, state.EditorTheme)
	}
}

func TestAegStyleCatalogsPersistAsMachinePreferences(t *testing.T) {
	root := t.TempDir()
	service, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	catalogs := map[string]any{"Default": "[V4+ Styles]\nStyle: Main,Arial,48\n"}
	updated, err := service.Save(map[string]any{
		"aegStyleCatalogs": catalogs,
		"aegStyleCatalog":  "Default",
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.AegStyleCatalog != "Default" || updated.AegStyleCatalogs["Default"] != catalogs["Default"] {
		t.Fatalf("saved catalog state = %#v", updated)
	}

	if _, err := service.Save(map[string]any{"editorTheme": "light"}); err != nil {
		t.Fatal(err)
	}
	reloaded, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(reloaded.Get(), service.Get()) {
		t.Fatalf("reloaded state = %#v, want %#v", reloaded.Get(), service.Get())
	}

	if _, err := service.Save(map[string]any{"aegStyleCatalogs": map[string]any{"Default": 42}}); err == nil {
		t.Fatal("non-text catalog was accepted")
	}
	if _, err := service.Save(map[string]any{"aegStyleCatalog": "Missing"}); err == nil {
		t.Fatal("missing active catalog was accepted")
	}
}

// Window bounds and two theme choices are worth one log line and the defaults,
// never a desktop that will not open. Same rule the cloud state files follow.
func TestDamagedPreferencesFallBackToDefaults(t *testing.T) {
	for _, body := range []string{"", "{", `{"homeTheme":`, "not json at all"} {
		root := t.TempDir()
		if err := os.WriteFile(filepath.Join(root, "preferences.json"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		service, err := New(root)
		if err != nil {
			t.Fatalf("New() with %q = %v, want a service that starts", body, err)
		}
		state := service.Get()
		if state.HomeTheme != "light" || state.EditorTheme != "dark" || state.LibraryView != "grid" {
			t.Fatalf("state for %q = %#v, want the first-launch defaults", body, state)
		}
		if state.Bounds == nil {
			t.Fatalf("bounds for %q are nil, want an empty map", body)
		}
	}
}

func TestProxyPreferencePersistsAndClears(t *testing.T) {
	root := t.TempDir()
	service, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { netproxy.SetCustom(nil) })
	if service.Get().Proxy != nil {
		t.Fatal("a fresh install should follow the system proxy")
	}
	// The page sends numbers as JSON numbers, which arrive as float64.
	updated, err := service.Save(map[string]any{"proxy": map[string]any{"scheme": "SOCKS5", "host": " ", "port": float64(7891)}})
	if err != nil {
		t.Fatal(err)
	}
	want := netproxy.Custom{Scheme: "socks5", Host: "127.0.0.1", Port: 7891}
	if updated.Proxy == nil || *updated.Proxy != want {
		t.Fatalf("saved proxy = %#v", updated.Proxy)
	}
	if status := service.ProxyStatus(); status.Source != "custom" || status.Configured != "socks5://127.0.0.1:7891" {
		t.Fatalf("custom proxy not applied: %#v", status)
	}
	reloaded, err := New(root)
	if err != nil || reloaded.Get().Proxy == nil || *reloaded.Get().Proxy != want {
		t.Fatalf("custom proxy not persisted: %#v, %v", reloaded.Get().Proxy, err)
	}
	if _, err := service.Save(map[string]any{"proxy": map[string]any{"scheme": "http", "host": "127.0.0.1", "port": float64(0)}}); err == nil {
		t.Fatal("port 0 was accepted")
	}
	if service.Get().Proxy == nil || *service.Get().Proxy != want {
		t.Fatal("a rejected proxy replaced the saved one")
	}
	cleared, err := service.Save(map[string]any{"proxy": nil})
	if err != nil || cleared.Proxy != nil {
		t.Fatalf("proxy not cleared: %#v, %v", cleared.Proxy, err)
	}
	if status := service.ProxyStatus(); status.Source == "custom" {
		t.Fatalf("cleared proxy still applied: %#v", status)
	}
}

func TestInvalidStoredProxyFollowsSystem(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "preferences.json"), []byte(`{"proxy":{"scheme":"ftp","host":"x","port":21}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	service, err := New(root)
	t.Cleanup(func() { netproxy.SetCustom(nil) })
	if err != nil || service.Get().Proxy != nil {
		t.Fatalf("invalid stored proxy kept: %#v, %v", service.Get().Proxy, err)
	}
}

func TestTranscriptionEngineDefaultsToFineSubAndPersists(t *testing.T) {
	root := t.TempDir()
	// A file from before WP6 has no engine: FineSub on this machine.
	if err := os.WriteFile(filepath.Join(root, "preferences.json"), []byte(`{"schema":2,"homeTheme":"dark"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	service, err := New(root)
	if err != nil || service.Get().TranscriptionEngine != "finesub" {
		t.Fatalf("engine = %q, %v", service.Get().TranscriptionEngine, err)
	}
	if _, err := service.Save(map[string]any{"transcriptionEngine": "mai2"}); err != nil {
		t.Fatal(err)
	}
	reloaded, err := New(root)
	if err != nil || reloaded.Get().TranscriptionEngine != "mai2" || reloaded.Get().HomeTheme != "dark" {
		t.Fatalf("reloaded = %#v, %v", reloaded.Get(), err)
	}
	for _, invalid := range []any{"", "MAI2", "../x", 3} {
		if _, err := reloaded.Save(map[string]any{"transcriptionEngine": invalid}); err == nil {
			t.Fatalf("engine %#v was accepted", invalid)
		}
	}
	if reloaded.Get().TranscriptionEngine != "mai2" {
		t.Fatalf("a refused save changed the engine: %q", reloaded.Get().TranscriptionEngine)
	}
}

func TestOnboardingCompletedDefaultsFalseAndPersists(t *testing.T) {
	root := t.TempDir()
	service, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	if service.Get().OnboardingCompleted {
		t.Fatal("fresh install should not have onboardingCompleted set")
	}
	updated, err := service.Save(map[string]any{"onboardingCompleted": true})
	if err != nil || !updated.OnboardingCompleted {
		t.Fatalf("updated = %#v, %v", updated, err)
	}
	reloaded, err := New(root)
	if err != nil || !reloaded.Get().OnboardingCompleted {
		t.Fatalf("reloaded = %#v, %v", reloaded.Get(), err)
	}
	if _, err := reloaded.Save(map[string]any{"onboardingCompleted": "yes"}); err == nil {
		t.Fatal("non-boolean onboardingCompleted was accepted")
	}
	if !reloaded.Get().OnboardingCompleted {
		t.Fatal("refused save changed onboardingCompleted")
	}
}

func TestEditorShortcutsPersistAndClear(t *testing.T) {
	root := t.TempDir()
	service, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	if got := service.Get().EditorShortcuts; got == nil || len(got) != 0 {
		t.Fatalf("default shortcuts = %#v", got)
	}
	if _, err := service.Save(map[string]any{"editorShortcuts": map[string]any{"addLine": "M", "save": "F2"}}); err != nil {
		t.Fatal(err)
	}
	// Other updates leave them alone, and so does a change to a returned copy.
	if _, err := service.Save(map[string]any{"libraryView": "list"}); err != nil {
		t.Fatal(err)
	}
	service.Get().EditorShortcuts["addLine"] = "X"
	reloaded, err := New(root)
	want := map[string]string{"addLine": "M", "save": "F2"}
	if err != nil || !reflect.DeepEqual(reloaded.Get().EditorShortcuts, want) || !reflect.DeepEqual(service.Get().EditorShortcuts, want) {
		t.Fatalf("reloaded = %#v, %v", reloaded.Get().EditorShortcuts, err)
	}
	for _, bad := range []any{nil, "M", map[string]any{"addLine": 1}, map[string]any{"addLine": ""}, map[string]any{"addLine": strings.Repeat("x", 65)}} {
		if _, err := service.Save(map[string]any{"editorShortcuts": bad}); err == nil {
			t.Fatalf("%#v was accepted", bad)
		}
	}
	cleared, err := service.Save(map[string]any{"editorShortcuts": map[string]any{}})
	if err != nil || len(cleared.EditorShortcuts) != 0 {
		t.Fatalf("cleared = %#v, %v", cleared.EditorShortcuts, err)
	}
}

func TestVideoExportDirPersistsAndClears(t *testing.T) {
	root := t.TempDir()
	service, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	if got := service.Get().VideoExportDir; got != "" {
		t.Fatalf("default videoExportDir = %q, want empty", got)
	}
	exportDir := filepath.Join(root, "exports")
	updated, err := service.Save(map[string]any{"videoExportDir": "  " + exportDir + string(filepath.Separator) + "  "})
	if err != nil || updated.VideoExportDir != filepath.Clean(exportDir) {
		t.Fatalf("updated = %#v, %v", updated, err)
	}
	reloaded, err := New(root)
	if err != nil || reloaded.Get().VideoExportDir != filepath.Clean(exportDir) {
		t.Fatalf("reloaded = %#v, %v", reloaded.Get(), err)
	}
	for _, bad := range []any{42, "relative/path"} {
		if _, err := service.Save(map[string]any{"videoExportDir": bad}); err == nil {
			t.Fatalf("invalid videoExportDir %#v was accepted", bad)
		}
	}
	cleared, err := service.Save(map[string]any{"videoExportDir": ""})
	if err != nil || cleared.VideoExportDir != "" {
		t.Fatalf("cleared = %#v, %v", cleared, err)
	}
}
