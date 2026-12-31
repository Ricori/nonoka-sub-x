package provider

import (
	"context"
	"reflect"
	"testing"

	"github.com/Ricori/nonoka-x/desktop/internal/sidecar"
)

const taskID = "0123456789abcdef0123456789abcdef"

type call struct {
	method   string
	endpoint string
	body     any
}

type fakeCaller struct {
	calls []call
}

type fakePythonBootstrap struct {
	installed bool
}

func (f *fakePythonBootstrap) Status() map[string]any {
	return map[string]any{"state": "missing"}
}

func (f *fakePythonBootstrap) Install() (map[string]any, error) {
	f.installed = true
	return map[string]any{"state": "running"}, nil
}

func (f *fakeCaller) Snapshot() sidecar.Snapshot {
	return sidecar.Snapshot{Running: true, BaseURL: "http://127.0.0.1:1234", PID: 42}
}

func (f *fakeCaller) DoJSON(_ context.Context, method, endpoint string, body, response any) error {
	f.calls = append(f.calls, call{method: method, endpoint: endpoint, body: body})
	if target, ok := response.(*map[string]any); ok {
		*target = map[string]any{"ok": true}
	}
	return nil
}

func TestServiceMapsFixedProviderEndpoints(t *testing.T) {
	transport := &fakeCaller{}
	service, err := New(transport)
	if err != nil {
		t.Fatal(err)
	}
	request := map[string]any{"schema": 1, "provider": "local"}
	_, _ = service.Capabilities()
	_, _ = service.RuntimeProvisionStatus()
	_, _ = service.InstallRuntime("media")
	_, _ = service.InstallRuntime("yt-dlp")
	_, _ = service.CancelRuntimeInstall()
	_, _ = service.RemoveRuntime()
	_, _ = service.RemoveModels()
	_, _ = service.UnusedRuntime("mai2")
	_, _ = service.RemoveUnusedRuntime("mai2", nil)
	_, _ = service.RemoveUnusedRuntime("mai2", []string{"python", "models"})
	_, _ = service.RemoveUnusedRuntime("", nil)
	_, _ = service.RuntimeCacheStatus()
	_, _ = service.ClearRuntimeCache()
	_, _ = service.Settings()
	_, _ = service.SaveKeys(map[string]any{"GEMINI_FREE": "secret"})
	_, _ = service.ListTasks()
	_, _ = service.StartTask(request)
	_, _ = service.TaskStatus(taskID)
	_, _ = service.TaskEvents(taskID, 7)
	_, _ = service.TaskArtifacts(taskID)
	_, _ = service.CancelTask(taskID)
	_, _ = service.RetryTask(taskID)
	_, _ = service.RetryTaskAsIs(taskID)
	_, _ = service.SaveEngineOptions("gemini-transcribe", map[string]any{"paid": true})
	_, _ = service.CodexLogin("")
	_, _ = service.CodexLogin("login")
	_, _ = service.CodexLogin("dance")
	_, _ = service.ResumeTask(taskID)
	documentID := "loc_backup_123"
	_, _ = service.Document(documentID)
	_, _ = service.DocumentBackups(documentID)
	restoreRequest := map[string]any{"backup_id": "original", "expected_rev": 4}
	_, _ = service.ReadDocumentBackup(documentID, restoreRequest)
	_, _ = service.DocumentAss(documentID, "")
	_, _ = service.DocumentAss(documentID, "1234567890abcdef")

	want := []call{
		{method: "GET", endpoint: "/v1/capabilities"},
		{method: "GET", endpoint: "/v1/runtime/provision"},
		{method: "POST", endpoint: "/v1/runtime/provision", body: map[string]any{"target": "media"}},
		{method: "POST", endpoint: "/v1/runtime/provision", body: map[string]any{"target": "yt-dlp"}},
		{method: "POST", endpoint: "/v1/runtime/provision/cancel", body: map[string]any{}},
		{method: "DELETE", endpoint: "/v1/runtime/provision"},
		{method: "DELETE", endpoint: "/v1/runtime/provision?layer=models"},
		{method: "GET", endpoint: "/v1/runtime/provision/unused?engine=mai2"},
		{method: "DELETE", endpoint: "/v1/runtime/provision/unused?engine=mai2"},
		{method: "DELETE", endpoint: "/v1/runtime/provision/unused?engine=mai2&layers=python%2Cmodels"},
		{method: "DELETE", endpoint: "/v1/runtime/provision/unused"},
		{method: "GET", endpoint: "/v1/runtime/cache"},
		{method: "DELETE", endpoint: "/v1/runtime/cache"},
		{method: "GET", endpoint: "/v1/settings"},
		{method: "PUT", endpoint: "/v1/settings/keys", body: map[string]any{"keys": map[string]any{"GEMINI_FREE": "secret"}}},
		{method: "GET", endpoint: "/v1/tasks?limit=100"},
		{method: "POST", endpoint: "/v1/tasks", body: request},
		{method: "GET", endpoint: "/v1/tasks/" + taskID},
		{method: "GET", endpoint: "/v1/tasks/" + taskID + "/events?after=7"},
		{method: "GET", endpoint: "/v1/tasks/" + taskID + "/artifacts"},
		{method: "POST", endpoint: "/v1/tasks/" + taskID + "/cancel", body: map[string]any{}},
		{method: "POST", endpoint: "/v1/tasks/" + taskID + "/retry", body: map[string]any{}},
		{method: "POST", endpoint: "/v1/tasks/" + taskID + "/retry", body: map[string]any{"accept_flawed": true}},
		{method: "PUT", endpoint: "/v1/settings/engine-options", body: map[string]any{"engine": "gemini-transcribe", "options": map[string]any{"paid": true}}},
		{method: "GET", endpoint: "/v1/settings/codex-login"},
		{method: "POST", endpoint: "/v1/settings/codex-login", body: map[string]any{"action": "login"}},
		{method: "POST", endpoint: "/v1/tasks/" + taskID + "/resume", body: map[string]any{}},
		{method: "GET", endpoint: "/v1/documents/" + documentID},
		{method: "GET", endpoint: "/v1/documents/" + documentID + "/backups"},
		{method: "POST", endpoint: "/v1/documents/" + documentID + "/backup", body: restoreRequest},
		{method: "GET", endpoint: "/v1/documents/" + documentID + "/ass"},
		{method: "GET", endpoint: "/v1/documents/" + documentID + "/ass?sha=1234567890abcdef"},
	}
	if !reflect.DeepEqual(transport.calls, want) {
		t.Fatalf("calls = %#v\nwant  = %#v", transport.calls, want)
	}
	status := service.SidecarStatus()
	if !status.Running || status.BaseURL == "" {
		t.Fatalf("status = %#v", status)
	}
}

func TestServiceRejectsUnknownRuntimeTarget(t *testing.T) {
	transport := &fakeCaller{}
	service, _ := New(transport)
	if _, err := service.InstallRuntime("unknown"); err == nil {
		t.Fatal("unknown runtime target was accepted")
	}
	if len(transport.calls) != 0 {
		t.Fatalf("invalid runtime target reached transport: %#v", transport.calls)
	}
}

func TestServiceRefusesAMalformedEngineForCleanup(t *testing.T) {
	transport := &fakeCaller{}
	service, _ := New(transport)
	for _, engine := range []string{"Not An Id", "mai2&engine=finesub", "../x"} {
		if _, err := service.UnusedRuntime(engine); err == nil {
			t.Fatalf("engine %q was accepted", engine)
		}
		if _, err := service.RemoveUnusedRuntime(engine, nil); err == nil {
			t.Fatalf("engine %q was accepted", engine)
		}
	}
	for _, layer := range []string{"cache", "python&engine=finesub", ""} {
		if _, err := service.RemoveUnusedRuntime("mai2", []string{layer}); err == nil {
			t.Fatalf("layer %q was accepted", layer)
		}
	}
	if len(transport.calls) != 0 {
		t.Fatalf("a malformed engine reached transport: %#v", transport.calls)
	}
}

func TestServiceAcceptsOptionalRuntimeTargets(t *testing.T) {
	transport := &fakeCaller{}
	service, _ := New(transport)
	// "repair" is the settings page's full check (WP-E3); the list once left it out.
	for _, target := range []string{"optional-models", "repair", "yt-dlp", "tokcount", "aria2c", "node", "pot-provider", "video-tools"} {
		if _, err := service.InstallRuntime(target); err != nil {
			t.Fatalf("optional target %q was rejected: %v", target, err)
		}
	}
}

func TestServiceInstallLayerOfflineAndValidation(t *testing.T) {
	transport := &fakeCaller{}
	service, _ := New(transport)
	if _, err := service.InstallLayerOffline("bogus", `C:\tmp\a.tar.zst`); err == nil {
		t.Fatal("unknown layer was accepted")
	}
	if _, err := service.InstallLayerOffline("tools", "   "); err == nil {
		t.Fatal("empty archive path was accepted")
	}
	if len(transport.calls) != 0 {
		t.Fatalf("invalid offline call reached transport: %#v", transport.calls)
	}
	if _, err := service.InstallLayerOffline("python", `D:\Downloads\python.tar.zst`); err != nil {
		t.Fatalf("valid offline install rejected: %v", err)
	}
	want := []call{{
		method:   "POST",
		endpoint: "/v1/runtime/provision/offline",
		body:     map[string]any{"layer": "python", "path": `D:\Downloads\python.tar.zst`},
	}}
	if !reflect.DeepEqual(transport.calls, want) {
		t.Fatalf("calls = %#v\nwant  = %#v", transport.calls, want)
	}
}

func TestServiceExposesNativePythonBootstrapWithoutCallingSidecar(t *testing.T) {
	transport := &fakeCaller{}
	bootstrap := &fakePythonBootstrap{}
	service, err := New(transport, bootstrap)
	if err != nil {
		t.Fatal(err)
	}
	if status := service.PythonBootstrapStatus(); status["state"] != "missing" {
		t.Fatalf("status = %#v", status)
	}
	if status, err := service.InstallPython(); err != nil || status["state"] != "running" || !bootstrap.installed {
		t.Fatalf("install status = %#v, err = %v", status, err)
	}
	if len(transport.calls) != 0 {
		t.Fatalf("native bootstrap reached sidecar: %#v", transport.calls)
	}
}

func TestServiceRejectsPathInjectionBeforeTransport(t *testing.T) {
	transport := &fakeCaller{}
	service, _ := New(transport)
	for _, value := range []string{"", "../capabilities", taskID + "/cancel", "ABCDEF0123456789ABCDEF0123456789"} {
		if _, err := service.TaskStatus(value); err == nil {
			t.Fatalf("expected task id %q to fail", value)
		}
	}
	if _, err := service.TaskEvents(taskID, -1); err == nil {
		t.Fatal("expected negative cursor to fail")
	}
	if len(transport.calls) != 0 {
		t.Fatalf("invalid input reached transport: %#v", transport.calls)
	}
}

func TestServiceMapsAxisEndpoints(t *testing.T) {
	transport := &fakeCaller{}
	service, err := New(transport)
	if err != nil {
		t.Fatal(err)
	}
	axis := map[string]any{"kind": "empty", "rows": []any{}}
	payload := map[string]any{"video_id": "loc_1", "axis": axis}
	_, _ = service.SetDocumentAxis("loc_1", axis)
	_, _ = service.SetDocumentAxis("loc_1", nil)
	_, _ = service.ImportDocument(payload)

	want := []call{
		{method: "PUT", endpoint: "/v1/documents/loc_1/axis", body: map[string]any{"axis": axis}},
		// Clearing is a write of nothing, not a skipped call: a stale axis left
		// behind would re-seat the next run on this video.
		{method: "PUT", endpoint: "/v1/documents/loc_1/axis", body: map[string]any{"axis": map[string]any(nil)}},
		{method: "POST", endpoint: "/v1/documents/import", body: payload},
	}
	if !reflect.DeepEqual(transport.calls, want) {
		t.Fatalf("calls = %#v\nwant  = %#v", transport.calls, want)
	}
}

func TestServiceMapsHistoryEndpoints(t *testing.T) {
	transport := &fakeCaller{}
	service, err := New(transport)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = service.DocumentHistory("loc_1")
	_, _ = service.DocumentVersion("loc_1", 7)
	_, _ = service.RestoreDocument("loc_1", 7, 12)
	want := []call{
		{method: "GET", endpoint: "/v1/documents/loc_1/history"},
		{method: "GET", endpoint: "/v1/documents/loc_1/history/7"},
		{method: "POST", endpoint: "/v1/documents/loc_1/history/7/restore", body: map[string]any{"rev": 12}},
	}
	if !reflect.DeepEqual(transport.calls, want) {
		t.Fatalf("calls = %#v\nwant  = %#v", transport.calls, want)
	}
	if _, err := service.DocumentVersion("loc_1", -1); err == nil {
		t.Fatal("expected a negative version to fail")
	}
	if _, err := service.RestoreDocument("../loc_1", 7, 12); err == nil {
		t.Fatal("expected a path in the document id to fail")
	}
}

func TestServiceRejectsAxisPathInjectionBeforeTransport(t *testing.T) {
	transport := &fakeCaller{}
	service, _ := New(transport)
	for _, value := range []string{"", "../capabilities", "loc_1/axis"} {
		if _, err := service.SetDocumentAxis(value, nil); err == nil {
			t.Fatalf("expected document id %q to fail", value)
		}
	}
	if _, err := service.ImportDocument(nil); err == nil {
		t.Fatal("expected an empty import payload to fail")
	}
	if len(transport.calls) != 0 {
		t.Fatalf("invalid input reached transport: %#v", transport.calls)
	}
}
