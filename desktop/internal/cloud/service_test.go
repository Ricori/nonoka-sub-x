package cloud

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/library"
)

func TestStartFailureCategories(t *testing.T) {
	for _, test := range []struct {
		err  error
		want string
	}{
		{&httpStatusError{Status: 403, Detail: "转写任务余量不足"}, "quota_exceeded"},
		{&httpStatusError{Status: 403, Detail: "private detail"}, "auth_failed"},
		{&httpStatusError{Status: 401}, "auth_failed"},
		{&httpStatusError{Status: 429}, "rate_limited"},
		{&httpStatusError{Status: 409}, "invalid_state"},
		{&httpStatusError{Status: 400}, "invalid_request"},
		{context.DeadlineExceeded, "timeout"},
		{&net.DNSError{Err: "private host", Name: "private"}, "network_error"},
		{fmt.Errorf("private file path"), "unknown"},
	} {
		if got := startFailureCode(fmt.Errorf("wrapped: %w", test.err)); got != test.want {
			t.Errorf("%T: got %s, want %s", test.err, got, test.want)
		}
	}
}

type fakeProvider struct {
	manifest artifactManifest
}

type fakeMedia struct {
	path      string
	thumbnail string
	duration  float64
	// Covers handed to the library by an adoption, keyed by local media id. A
	// map so the value receiver the other methods use can still record.
	covers map[string]string
}

type fakeCatalog struct {
	fakeMedia
	entries []library.Entry
}

func (f fakeCatalog) List() []library.Entry {
	return append([]library.Entry(nil), f.entries...)
}

func (f fakeMedia) ResolveMedia(id string) (string, string, string, float64, error) {
	if id != "loc_0123456789ab" {
		return "", "", "", 0, os.ErrNotExist
	}
	duration := f.duration
	if duration == 0 {
		duration = 60
	}
	return f.path, "demo.mp4", "fingerprint", duration, nil
}

func (f fakeMedia) AddPlaceholder(title, fingerprint string, duration float64) (library.Entry, error) {
	return library.Entry{ID: "loc_cccccccccccc", Title: title, Fingerprint: fingerprint, Duration: duration}, nil
}

func (f fakeMedia) ThumbnailDataURL(id string) (string, error) {
	if id != "loc_0123456789ab" || f.thumbnail == "" {
		return "", os.ErrNotExist
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString([]byte(f.thumbnail)), nil
}

func (f fakeMedia) EnsureThumbnail(id, dataURL string) error {
	if f.covers == nil {
		return os.ErrInvalid
	}
	// Same rule as the real library: an entry that already has a cover keeps it.
	if _, exists := f.covers[id]; !exists {
		f.covers[id] = dataURL
	}
	return nil
}

func TestStartTaskKeepsTwoHourCloudLimit(t *testing.T) {
	service, err := New(t.TempDir(), fakeProvider{}, fakeMedia{
		path:     filepath.Join(t.TempDir(), "overlong.mp4"),
		duration: 2*60*60 + 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.StartTask("loc_0123456789ab", map[string]any{"target": "raw-srt"}); err == nil || !strings.Contains(err.Error(), "between 0 and 2 hours") {
		t.Fatalf("StartTask error = %v", err)
	}
}

type projectingProvider struct {
	projected map[string]any
}

func (p *projectingProvider) DoJSON(_ context.Context, method, endpoint string, body any, result any) error {
	if method != http.MethodPost || endpoint != "/v1/documents/project" {
		return os.ErrInvalid
	}
	p.projected = body.(map[string]any)
	encoded, _ := json.Marshal(map[string]any{"schema": 1, "video_id": "loc_0123456789ab"})
	return json.Unmarshal(encoded, result)
}

func (f fakeProvider) DoJSON(_ context.Context, method, endpoint string, _ any, result any) error {
	if method != http.MethodGet || endpoint != "/v1/tasks/0123456789abcdef0123456789abcdef/artifacts" {
		panic("unexpected provider call")
	}
	encoded, _ := json.Marshal(f.manifest)
	return json.Unmarshal(encoded, result)
}

func TestBackendValidation(t *testing.T) {
	for _, value := range []string{"", "http://example.com", "https://user@example.com", "https://example.com?q=1"} {
		if _, err := validBackend(value); err == nil {
			t.Fatalf("expected %q to fail", value)
		}
	}
	if got, err := validBackend("https://example.com/api/"); err != nil || got != "https://example.com/api" {
		t.Fatalf("backend = %q, %v", got, err)
	}
}

func TestArtifactVerificationRepairsOnlyDigestVerifiedNewlines(t *testing.T) {
	stored := []byte("1\r\n00:00:00,000 --> 00:00:01,000\r\nsubtitle\r\n")
	digest := sha256.Sum256(stored)
	expected := hex.EncodeToString(digest[:])
	downloaded := bytes.ReplaceAll(stored, []byte("\r\n"), []byte("\n"))

	verified, actual, ok := verifyArtifactContent(downloaded, expected)
	if !ok || actual != expected || !bytes.Equal(verified, stored) {
		t.Fatalf("CRLF artifact was not restored: ok=%v actual=%q content=%q", ok, actual, verified)
	}
	if _, _, ok := verifyArtifactContent([]byte("tampered\n"), expected); ok {
		t.Fatal("non-newline artifact corruption passed verification")
	}
}

func TestLoginLibraryAndArtifactSync(t *testing.T) {
	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	taskRoot := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(taskRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(taskRoot, "final.srt")
	if err := os.WriteFile(artifactPath, []byte("1\n00:00:00,000 --> 00:00:01,000\n字幕\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	videoID := "vid_000000000000000000000001"
	uploadedArtifacts := map[string]string{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "Bearer login-key" {
			http.Error(writer, `{"detail":"key 无效"}`, http.StatusUnauthorized)
			return
		}
		writer.Header().Set("Content-Type", "application/json")
		switch {
		case request.URL.Path == "/v1/session":
			_, _ = writer.Write([]byte(`{"authenticated":true,"remaining":3,"running":0}`))
		case request.URL.Path == "/v1/library":
			_, _ = writer.Write([]byte(`{"videos":[]}`))
		case request.Method == http.MethodPost && request.URL.Path == "/v1/library/sync/init":
			var body syncInitRequest
			if err := json.NewDecoder(request.Body).Decode(&body); err != nil || body.Artifacts["final_srt"].Bytes == 0 {
				http.Error(writer, `{"detail":"missing artifact"}`, http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(writer).Encode(syncInitResponse{
				VideoID:         videoID,
				UploadArtifacts: []string{"correction_json", "final_srt"},
			})
		case request.Method == http.MethodPut && strings.HasPrefix(request.URL.Path, "/v1/library/"+videoID+"/artifacts/"):
			name := strings.TrimPrefix(request.URL.Path, "/v1/library/"+videoID+"/artifacts/")
			raw, _ := io.ReadAll(request.Body)
			sum := sha256.Sum256(raw)
			if request.Header.Get("X-Content-SHA256") != hex.EncodeToString(sum[:]) {
				http.Error(writer, `{"detail":"sha mismatch"}`, http.StatusUnprocessableEntity)
				return
			}
			uploadedArtifacts[name] = string(raw)
			_, _ = writer.Write([]byte(`{"ok":true}`))
		case request.Method == http.MethodPost && request.URL.Path == "/v1/library/"+videoID+"/sync/commit":
			if uploadedArtifacts["final_srt"] == "" {
				http.Error(writer, `{"detail":"not uploaded"}`, http.StatusConflict)
				return
			}
			_, _ = writer.Write([]byte(`{"id":"` + videoID + `","title":"demo","fingerprint":"fp","duration":1,"status":"completed","source":"local_sync","createdAt":"now","updatedAt":"now"}`))
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	provider := fakeProvider{manifest: artifactManifest{
		EngineCommit: "commit",
		Artifacts: map[string]struct {
			URI string `json:"uri"`
		}{
			"final_srt":       {URI: localFileURI(artifactPath)},
			"correction_json": {URI: localFileURI(artifactPath)},
		},
	}}
	service, err := New(root, provider)
	if err != nil {
		t.Fatal(err)
	}
	if session, err := service.Login(server.URL, "login-key"); err != nil || !session.Authenticated {
		t.Fatalf("login = %#v, %v", session, err)
	}
	if session, err := service.RefreshSession(); err != nil || session.Remaining == nil || *session.Remaining != 3 {
		t.Fatalf("refresh session = %#v, %v", session, err)
	}
	if library, err := service.Library(); err != nil || len(library) != 0 {
		t.Fatalf("library = %#v, %v", library, err)
	}
	// Tasks are this desktop's relays; none has run here.
	if tasks, err := service.ListTasks(); err != nil || len(tasks["tasks"].([]map[string]any)) != 0 {
		t.Fatalf("tasks = %#v, %v", tasks, err)
	}
	entry, err := service.SyncLocalTask(taskID, "loc_1", "fp", "demo", 1)
	if err != nil || entry.ID != videoID {
		t.Fatalf("sync = %#v, %v", entry, err)
	}
	if err := service.Logout(); err != nil || service.Session().Authenticated {
		t.Fatalf("logout = %v, %#v", err, service.Session())
	}
}

func TestAdminKeyManagement(t *testing.T) {
	root := t.TempDir()
	identifier := "custom-secret"
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "Bearer admin-token" {
			http.Error(writer, `{"detail":"unauthorized"}`, http.StatusUnauthorized)
			return
		}
		writer.Header().Set("Content-Type", "application/json")
		switch {
		case request.Method == http.MethodGet && request.URL.Path == "/v1/session":
			_, _ = writer.Write([]byte(`{"authenticated":true,"admin":true,"name":"管理员","remaining":null,"running":0}`))
		case request.Method == http.MethodGet && request.URL.Path == "/v1/library":
			_, _ = writer.Write([]byte(`{"videos":[]}`))
		case request.Method == http.MethodGet && request.URL.Path == "/v1/admin/keys":
			_, _ = writer.Write([]byte(`{"keys":[{"id":"` + identifier + `","name":"剪辑组","key":"demo-secret","keyPreview":"demo-secret","remaining":3,"submitted":2,"running":1}]}`))
		case request.Method == http.MethodPost && request.URL.Path == "/v1/admin/keys":
			var body map[string]any
			_ = json.NewDecoder(request.Body).Decode(&body)
			if body["name"] != "字幕组" || body["key"] != "custom-secret" || body["remaining"] != float64(5) {
				http.Error(writer, `{"detail":"invalid body"}`, http.StatusBadRequest)
				return
			}
			_, _ = writer.Write([]byte(`{"id":"` + identifier + `","name":"字幕组","keyPreview":"custom-secret","remaining":5,"key":"custom-secret","generated":false}`))
		case request.Method == http.MethodPut && request.URL.Path == "/v1/admin/keys/"+identifier:
			_, _ = writer.Write([]byte(`{"id":"` + identifier + `","name":"终审组","key":"custom-secret","keyPreview":"custom-secret","remaining":8}`))
		case request.Method == http.MethodDelete && request.URL.Path == "/v1/admin/keys/"+identifier:
			_, _ = writer.Write([]byte(`{"removed":"` + identifier + `"}`))
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	service, err := New(root, fakeProvider{})
	if err != nil {
		t.Fatal(err)
	}
	session, err := service.Login(server.URL, "admin-token")
	if err != nil || !session.Admin || session.Name != "管理员" || session.Remaining != nil {
		t.Fatalf("admin login = %#v, %v", session, err)
	}
	keys, err := service.AdminKeys()
	if err != nil || len(keys) != 1 || keys[0].Name != "剪辑组" || keys[0].Key != "demo-secret" || keys[0].Running != 1 {
		t.Fatalf("admin keys = %#v, %v", keys, err)
	}
	issued, err := service.CreateAdminKey("字幕组", "custom-secret", 5)
	if err != nil || issued.ID != "custom-secret" || issued.Key != "custom-secret" || issued.Name != "字幕组" {
		t.Fatalf("issued key = %#v, %v", issued, err)
	}
	updated, err := service.UpdateAdminKey(identifier, "终审组", 8)
	if err != nil || updated.Remaining != 8 {
		t.Fatalf("updated key = %#v, %v", updated, err)
	}
	if err := service.DeleteAdminKey(identifier); err != nil {
		t.Fatalf("delete key: %v", err)
	}
}

func TestDeleteLibraryEntry(t *testing.T) {
	root := t.TempDir()
	identifier := "vid_0123456789abcdef01234567"
	taskID := "0123456789abcdef0123456789abcdef"
	taskRoot := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(taskRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(taskRoot, "final.srt")
	if err := os.WriteFile(artifactPath, []byte("deleted cloud subtitles must stay deleted"), 0o600); err != nil {
		t.Fatal(err)
	}
	provider := fakeProvider{manifest: artifactManifest{
		TaskID: taskID,
		Artifacts: map[string]struct {
			URI string `json:"uri"`
		}{"final_srt": {URI: localFileURI(artifactPath)}, "correction_json": {URI: localFileURI(artifactPath)}},
	}}
	deleted := false
	syncCalls := 0
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch {
		case request.Method == http.MethodGet && request.URL.Path == "/v1/session":
			_, _ = writer.Write([]byte(`{"authenticated":true,"remaining":3,"running":0}`))
		case request.Method == http.MethodGet && request.URL.Path == "/v1/library":
			if deleted {
				_, _ = writer.Write([]byte(`{"videos":[]}`))
			} else {
				_ = json.NewEncoder(writer).Encode(map[string]any{"videos": []Entry{{ID: identifier, Title: "demo", Fingerprint: "fingerprint", Status: "completed", Source: "local_sync"}}})
			}
		case request.Method == http.MethodDelete && request.URL.Path == "/v1/library/"+identifier:
			deleted = true
			_, _ = writer.Write([]byte(`{"removed":"` + identifier + `"}`))
		case request.Method == http.MethodPost && request.URL.Path == "/v1/library/sync/init":
			syncCalls++
			entry := Entry{ID: "vid_111111111111111111111111", Fingerprint: "fingerprint", Status: "completed", Source: "local_sync"}
			_ = json.NewEncoder(writer).Encode(syncInitResponse{VideoID: entry.ID, Entry: &entry})
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	service, err := New(root, provider)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Login(server.URL, "login-key"); err != nil {
		t.Fatal(err)
	}
	if err := service.DeleteLibraryEntry(identifier); err != nil {
		t.Fatalf("delete library entry: %v", err)
	}
	entry, err := service.SyncLocalTask(taskID, "loc_0123456789ab", "fingerprint", "demo", 1)
	if err != nil || entry.Status != "suppressed" || syncCalls != 0 {
		t.Fatalf("deleted subtitles were re-synced: entry=%#v calls=%d err=%v", entry, syncCalls, err)
	}
	reloaded, err := New(root, provider)
	if err != nil {
		t.Fatal(err)
	}
	entry, err = reloaded.SyncLocalTask(taskID, "loc_0123456789ab", "fingerprint", "demo", 1)
	if err != nil || entry.Status != "suppressed" || syncCalls != 0 {
		t.Fatalf("sync suppression was not persisted: entry=%#v calls=%d err=%v", entry, syncCalls, err)
	}
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(artifactPath, future, future); err != nil {
		t.Fatal(err)
	}
	entry, err = reloaded.SyncLocalTask(taskID, "loc_0123456789ab", "fingerprint", "demo", 1)
	if err != nil || entry.Status != "completed" || syncCalls != 1 {
		t.Fatalf("new local result did not clear suppression: entry=%#v calls=%d err=%v", entry, syncCalls, err)
	}
	if err := service.DeleteLibraryEntry("invalid"); err == nil {
		t.Fatal("expected invalid library entry id to fail")
	}
}

func TestLoginMergesExistingLocalDocumentsAndSkipsRemoteFingerprints(t *testing.T) {
	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	localID := "loc_0123456789ab"
	artifactRoot := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(artifactRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(artifactRoot, "final.srt")
	if err := os.WriteFile(artifactPath, []byte("1\n00:00:00,000 --> 00:00:01,000\n字幕\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	manifest := artifactManifest{
		TaskID: taskID, EngineCommit: "commit",
		Artifacts: map[string]struct {
			URI string `json:"uri"`
		}{"final_srt": {URI: localFileURI(artifactPath)}, "correction_json": {URI: localFileURI(artifactPath)}},
	}
	documentRoot := filepath.Join(root, "documents", localID)
	if err := os.MkdirAll(documentRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	encodedManifest, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(documentRoot, "artifacts.json"), encodedManifest, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(documentRoot, "document.json"), []byte(`{"schema":1}`), 0o600); err != nil {
		t.Fatal(err)
	}

	remote := []Entry{}
	syncCalls := 0
	cover := "\xff\xd8\xffcover"
	var syncedCover []byte
	var coverContentType string
	videoID := "vid_000000000000000000000001"
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "Bearer login-key" {
			http.Error(writer, `{"detail":"key 无效"}`, http.StatusUnauthorized)
			return
		}
		writer.Header().Set("Content-Type", "application/json")
		switch {
		case request.URL.Path == "/v1/session":
			_, _ = writer.Write([]byte(`{"authenticated":true,"remaining":3,"running":0}`))
		case request.URL.Path == "/v1/library":
			_ = json.NewEncoder(writer).Encode(map[string]any{"videos": remote})
		case request.Method == http.MethodPost && request.URL.Path == "/v1/library/sync/init":
			syncCalls++
			var body syncInitRequest
			if err := json.NewDecoder(request.Body).Decode(&body); err != nil || body.Fingerprint != "fingerprint" || body.Artifacts["final_srt"].Bytes == 0 || !body.HasThumbnail {
				http.Error(writer, `{"detail":"invalid sync"}`, http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(writer).Encode(syncInitResponse{
				VideoID:         videoID,
				UploadArtifacts: []string{"correction_json", "final_srt"},
				UploadThumbnail: true,
			})
		case request.Method == http.MethodPut && strings.HasPrefix(request.URL.Path, "/v1/library/"+videoID+"/artifacts/"):
			_, _ = io.Copy(io.Discard, request.Body)
			_, _ = writer.Write([]byte(`{"ok":true}`))
		case request.Method == http.MethodPost && request.URL.Path == "/v1/library/"+videoID+"/sync/commit":
			var body syncCommitRequest
			if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
				http.Error(writer, `{"detail":"invalid commit"}`, http.StatusBadRequest)
				return
			}
			entry := Entry{ID: videoID, Title: body.Title, Fingerprint: body.Fingerprint, Duration: body.Duration, Status: "completed", Source: "local_sync", CreatedAt: "now", UpdatedAt: "now"}
			remote = append(remote, entry)
			_ = json.NewEncoder(writer).Encode(entry)
		case request.Method == http.MethodPut && request.URL.Path == "/v1/library/"+videoID+"/thumbnail":
			coverContentType = request.Header.Get("Content-Type")
			syncedCover, _ = io.ReadAll(request.Body)
			_, _ = writer.Write([]byte(`{"id":"` + videoID + `","thumbnailAvailable":true}`))
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	catalog := fakeCatalog{
		fakeMedia: fakeMedia{path: artifactPath, thumbnail: cover},
		entries: []library.Entry{{
			ID: localID, Title: "demo.mp4", Fingerprint: "fingerprint", Duration: 60,
			DocumentAvailable: true, Available: true,
		}},
	}
	service, err := New(root, fakeProvider{}, catalog)
	if err != nil {
		t.Fatal(err)
	}
	session, err := service.Login(server.URL, "login-key")
	if err != nil || session.Synced != 1 || session.SyncFailed != 0 || session.CloudVideos != 1 || syncCalls != 1 {
		t.Fatalf("first merge = %#v, calls=%d, err=%v", session, syncCalls, err)
	}
	// The cover is streamed separately as raw image/jpeg after commit so the
	// Worker never decodes base64 inside a JSON sync body.
	if string(syncedCover) != cover || coverContentType != "image/jpeg" {
		t.Fatalf("synced cover = %q (%q)", syncedCover, coverContentType)
	}
	session, err = service.RefreshSession()
	if err != nil || session.Synced != 0 || session.SyncSkipped != 1 || session.CloudVideos != 1 || syncCalls != 1 {
		t.Fatalf("second merge = %#v, calls=%d, err=%v", session, syncCalls, err)
	}
}

// A fingerprint that was on the previous listing and is gone from this one
// was deleted by another device. The background refresh must not put it back,
// but subtitles produced here after that listing are new work and still go up.
func TestRefreshDoesNotUndoADeletionMadeElsewhere(t *testing.T) {
	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	localID := "loc_0123456789ab"
	artifactRoot := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(artifactRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(artifactRoot, "final.srt")
	if err := os.WriteFile(artifactPath, []byte("1\n00:00:00,000 --> 00:00:01,000\n字幕\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-time.Hour)
	if err := os.Chtimes(artifactPath, past, past); err != nil {
		t.Fatal(err)
	}
	manifest := artifactManifest{
		TaskID: taskID, EngineCommit: "commit",
		Artifacts: map[string]struct {
			URI string `json:"uri"`
		}{"final_srt": {URI: localFileURI(artifactPath)}, "correction_json": {URI: localFileURI(artifactPath)}},
	}
	documentRoot := filepath.Join(root, "documents", localID)
	if err := os.MkdirAll(documentRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	encodedManifest, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(documentRoot, "artifacts.json"), encodedManifest, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(documentRoot, "document.json"), []byte(`{"schema":1}`), 0o600); err != nil {
		t.Fatal(err)
	}

	remote := []Entry{{ID: "vid_000000000000000000000001", Fingerprint: "fingerprint", Status: "completed", Source: "local_sync", CreatedAt: "now", UpdatedAt: "now"}}
	syncCalls := 0
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/v1/session":
			_ = json.NewEncoder(writer).Encode(map[string]any{"authenticated": true, "running": 0, "videos": remote})
		case "/v1/library":
			_ = json.NewEncoder(writer).Encode(map[string]any{"videos": remote})
		case "/v1/library/sync/init":
			syncCalls++
			entry := Entry{ID: "vid_000000000000000000000002", Fingerprint: "fingerprint", Status: "completed", Source: "local_sync", CreatedAt: "now", UpdatedAt: "now"}
			remote = append(remote, entry)
			_ = json.NewEncoder(writer).Encode(syncInitResponse{VideoID: entry.ID, Entry: &entry})
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	catalog := fakeCatalog{
		fakeMedia: fakeMedia{path: artifactPath},
		entries: []library.Entry{{
			ID: localID, Title: "demo.mp4", Fingerprint: "fingerprint", Duration: 60,
			DocumentAvailable: true, Available: true,
		}},
	}
	service, err := New(root, fakeProvider{}, catalog)
	if err != nil {
		t.Fatal(err)
	}
	if session, err := service.Login(server.URL, "login-key"); err != nil || session.SyncSkipped != 1 || syncCalls != 0 {
		t.Fatalf("login = %#v, calls=%d, err=%v", session, syncCalls, err)
	}

	// Deleted on another device. A restart in between must not forget that
	// the entry was there: the snapshot lives on disk.
	remote = []Entry{}
	service, err = New(root, fakeProvider{}, catalog)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		session, err := service.RefreshSession()
		if err != nil || session.Synced != 0 || session.SyncSkipped != 1 || syncCalls != 0 {
			t.Fatalf("refresh after remote delete = %#v, calls=%d, err=%v", session, syncCalls, err)
		}
	}

	// Transcribed again here afterwards: that result is not what was deleted.
	future := time.Now().Add(time.Minute)
	if err := os.Chtimes(artifactPath, future, future); err != nil {
		t.Fatal(err)
	}
	if session, err := service.RefreshSession(); err != nil || session.Synced != 1 || syncCalls != 1 {
		t.Fatalf("refresh after a new local run = %#v, calls=%d, err=%v", session, syncCalls, err)
	}
}

// Another key's listing says nothing about this one's library.
func TestRemoteSnapshotBelongsToOneAccount(t *testing.T) {
	first := accountTag(storedSession{Backend: "https://example.test", Key: "a"})
	second := accountTag(storedSession{Backend: "https://example.test", Key: "b"})
	if first == second || first == "" {
		t.Fatalf("account tags %q and %q must differ", first, second)
	}
}

// Switching sync off for a media keeps its subtitles on this machine through
// refreshes and new runs alike, survives a restart, and switching it back on
// uploads them on the next refresh.
func TestSyncSwitchHoldsSubtitlesBackUntilSwitchedOn(t *testing.T) {
	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	localID := "loc_0123456789ab"
	artifactRoot := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(artifactRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(artifactRoot, "final.srt")
	if err := os.WriteFile(artifactPath, []byte("1\n00:00:00,000 --> 00:00:01,000\n字幕\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	manifest := artifactManifest{
		TaskID: taskID, EngineCommit: "commit",
		Artifacts: map[string]struct {
			URI string `json:"uri"`
		}{"final_srt": {URI: localFileURI(artifactPath)}, "correction_json": {URI: localFileURI(artifactPath)}},
	}
	documentRoot := filepath.Join(root, "documents", localID)
	if err := os.MkdirAll(documentRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	encodedManifest, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(documentRoot, "artifacts.json"), encodedManifest, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(documentRoot, "document.json"), []byte(`{"schema":1}`), 0o600); err != nil {
		t.Fatal(err)
	}

	remote := []Entry{}
	syncCalls := 0
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/v1/session":
			_ = json.NewEncoder(writer).Encode(map[string]any{"authenticated": true, "running": 0, "videos": remote})
		case "/v1/library":
			_ = json.NewEncoder(writer).Encode(map[string]any{"videos": remote})
		case "/v1/library/sync/init":
			syncCalls++
			entry := Entry{ID: "vid_000000000000000000000001", Fingerprint: "fingerprint", Status: "completed", Source: "local_sync", CreatedAt: "now", UpdatedAt: "now"}
			remote = append(remote, entry)
			_ = json.NewEncoder(writer).Encode(syncInitResponse{VideoID: entry.ID, Entry: &entry})
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	catalog := fakeCatalog{
		fakeMedia: fakeMedia{path: artifactPath},
		entries: []library.Entry{{
			ID: localID, Title: "demo.mp4", Fingerprint: "fingerprint", Duration: 60,
			DocumentAvailable: true, Available: true,
		}},
	}
	service, err := New(root, fakeProvider{}, catalog)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.SetSyncEnabled("fingerprint", false); err != nil {
		t.Fatal(err)
	}
	if session, err := service.Login(server.URL, "login-key"); err != nil || session.Synced != 0 || syncCalls != 0 {
		t.Fatalf("login with sync off = %#v, calls=%d, err=%v", session, syncCalls, err)
	}
	// A new run does not lapse the switch the way it lapses a suppression.
	future := time.Now().Add(time.Minute)
	if err := os.Chtimes(artifactPath, future, future); err != nil {
		t.Fatal(err)
	}
	if entry, err := service.syncArtifactManifest(manifest, localID, "fingerprint", "demo.mp4", 60); err != nil || entry.Status != "suppressed" || syncCalls != 0 {
		t.Fatalf("task sync with sync off = %#v, calls=%d, err=%v", entry, syncCalls, err)
	}

	service, err = New(root, fakeProvider{}, catalog)
	if err != nil {
		t.Fatal(err)
	}
	if disabled := service.SyncDisabled(); len(disabled) != 1 || disabled[0] != "fingerprint" {
		t.Fatalf("disabled after restart = %#v", disabled)
	}
	if err := service.SetSyncEnabled("fingerprint", true); err != nil {
		t.Fatal(err)
	}
	if session, err := service.RefreshSession(); err != nil || session.Synced != 1 || syncCalls != 1 {
		t.Fatalf("refresh after switching on = %#v, calls=%d, err=%v", session, syncCalls, err)
	}
	if disabled := service.SyncDisabled(); len(disabled) != 0 {
		t.Fatalf("disabled after switching on = %#v", disabled)
	}
}

func TestRealModalLoginMergesAnIsolatedLocalLibrary(t *testing.T) {
	keyPath := os.Getenv("NONOKA_MODAL_TEST_KEY_FILE")
	if keyPath == "" {
		t.Skip("set NONOKA_MODAL_TEST_KEY_FILE to run the deployed Modal integration")
	}
	keyResponse, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	var issued struct {
		Key string `json:"key"`
	}
	if err := json.Unmarshal(keyResponse, &issued); err != nil || issued.Key == "" {
		t.Fatalf("invalid generated key file: %v", err)
	}

	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	localID := "loc_0123456789ab"
	fingerprint := "modal-sync-" + strconv.FormatInt(time.Now().UnixNano(), 10)
	artifactRoot := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(artifactRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(artifactRoot, "final.srt")
	if err := os.WriteFile(artifactPath, []byte("1\n00:00:00,000 --> 00:00:01,000\n真实同步验证\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	manifest := artifactManifest{
		TaskID: taskID, EngineCommit: "modal-integration",
		Artifacts: map[string]struct {
			URI string `json:"uri"`
		}{"final_srt": {URI: localFileURI(artifactPath)}, "correction_json": {URI: localFileURI(artifactPath)}},
	}
	documentRoot := filepath.Join(root, "documents", localID)
	if err := os.MkdirAll(documentRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	encodedManifest, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(documentRoot, "artifacts.json"), encodedManifest, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(documentRoot, "document.json"), []byte(`{"schema":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	encodedLibrary, _ := json.Marshal([]library.Entry{{
		ID: localID, SourcePath: artifactPath, Title: "Modal 同步验证", Fingerprint: fingerprint,
		Duration: 1, AddedAt: time.Now().UnixMilli(), Available: true,
	}})
	if err := os.WriteFile(filepath.Join(root, "library.json"), encodedLibrary, 0o600); err != nil {
		t.Fatal(err)
	}
	catalog, err := library.New(root)
	if err != nil {
		t.Fatal(err)
	}
	service, err := New(root, fakeProvider{}, catalog)
	if err != nil {
		t.Fatal(err)
	}
	endpoint := os.Getenv("NONOKA_MODAL_ENDPOINT")
	if endpoint == "" {
		endpoint = "https://ricori--nonoka-x-cloud-api.modal.run"
	}
	session, err := service.Login(endpoint, issued.Key)
	if err != nil || session.Synced != 1 || session.SyncFailed != 0 {
		t.Fatalf("real login merge = %#v, %v", session, err)
	}
	remote, err := service.Library()
	if err != nil || len(remote) != 1 || remote[0].Fingerprint != fingerprint {
		t.Fatalf("real merged library = %#v, %v", remote, err)
	}
	refreshed, err := service.RefreshSession()
	if err != nil || refreshed.SyncSkipped != 1 || refreshed.Synced != 0 {
		t.Fatalf("real idempotent refresh = %#v, %v", refreshed, err)
	}
}

func TestArtifactPathCannotEscapeTaskRoot(t *testing.T) {
	service, err := New(t.TempDir(), fakeProvider{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.safeArtifactPath("file:///etc/passwd"); err == nil {
		t.Fatal("expected escaped artifact to fail")
	}
}

func TestArtifactPathRebasesMovedDataDirectory(t *testing.T) {
	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	workspace := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	artifact := filepath.Join(workspace, "final.srt")
	if err := os.WriteFile(artifact, []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	service, err := New(root, fakeProvider{})
	if err != nil {
		t.Fatal(err)
	}
	// The manifest still names the data directory the run wrote it under.
	previous := filepath.Join(filepath.Dir(root), "Finoka", "tasks", taskID, "workspace", "final.srt")
	resolved, err := service.safeArtifactPath(localFileURI(previous))
	if err != nil {
		t.Fatalf("stale artifact path = %v", err)
	}
	if resolved != artifact {
		t.Fatalf("rebased artifact = %q, want %q", resolved, artifact)
	}
	missing := filepath.Join(filepath.Dir(root), "Finoka", "tasks", taskID, "workspace", "absent.srt")
	if _, err := service.safeArtifactPath(localFileURI(missing)); err == nil {
		t.Fatal("expected a stale path with no current file to fail")
	}
	if err := os.WriteFile(filepath.Join(root, "secret.srt"), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(filepath.Dir(root), "Finoka", "tasks", taskID, "..", "..", "secret.srt")
	if _, err := service.safeArtifactPath(localFileURI(outside)); err == nil {
		t.Fatal("expected a traversing stale path to fail")
	}
}

func TestWindowsFileURIPathDropsSlashBeforeDriveLetter(t *testing.T) {
	tests := map[string]string{
		"/C:/tasks/final.srt": "C:/tasks/final.srt",
		"/d:/tasks/final.srt": "d:/tasks/final.srt",
		"/tasks/final.srt":    "/tasks/final.srt",
		"/1:/tasks/final.srt": "/1:/tasks/final.srt",
	}
	for input, expected := range tests {
		if actual := windowsPathFromFileURI(input); actual != expected {
			t.Errorf("windowsPathFromFileURI(%q) = %q, want %q", input, actual, expected)
		}
	}
}

func TestStartTaskKeepsUploadUnlessBackendRefusedTask(t *testing.T) {
	const uploadID = "upl_0123456789abcdef0123456789abcdef"
	tests := []struct {
		name    string
		status  int
		aborted bool
	}{
		{name: "refused", status: http.StatusBadRequest, aborted: true},
		{name: "quota", status: http.StatusConflict, aborted: true},
		{name: "dispatch failed after reservation", status: http.StatusBadGateway, aborted: false},
		{name: "gateway timeout", status: http.StatusGatewayTimeout, aborted: false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			source := filepath.Join(root, "video.mp4")
			if err := os.WriteFile(source, []byte("video"), 0o600); err != nil {
				t.Fatal(err)
			}
			aborted := false
			var server *httptest.Server
			server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				writer.Header().Set("Content-Type", "application/json")
				switch {
				case request.Method == http.MethodPut:
					writer.WriteHeader(http.StatusNoContent)
				case request.URL.Path == "/v1/session":
					_, _ = writer.Write([]byte(`{"authenticated":true,"remaining":2,"running":0}`))
				case request.URL.Path == "/v1/capabilities":
					_, _ = writer.Write([]byte(`{"provider":"cloud","artifact_schema":2,"features":{}}`))
				case request.URL.Path == "/v1/uploads/init":
					_, _ = writer.Write([]byte(`{"objectId":"` + uploadID + `","uploadUrl":"` + server.URL + `/upload","contentType":"audio/mp4","thumbUploadUrl":"` + server.URL + `/upload-thumb"}`))
				case request.Method == http.MethodPost && request.URL.Path == "/v1/tasks":
					http.Error(writer, `{"detail":"fixture"}`, test.status)
				case request.Method == http.MethodDelete && request.URL.Path == "/v1/uploads/"+uploadID:
					aborted = true
					_, _ = writer.Write([]byte(`{"aborted":true}`))
				default:
					http.NotFound(writer, request)
				}
			}))
			defer server.Close()

			service, err := New(root, &projectingProvider{}, fakeMedia{path: source})
			if err != nil {
				t.Fatal(err)
			}
			service.extractor = func(_ context.Context, _, output string) error {
				return os.WriteFile(output, []byte("audio-fixture"), 0o600)
			}
			if _, err := service.Login(server.URL, "login-key"); err != nil {
				t.Fatal(err)
			}
			if _, err := service.StartTask("loc_0123456789ab", map[string]any{"target": "raw-srt"}); err == nil {
				t.Fatal("StartTask succeeded against a failing backend")
			}
			if aborted != test.aborted {
				t.Fatalf("upload aborted = %v, want %v", aborted, test.aborted)
			}
		})
	}
}

// The separation switch reaches the cloud as the user set it, and anything
// but a boolean leaves separation on. The local GPU tier never does: the card
// is the cloud's, and a Mac's `cpu` once put Whisper on the GPU container's CPU.
func TestStartTaskSendsTheSeparationSwitch(t *testing.T) {
	const uploadID = "upl_0123456789abcdef0123456789abcdef"
	tests := []struct {
		name    string
		options map[string]any
		want    bool
	}{
		{name: "off", options: map[string]any{"target": "raw-srt", "separate": false}, want: false},
		{name: "on", options: map[string]any{"target": "raw-srt", "separate": true}, want: true},
		{name: "absent", options: map[string]any{"target": "raw-srt"}, want: true},
		{name: "malformed", options: map[string]any{"target": "raw-srt", "separate": "false"}, want: true},
		{name: "local cpu tier", options: map[string]any{"target": "raw-srt", "gpu_tier": "cpu"}, want: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			source := filepath.Join(root, "video.mp4")
			if err := os.WriteFile(source, []byte("video"), 0o600); err != nil {
				t.Fatal(err)
			}
			var submitted map[string]any
			var server *httptest.Server
			server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				writer.Header().Set("Content-Type", "application/json")
				switch {
				case request.Method == http.MethodPut:
					writer.WriteHeader(http.StatusNoContent)
				case request.URL.Path == "/v1/session":
					_, _ = writer.Write([]byte(`{"authenticated":true,"remaining":2,"running":0}`))
				case request.URL.Path == "/v1/capabilities":
					_, _ = writer.Write([]byte(`{"provider":"cloud","artifact_schema":2,"features":{}}`))
				case request.URL.Path == "/v1/uploads/init":
					_, _ = writer.Write([]byte(`{"objectId":"` + uploadID + `","uploadUrl":"` + server.URL + `/upload","contentType":"audio/mp4"}`))
				case request.Method == http.MethodPost && request.URL.Path == "/v1/tasks":
					_ = json.NewDecoder(request.Body).Decode(&submitted)
					http.Error(writer, `{"detail":"fixture"}`, http.StatusBadRequest)
				case request.Method == http.MethodDelete:
					_, _ = writer.Write([]byte(`{"aborted":true}`))
				default:
					http.NotFound(writer, request)
				}
			}))
			defer server.Close()

			service, err := New(root, &projectingProvider{}, fakeMedia{path: source})
			if err != nil {
				t.Fatal(err)
			}
			service.extractor = func(_ context.Context, _, output string) error {
				return os.WriteFile(output, []byte("audio-fixture"), 0o600)
			}
			if _, err := service.Login(server.URL, "login-key"); err != nil {
				t.Fatal(err)
			}
			_, _ = service.StartTask("loc_0123456789ab", test.options)
			if got, ok := submitted["separate"].(bool); !ok || got != test.want {
				t.Fatalf("submitted separate = %#v, want %v", submitted["separate"], test.want)
			}
			if submitted["gpu_tier"] != "auto" || submitted["device"] != "cuda" {
				t.Fatalf("submitted device/gpu_tier = %#v/%#v, want cuda/auto", submitted["device"], submitted["gpu_tier"])
			}
		})
	}
}

// Media transcribed on another machine reaches this one as a fingerprint match
// and nothing more: the card merges, reports the cloud copy, and still offers
// to transcribe the video again because no local document exists. Adoption is
// what turns that match into an editable document.
func TestAdoptLibraryEntryProjectsSubtitlesTranscribedElsewhere(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "video.mp4")
	if err := os.WriteFile(source, []byte("video"), 0o600); err != nil {
		t.Fatal(err)
	}
	const taskID = "vid_0123456789abcdef01234567"
	const foreignID = "vid_ffffffffffffffffffffffff"
	const subtitles = `{"segments":[{"id":1,"start":0,"end":1,"text":"fixture"}]}`
	cover := "\xFF\xD8\xFFcover"
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch {
		case request.URL.Path == "/v1/session":
			_, _ = writer.Write([]byte(`{"authenticated":true,"remaining":2,"running":0}`))
		case request.URL.Path == "/v1/library":
			_, _ = writer.Write([]byte(`{"videos":[` +
				`{"id":"` + taskID + `","title":"demo","fingerprint":"fingerprint","duration":60,"status":"completed","source":"cloud_audio","thumbnailAvailable":true,"artifactNames":["correction_json"]},` +
				`{"id":"` + foreignID + `","title":"other","fingerprint":"other","duration":60,"status":"completed","source":"local_sync","artifactNames":["correction_json"]}]}`))
		case request.URL.Path == "/v1/library/"+taskID+"/thumbnail":
			writer.Header().Set("Content-Type", "image/jpeg")
			_, _ = writer.Write([]byte(cover))
		case request.URL.Path == "/v1/library/"+taskID+"/artifacts":
			_, _ = writer.Write([]byte(`{"schema":1,"task_id":"` + taskID + `","engine_commit":"commit","artifacts":{"correction_json":{"uri":"/v1/library/` + taskID + `/artifacts/correction_json","sha256":"97bfe45dfecd80477bc6cafdd457b5f23045d8715fbdc98f6da175f6f2ec6b4f","bytes":58}}}`))
		case request.URL.Path == "/v1/library/"+taskID+"/artifacts/correction_json":
			_, _ = writer.Write([]byte(subtitles))
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	projector := &projectingProvider{}
	media := fakeMedia{path: source, covers: map[string]string{}}
	service, err := New(root, projector, media)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Login(server.URL, "login-key"); err != nil {
		t.Fatal(err)
	}
	if err := service.AdoptLibraryEntry(taskID, "loc_0123456789ab"); err != nil {
		t.Fatal(err)
	}
	// The cover follows the subtitles down. A cloud-only card draws it from the
	// bucket and a local card from the library, so leaving it behind would blank
	// the very card the adoption just filled in.
	expectedCover := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString([]byte(cover))
	if media.covers["loc_0123456789ab"] != expectedCover {
		t.Fatalf("adopted cover = %q", media.covers["loc_0123456789ab"])
	}
	if projector.projected == nil || projector.projected["video_id"] != "loc_0123456789ab" {
		t.Fatalf("projection = %#v", projector.projected)
	}
	if _, relaxed := projector.projected["relaxed_srt"]; relaxed {
		t.Fatalf("a correction.json needs no relaxed SRT reading: %#v", projector.projected)
	}
	if artifacts, ok := projector.projected["artifacts"].(map[string]string); !ok || artifacts["correction_json"] != subtitles {
		t.Fatalf("projected artifacts = %#v", projector.projected["artifacts"])
	}

	// Nothing local at all: the subtitles are still the deliverable, so the
	// library records a placeholder for the fingerprint and the document hangs
	// on that. The projection carries no source path, which is what leaves the
	// editor without a player until the video is relinked.
	projector.projected = nil
	localID, err := service.AdoptCloudEntry(taskID)
	if err != nil || localID != "loc_cccccccccccc" {
		t.Fatalf("adopt cloud-only = %q, %v", localID, err)
	}
	if projector.projected["video_id"] != localID || projector.projected["source_path"] != "" {
		t.Fatalf("cloud-only projection = %#v", projector.projected)
	}
	if projector.projected["fingerprint"] != "fingerprint" || projector.projected["title"] != "demo" {
		t.Fatalf("cloud-only projection metadata = %#v", projector.projected)
	}
	// The placeholder has no video at all, so this cover is the only one it can
	// ever have until a real file is associated with it.
	if media.covers[localID] != expectedCover {
		t.Fatalf("placeholder cover = %q", media.covers[localID])
	}

	// A cloud entry for different media must never be projected onto this one:
	// the local document would silently fill with another video's subtitles.
	projector.projected = nil
	if err := service.AdoptLibraryEntry(foreignID, "loc_0123456789ab"); err == nil || projector.projected != nil {
		t.Fatalf("adopting a foreign fingerprint = %v, projection = %#v", err, projector.projected)
	}
}

// The upload must not be the thing that degrades the audio. Everything below
// the desktop assumes the object it receives carries the source signal intact:
// the separator picks its own input rate from the declared duration, and the
// delivery to VAD/Whisper is resampled once, in the cloud. A lossy or resampled
// upload puts a second, invisible conversion in front of all of that.
func TestCloudAudioIsUploadedLosslessAndUnresampled(t *testing.T) {
	cases := map[string][]string{
		"copy":     cloudAudioCopyArgs("in.mkv", "out.m4a"),
		"lossless": cloudAudioLosslessArgs("in.mkv", "out.m4a"),
	}
	for name, args := range cases {
		joined := strings.Join(args, " ")
		for _, forbidden := range []string{"-b:a", "-ar", "-ac", "-sample_fmt", "-q:a"} {
			for _, arg := range args {
				if arg == forbidden {
					t.Fatalf("%s: %s resamples, downmixes or requantizes: %q", name, forbidden, joined)
				}
			}
		}
		// `-f mp4` over the `.m4a` extension's `ipod` muxer, which admits only
		// AAC and ALAC and so would reject a copy of Opus, MP3, FLAC or AC-3 --
		// exactly the tracks most worth copying.
		if !strings.Contains(joined, "-f mp4") {
			t.Fatalf("%s: expected the generic MP4 muxer, got %q", name, joined)
		}
		if !strings.Contains(joined, "-movflags +faststart") {
			t.Fatalf("%s: expected +faststart, got %q", name, joined)
		}
		if args[len(args)-1] != "out.m4a" {
			t.Fatalf("%s: output must be last, got %q", name, joined)
		}
	}
	if !strings.Contains(strings.Join(cases["copy"], " "), "-c:a copy") {
		t.Fatalf("copy branch must stream-copy: %q", cases["copy"])
	}
	// ALAC, not FLAC: the object key, the extension and the declared content
	// type are `.m4a` / `audio/mp4` on both sides and in every object already
	// in the bucket, and ALAC is the lossless codec that keeps all three true.
	if !strings.Contains(strings.Join(cases["lossless"], " "), "-c:a alac") {
		t.Fatalf("fallback branch must be lossless: %q", cases["lossless"])
	}
}

// Copying is preferred because it is better on every axis at once -- no second
// generation, a fifth of the bytes, no CPU on the user's machine. It is skipped
// only where it would upload raw PCM, which is the one case where re-encoding
// losslessly is both smaller and still lossless.
func TestUncompressedSourcesAreDetectedForLosslessReencode(t *testing.T) {
	for codec, uncompressed := range map[string]bool{
		"pcm_s16le":   true,
		"pcm_f32le":   true,
		"adpcm_ms":    true,
		"wavpack":     true,
		"PCM_S24LE":   true,
		"pcm_s16le\n": true,
		// Lossy, and losslessly compressed, are both cheaper to copy: copying
		// adds no generation, and re-encoding either of them to ALAC would only
		// grow the upload for the same signal.
		"aac":  false,
		"opus": false,
		"mp3":  false,
		"ac3":  false,
		"flac": false,
		"alac": false,
		// An unreadable probe must not route a compressed source through a
		// pointless decode/encode round trip.
		"": false,
	} {
		if got := isUncompressedCodec(codec); got != uncompressed {
			t.Fatalf("codec %q: uncompressed=%v, want %v", codec, got, uncompressed)
		}
	}
}

// A re-transcribe of the same media reuses the cloud library id, so the entry's
// status describes the new attempt while the previous run's subtitles are still
// on the backend's volume and still named by the manifest. Gating adoption on
// the status made those unreachable for as long as the new attempt had not
// succeeded -- and permanently, if the user gave up on it.
func TestAdoptLibraryEntryServesSubtitlesWhileANewAttemptIsUnfinished(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "video.mp4")
	if err := os.WriteFile(source, []byte("video"), 0o600); err != nil {
		t.Fatal(err)
	}
	const taskID = "vid_0123456789abcdef01234567"
	const runID = "0123456789abcdef0123456789abcdef"
	const emptyID = "vid_ffffffffffffffffffffffff"
	const subtitles = `{"segments":[{"id":1,"start":0,"end":1,"text":"fixture"}]}`
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch {
		case request.URL.Path == "/v1/session":
			_, _ = writer.Write([]byte(`{"authenticated":true,"remaining":2,"running":0}`))
		case request.URL.Path == "/v1/library":
			_, _ = writer.Write([]byte(`{"videos":[` +
				`{"id":"` + taskID + `","title":"demo","fingerprint":"fingerprint","duration":60,"status":"failed","source":"cloud_audio","artifactNames":["correction_json"]},` +
				`{"id":"` + emptyID + `","title":"never ran","fingerprint":"fingerprint","duration":60,"status":"failed","source":"cloud_audio"}]}`))
		case request.URL.Path == "/v1/library/"+taskID+"/artifacts":
			_, _ = writer.Write([]byte(`{"schema":1,"task_id":"` + runID + `","engine_commit":"commit","artifacts":{"correction_json":{"uri":"/v1/library/` + taskID + `/artifacts/correction_json","sha256":"97bfe45dfecd80477bc6cafdd457b5f23045d8715fbdc98f6da175f6f2ec6b4f","bytes":58}}}`))
		case request.URL.Path == "/v1/library/"+taskID+"/artifacts/correction_json":
			_, _ = writer.Write([]byte(subtitles))
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	projector := &projectingProvider{}
	service, err := New(root, projector, fakeMedia{path: source})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Login(server.URL, "login-key"); err != nil {
		t.Fatal(err)
	}
	if err := service.AdoptLibraryEntry(taskID, "loc_0123456789ab"); err != nil {
		t.Fatalf("adopting an entry whose newest attempt failed: %v", err)
	}
	if projector.projected["task_id"] != runID {
		t.Fatalf("projected task id = %#v, want artifact run id %q", projector.projected["task_id"], runID)
	}
	if artifacts, ok := projector.projected["artifacts"].(map[string]string); !ok || artifacts["correction_json"] != subtitles {
		t.Fatalf("projected artifacts = %#v", projector.projected["artifacts"])
	}

	// An entry that never published a set is still refused: the widened gate
	// asks what is retrievable, not merely whether an attempt has ended.
	projector.projected = nil
	if err := service.AdoptLibraryEntry(emptyID, "loc_0123456789ab"); err == nil || projector.projected != nil {
		t.Fatalf("adopting an entry with no artifacts = %v, projection = %#v", err, projector.projected)
	}
}

// A refresh used to make three requests for one screen: the session, the
// library to render it, and the library again inside the sync check. The
// backend returns the library beside the session now, and the two extra walks
// are meant to disappear -- while a backend that predates the field keeps
// working off the separate request.
func TestSessionCarriesTheLibraryAndDropsTheExtraRequests(t *testing.T) {
	for _, testCase := range []struct {
		name           string
		sessionBody    string
		wantLibraryHit int
		wantTitles     []string
	}{
		{
			name:           "backend sends the library",
			sessionBody:    `{"authenticated":true,"running":0,"videos":[{"id":"vid_a","title":"从 session 来"}]}`,
			wantLibraryHit: 0,
			wantTitles:     []string{"从 session 来"},
		},
		{
			// A nil slice, not an empty one: the field is absent entirely.
			name:           "backend predates the field",
			sessionBody:    `{"authenticated":true,"running":0}`,
			wantLibraryHit: 1,
			wantTitles:     []string{"从 library 来"},
		},
		{
			// An empty library is not an absent one, and must not cost a request.
			name:           "backend sends an empty library",
			sessionBody:    `{"authenticated":true,"running":0,"videos":[]}`,
			wantLibraryHit: 0,
			wantTitles:     []string{},
		},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			libraryHits := 0
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				writer.Header().Set("Content-Type", "application/json")
				switch request.URL.Path {
				case "/v1/session":
					_, _ = writer.Write([]byte(testCase.sessionBody))
				case "/v1/library":
					libraryHits++
					_, _ = writer.Write([]byte(`{"videos":[{"id":"vid_a","title":"从 library 来"}]}`))
				default:
					http.NotFound(writer, request)
				}
			}))
			defer server.Close()

			// A catalog that lists, so the sync check actually runs -- it is
			// the second of the two places that fetched the library, and the
			// one that has to stop.
			service, err := New(t.TempDir(), fakeProvider{}, fakeCatalog{})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := service.Login(server.URL, "login-key"); err != nil {
				t.Fatal(err)
			}
			libraryHits = 0

			session, err := service.RefreshSession()
			if err != nil {
				t.Fatal(err)
			}
			if libraryHits != testCase.wantLibraryHit {
				t.Fatalf("/v1/library requests = %d, want %d", libraryHits, testCase.wantLibraryHit)
			}
			titles := []string{}
			for _, entry := range session.Videos {
				titles = append(titles, entry.Title)
			}
			if len(titles) != len(testCase.wantTitles) {
				t.Fatalf("session videos = %#v, want %#v", titles, testCase.wantTitles)
			}
			for index, title := range titles {
				if title != testCase.wantTitles[index] {
					t.Fatalf("session videos = %#v, want %#v", titles, testCase.wantTitles)
				}
			}
			if session.CloudVideos != len(testCase.wantTitles) {
				t.Fatalf("cloudVideos = %d, want %d", session.CloudVideos, len(testCase.wantTitles))
			}
		})
	}
}

// A zero-byte cloud-sync-suppressions.json took the whole desktop down with
// "unexpected end of JSON input" before main() drew a window. The writer cannot
// produce that file -- it marshals at least `{}`, writes a temporary and
// renames -- so the damage arrives from outside the app, and neither file is
// worth refusing to start over: the session is a key the user can enter again,
// and the suppressions rebuild from use.
func TestDamagedStateFilesDoNotBlockStartup(t *testing.T) {
	for _, testCase := range []struct {
		name string
		file string
		body string
	}{
		{"empty suppressions", "cloud-sync-suppressions.json", ""},
		{"truncated suppressions", "cloud-sync-suppressions.json", `{"fingerprint":`},
		{"empty session", "cloud-session.json", ""},
		{"session with no key", "cloud-session.json", `{"backend":"https://example.test"}`},
		{"session with a rejected backend", "cloud-session.json", `{"backend":"ftp://example.test","key":"k"}`},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			root := t.TempDir()
			if err := os.WriteFile(filepath.Join(root, testCase.file), []byte(testCase.body), 0o600); err != nil {
				t.Fatal(err)
			}
			service, err := New(root, fakeProvider{})
			if err != nil {
				t.Fatalf("New() = %v, want a service that starts", err)
			}
			if service.Session().Authenticated {
				t.Fatal("damaged state must not authenticate a session")
			}
			// Usable, not merely constructed: the map has to be the empty one
			// the rest of the service writes into, never nil.
			if service.syncSuppressions == nil {
				t.Fatalf("suppressions = %#v, want an empty map", service.syncSuppressions)
			}
		})
	}
}

// The other direction: a file that is intact still has to be read.
func TestIntactStateIsStillLoaded(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "cloud-session.json"), []byte(`{"backend":"https://example.test","key":"login-key"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "cloud-sync-suppressions.json"), []byte(`{"fingerprint":1234}`), 0o600); err != nil {
		t.Fatal(err)
	}
	service, err := New(root, fakeProvider{})
	if err != nil {
		t.Fatal(err)
	}
	if session := service.Session(); !session.Authenticated || session.Backend != "https://example.test" {
		t.Fatalf("session = %#v, want the stored one", session)
	}
	if service.syncSuppressions["fingerprint"] != 1234 {
		t.Fatalf("suppressions = %#v, want the stored one", service.syncSuppressions)
	}
}

// A session saved against the retired Modal app moves to the Cloudflare
// backend on load, key and all, and the file says so from then on.
func TestRetiredModalSessionMovesToTheCloudBackend(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "cloud-session.json")
	if err := os.WriteFile(path, []byte(`{"backend":"https://ricori--nonoka-x-cloud-api.modal.run","key":"login-key"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	service, err := New(root, fakeProvider{})
	if err != nil {
		t.Fatal(err)
	}
	if session := service.Session(); !session.Authenticated || session.Backend != cloudBackend {
		t.Fatalf("session = %#v, want the stored key on %s", session, cloudBackend)
	}
	var saved storedSession
	if !readState(path, &saved) || saved != (storedSession{Backend: cloudBackend, Key: "login-key"}) {
		t.Fatalf("saved session = %#v, want the migrated one", saved)
	}
}

func TestStreamingSyncSkipsUnchangedArtifactsAndCover(t *testing.T) {
	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	artifactRoot := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(artifactRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(artifactRoot, "final.srt")
	if err := os.WriteFile(artifactPath, []byte("1\n00:00:00,000 --> 00:00:01,000\nunchanged\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	videoID := "vid_000000000000000000000009"
	initCalls, putCalls, commitCalls, thumbCalls := 0, 0, 0, 0
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch {
		case request.URL.Path == "/v1/session":
			_, _ = writer.Write([]byte(`{"authenticated":true,"running":0,"videos":[]}`))
		case request.Method == http.MethodPost && request.URL.Path == "/v1/library/sync/init":
			initCalls++
			entry := Entry{ID: videoID, Title: "demo", Fingerprint: "fp-same", Status: "completed", Source: "local_sync", ThumbnailAvailable: true}
			_ = json.NewEncoder(writer).Encode(syncInitResponse{
				VideoID:         videoID,
				UploadArtifacts: []string{},
				UploadThumbnail: false,
				Entry:           &entry,
			})
		case request.Method == http.MethodPut && strings.Contains(request.URL.Path, "/artifacts/"):
			putCalls++
			_, _ = writer.Write([]byte(`{"ok":true}`))
		case request.Method == http.MethodPost && strings.HasSuffix(request.URL.Path, "/sync/commit"):
			commitCalls++
			_, _ = writer.Write([]byte(`{}`))
		case request.Method == http.MethodPut && strings.HasSuffix(request.URL.Path, "/thumbnail"):
			thumbCalls++
			_, _ = writer.Write([]byte(`{}`))
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	provider := fakeProvider{manifest: artifactManifest{
		EngineCommit: "commit",
		Artifacts: map[string]struct {
			URI string `json:"uri"`
		}{"correction_json": {URI: localFileURI(artifactPath)}, "final_srt": {URI: localFileURI(artifactPath)}},
	}}
	service, err := New(root, provider, fakeMedia{path: artifactPath, thumbnail: "\xff\xd8\xffcover"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Login(server.URL, "login-key"); err != nil {
		t.Fatal(err)
	}
	entry, err := service.SyncLocalTask(taskID, "loc_0123456789ab", "fp-same", "demo", 120)
	if err != nil || entry.ID != videoID || !entry.ThumbnailAvailable {
		t.Fatalf("sync = %#v, %v", entry, err)
	}
	if initCalls != 1 || putCalls != 0 || commitCalls != 0 || thumbCalls != 0 {
		t.Fatalf("calls init=%d put=%d commit=%d thumb=%d, want 1/0/0/0", initCalls, putCalls, commitCalls, thumbCalls)
	}
}

func TestMergeLocalLibraryStopsPermanentFailuresUntilArtifactsChange(t *testing.T) {
	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	localID := "loc_0123456789ab"
	artifactRoot := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(artifactRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(artifactRoot, "final.srt")
	if err := os.WriteFile(artifactPath, []byte("1\n00:00:00,000 --> 00:00:01,000\n字幕\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	documentRoot := filepath.Join(root, "documents", localID)
	if err := os.MkdirAll(documentRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := artifactManifest{
		TaskID: taskID, EngineCommit: "commit",
		Artifacts: map[string]struct {
			URI string `json:"uri"`
		}{"correction_json": {URI: localFileURI(artifactPath)}, "final_srt": {URI: localFileURI(artifactPath)}},
	}
	encodedManifest, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(documentRoot, "artifacts.json"), encodedManifest, 0o600); err != nil {
		t.Fatal(err)
	}

	reject := true
	initCalls := 0
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/v1/session":
			_, _ = writer.Write([]byte(`{"authenticated":true,"running":0,"videos":[]}`))
		case "/v1/library/sync/init":
			initCalls++
			if reject {
				http.Error(writer, `{"detail":"duration 超出范围"}`, http.StatusUnprocessableEntity)
				return
			}
			entry := Entry{ID: "vid_000000000000000000000001", Fingerprint: "fp-perm", Status: "completed", Source: "local_sync"}
			_ = json.NewEncoder(writer).Encode(syncInitResponse{VideoID: entry.ID, Entry: &entry})
		case "/v1/library":
			_, _ = writer.Write([]byte(`{"videos":[]}`))
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	catalog := fakeCatalog{
		fakeMedia: fakeMedia{path: artifactPath},
		entries: []library.Entry{{
			ID: localID, Title: "long.mp4", Fingerprint: "fp-perm", Duration: 10000,
			DocumentAvailable: true, Available: true,
		}},
	}
	service, err := New(root, fakeProvider{}, catalog)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Login(server.URL, "login-key"); err != nil {
		t.Fatal(err)
	}
	if initCalls != 1 {
		t.Fatalf("after login initCalls = %d, want 1", initCalls)
	}
	// Repeated background refreshes must not hammer the backend with a permanent 422.
	for range 3 {
		session, err := service.RefreshSession()
		if err != nil || session.SyncFailed != 0 || session.SyncSkipped != 1 {
			t.Fatalf("refresh after 422 = %#v, %v", session, err)
		}
	}
	if initCalls != 1 {
		t.Fatalf("permanent 422 was retried: initCalls = %d, want 1", initCalls)
	}
	// Once local artifacts change, sync is attempted again and succeeds.
	reject = false
	future := time.Now().Add(time.Minute)
	if err := os.Chtimes(artifactPath, future, future); err != nil {
		t.Fatal(err)
	}
	session, err := service.RefreshSession()
	if err != nil || session.Synced != 1 || initCalls != 2 {
		t.Fatalf("refresh after new local artifact = %#v, calls=%d, err=%v", session, initCalls, err)
	}
}

func TestMergeLocalLibraryBacksOffTransientFailures(t *testing.T) {
	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	localID := "loc_0123456789ab"
	artifactRoot := filepath.Join(root, "tasks", taskID, "workspace")
	if err := os.MkdirAll(artifactRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(artifactRoot, "final.srt")
	if err := os.WriteFile(artifactPath, []byte("1\n00:00:00,000 --> 00:00:01,000\n字幕\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	documentRoot := filepath.Join(root, "documents", localID)
	if err := os.MkdirAll(documentRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := artifactManifest{
		TaskID: taskID, EngineCommit: "commit",
		Artifacts: map[string]struct {
			URI string `json:"uri"`
		}{"correction_json": {URI: localFileURI(artifactPath)}, "final_srt": {URI: localFileURI(artifactPath)}},
	}
	encodedManifest, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(documentRoot, "artifacts.json"), encodedManifest, 0o600); err != nil {
		t.Fatal(err)
	}

	failTransient := true
	initCalls := 0
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/v1/session":
			_, _ = writer.Write([]byte(`{"authenticated":true,"running":0,"videos":[]}`))
		case "/v1/library/sync/init":
			initCalls++
			if failTransient {
				http.Error(writer, `{"detail":"overloaded"}`, http.StatusServiceUnavailable)
				return
			}
			entry := Entry{ID: "vid_000000000000000000000001", Fingerprint: "fp-503", Status: "completed", Source: "local_sync"}
			_ = json.NewEncoder(writer).Encode(syncInitResponse{VideoID: entry.ID, Entry: &entry})
		case "/v1/library":
			_, _ = writer.Write([]byte(`{"videos":[]}`))
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	catalog := fakeCatalog{
		fakeMedia: fakeMedia{path: artifactPath},
		entries: []library.Entry{{
			ID: localID, Title: "transient.mp4", Fingerprint: "fp-503", Duration: 120,
			DocumentAvailable: true, Available: true,
		}},
	}
	service, err := New(root, fakeProvider{}, catalog)
	if err != nil {
		t.Fatal(err)
	}
	clock := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return clock }
	service.syncRetryBackoff = []time.Duration{time.Minute, 5 * time.Minute}

	if _, err := service.Login(server.URL, "login-key"); err != nil {
		t.Fatal(err)
	}
	if initCalls != 1 {
		t.Fatalf("after login initCalls = %d, want 1", initCalls)
	}
	// Still inside the 1-minute backoff window: skipped without hitting the server.
	clock = clock.Add(30 * time.Second)
	if session, err := service.RefreshSession(); err != nil || session.SyncSkipped != 1 || initCalls != 1 {
		t.Fatalf("inside backoff = %#v, calls=%d, err=%v", session, initCalls, err)
	}
	// Past 1 minute: retries once, fails again, now backed off for 5 minutes.
	clock = clock.Add(31 * time.Second)
	if session, err := service.RefreshSession(); err != nil || session.SyncFailed != 1 || initCalls != 2 {
		t.Fatalf("first retry = %#v, calls=%d, err=%v", session, initCalls, err)
	}
	clock = clock.Add(2 * time.Minute)
	if session, err := service.RefreshSession(); err != nil || session.SyncSkipped != 1 || initCalls != 2 {
		t.Fatalf("inside 5m backoff = %#v, calls=%d, err=%v", session, initCalls, err)
	}
	// Past 5 minutes with backend healthy: succeeds and clears backoff.
	failTransient = false
	clock = clock.Add(4 * time.Minute)
	if session, err := service.RefreshSession(); err != nil || session.Synced != 1 || initCalls != 3 {
		t.Fatalf("recovery = %#v, calls=%d, err=%v", session, initCalls, err)
	}
}
