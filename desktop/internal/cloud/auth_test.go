package cloud

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Ricori/nonoka-x/desktop/internal/library"
)

// accountBackend is a backend with one account: it signs in, answers the
// session it is told to, and records what was asked of it.
type accountBackend struct {
	server  *httptest.Server
	session string
	refuse  string // the code every authenticated request is refused with
	userID  string
	calls   []string
	bodies  map[string]map[string]any
	inits   int
	initErr string
}

func newAccountBackend(t *testing.T) *accountBackend {
	t.Helper()
	backend := &accountBackend{userID: "usr_1", session: `{"authenticated":true,"running":0,"videos":[]}`, bodies: map[string]map[string]any{}}
	backend.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		backend.calls = append(backend.calls, request.Method+" "+request.URL.RequestURI())
		body := map[string]any{}
		_ = json.NewDecoder(request.Body).Decode(&body)
		backend.bodies[request.URL.Path] = body
		answer := func(status int, value string) {
			writer.WriteHeader(status)
			_, _ = writer.Write([]byte(value))
		}
		switch request.URL.Path {
		case "/v1/auth/register", "/v1/auth/login":
			if body["legacyKey"] == "claimed-key" {
				answer(http.StatusConflict, `{"detail":"已绑定","code":"legacy_claimed"}`)
				return
			}
			if key, _ := body["legacyKey"].(string); key != "" {
				backend.userID = key
			}
			answer(http.StatusOK, `{"token":"nks_token","userId":"`+backend.userID+`"}`)
			return
		case "/v1/auth/send-code", "/v1/auth/reset-password":
			answer(http.StatusOK, `{}`)
			return
		}
		if backend.refuse != "" {
			answer(http.StatusUnauthorized, `{"detail":"no","code":"`+backend.refuse+`"}`)
			return
		}
		if request.Header.Get("Authorization") != "Bearer nks_token" {
			answer(http.StatusUnauthorized, `{"detail":"key 无效"}`)
			return
		}
		switch request.URL.Path {
		case "/v1/session":
			answer(http.StatusOK, backend.session)
		case "/v1/library/sync/init":
			backend.inits++
			answer(http.StatusForbidden, `{"detail":"满了","code":"`+backend.initErr+`"}`)
		case "/v1/admin/users":
			answer(http.StatusOK, `{"users":[{"id":"usr_2","email":"a@example.com","llmRemaining":-1}],"total":7}`)
		case "/v1/admin/users/usr_2":
			answer(http.StatusOK, `{"id":"usr_2","llmRemaining":0}`)
		default:
			answer(http.StatusOK, `{}`)
		}
	}))
	t.Cleanup(backend.server.Close)
	return backend
}

func newAccountService(t *testing.T, root string, resolvers ...mediaResolver) *Service {
	t.Helper()
	service, err := New(root, fakeProvider{}, resolvers...)
	if err != nil {
		t.Fatal(err)
	}
	return service
}

func TestAccountSignInIsStoredAndEndedOnTheBackend(t *testing.T) {
	backend := newAccountBackend(t)
	root := t.TempDir()
	service := newAccountService(t, root)
	session, err := service.Login(backend.server.URL, " A@Example.com ", "password")
	if err != nil || !session.Authenticated {
		t.Fatalf("login = %#v, %v", session, err)
	}
	if body := backend.bodies["/v1/auth/login"]; body["password"] != "password" {
		t.Fatalf("login body = %v", body)
	}
	stored, _ := os.ReadFile(filepath.Join(root, "cloud-session.json"))
	if strings.Contains(string(stored), "password") {
		t.Fatalf("the password was stored: %s", stored)
	}
	restarted := newAccountService(t, root)
	if again := restarted.Session(); !again.Authenticated || again.UserID != "usr_1" || again.Email != "a@example.com" {
		t.Fatalf("after a restart = %#v", again)
	}
	if err := restarted.Logout(); err != nil || restarted.Session().Authenticated {
		t.Fatalf("logout = %v", err)
	}
	if last := backend.calls[len(backend.calls)-1]; last != "POST /v1/auth/logout" {
		t.Fatalf("last call = %s", last)
	}
}

func TestLogoutHereDoesNotNeedTheBackend(t *testing.T) {
	backend := newAccountBackend(t)
	service := newAccountService(t, t.TempDir())
	if _, err := service.Login(backend.server.URL, "a@example.com", "password"); err != nil {
		t.Fatal(err)
	}
	backend.server.Close()
	if err := service.Logout(); err != nil || service.Session().Authenticated {
		t.Fatalf("logout = %v, %#v", err, service.Session())
	}
}

func TestLegacyKeyIsKeptUntilItIsClaimed(t *testing.T) {
	backend := newAccountBackend(t)
	root := t.TempDir()
	service := newAccountService(t, root)
	before := storedSession{Backend: backend.server.URL, Key: "old-key"}
	service.session = before

	// A backend from before accounts, or a gateway: an uncoded 401 ends nothing.
	if _, err := service.RefreshSession(); err == nil {
		t.Fatal("the refusal was swallowed")
	}
	if !service.Session().Authenticated {
		t.Fatal("an uncoded 401 signed the key out")
	}
	backend.refuse = codeLegacyKey
	session, err := service.RefreshSession()
	if err != nil || session.Authenticated || !session.HasLegacyKey || session.SignedOutBy != codeLegacyKey {
		t.Fatalf("after the switch = %#v, %v", session, err)
	}

	service = newAccountService(t, root)
	backend.refuse = ""
	if _, err := service.Register(backend.server.URL, "a@example.com", "123456", "password", "", "", true); err != nil {
		t.Fatal(err)
	}
	if sent := backend.bodies["/v1/auth/register"]["legacyKey"]; sent != "old-key" {
		t.Fatalf("claimed %v", sent)
	}
	if session := service.Session(); session.HasLegacyKey || session.UserID != "old-key" {
		t.Fatalf("after the claim = %#v", session)
	}
	// What was listed under the key is still this account's.
	if accountTag(before) != accountTag(service.session) {
		t.Fatal("claiming a key changed the account tag")
	}
}

func TestClaimedLegacyKeyIsNotOfferedAgain(t *testing.T) {
	backend := newAccountBackend(t)
	service := newAccountService(t, t.TempDir())
	service.session = storedSession{Backend: backend.server.URL, LegacyKey: "claimed-key"}
	if _, err := service.Register(backend.server.URL, "a@example.com", "1", "password", "", "", true); errorCode(err) != codeLegacyClaimed {
		t.Fatalf("register = %v", err)
	}
	if service.Session().HasLegacyKey {
		t.Fatal("the key is still offered")
	}
}

func TestAccountsNotOpenYetReadsAsThat(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		http.Error(writer, `{"detail":"key 无效"}`, http.StatusUnauthorized)
	}))
	defer server.Close()
	err := newAccountService(t, t.TempDir()).SendCode(server.URL, "a@example.com", "register")
	if err == nil || !strings.Contains(err.Error(), "即将开放") {
		t.Fatalf("send code = %v", err)
	}
}

func TestEngineLosesTheAccountWhileNoLlmRequestsAreLeft(t *testing.T) {
	backend := newAccountBackend(t)
	service := newAccountService(t, t.TempDir())
	var handed []string
	SetAccountPublisher(service, func(_ context.Context, _, key string) error {
		handed = append(handed, key)
		return nil
	})
	step := func(llm string) {
		backend.session = `{"authenticated":true,"running":0,"videos":[]` + llm + `}`
		if _, err := service.RefreshSession(); err != nil {
			t.Fatal(err)
		}
	}
	backend.session = `{"authenticated":true,"llmRemaining":2,"videos":[]}`
	if _, err := service.Login(backend.server.URL, "a@example.com", "password"); err != nil {
		t.Fatal(err)
	}
	step(`,"llmRemaining":1`)
	step(`,"llmRemaining":0`)
	step(`,"llmRemaining":0`)
	step(`,"llmRemaining":null`)
	backend.refuse = codeSessionInvalid
	if _, err := service.RefreshSession(); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(handed, ","); got != "nks_token,,nks_token," {
		t.Fatalf("handed over %q", got)
	}
}

func TestFullLibraryStopsTheRoundInsteadOfEveryEntry(t *testing.T) {
	backend := newAccountBackend(t)
	root := t.TempDir()
	taskID := "0123456789abcdef0123456789abcdef"
	artifact := filepath.Join(root, "tasks", taskID, "workspace", "final.srt")
	if err := os.MkdirAll(filepath.Dir(artifact), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(artifact, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	manifest, _ := json.Marshal(map[string]any{"task_id": taskID, "artifacts": map[string]any{"correction_json": map[string]string{"uri": localFileURI(artifact)}}})
	var entries []library.Entry
	for _, id := range []string{"loc_0123456789a1", "loc_0123456789a2", "loc_0123456789a3"} {
		directory := filepath.Join(root, "documents", id)
		if err := os.MkdirAll(directory, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(directory, "artifacts.json"), manifest, 0o600); err != nil {
			t.Fatal(err)
		}
		entries = append(entries, library.Entry{ID: id, Title: id, Fingerprint: "fp-" + id, Duration: 1, DocumentAvailable: true, Available: true})
	}
	service := newAccountService(t, root, fakeCatalog{entries: entries})
	backend.initErr = codeSyncFull
	limits := func(used string) string {
		return `{"authenticated":true,"videos":[],"syncEnabled":true,"syncMaxEntries":100,"syncMaxBytes":1000,"syncUsedEntries":` + used + `,"syncUsedBytes":5}`
	}
	backend.session = limits("1")
	session, err := service.Login(backend.server.URL, "a@example.com", "password")
	if err != nil || session.SyncBlocked != codeSyncFull || session.SyncSkipped != 3 || session.SyncFailed != 0 || backend.inits != 1 {
		t.Fatalf("refused round = %#v, inits=%d, %v", session, backend.inits, err)
	}
	// The one refused waits; another, perhaps smaller, is tried next.
	if _, err := service.RefreshSession(); err != nil || backend.inits != 2 {
		t.Fatalf("second round inits=%d, %v", backend.inits, err)
	}
	// Known to be full, or switched off: nothing is asked.
	backend.session = limits("100")
	if session, err = service.RefreshSession(); err != nil || session.SyncBlocked != codeSyncFull || backend.inits != 2 {
		t.Fatalf("full = %#v, inits=%d, %v", session, backend.inits, err)
	}
	backend.session = strings.Replace(limits("1"), `"syncEnabled":true`, `"syncEnabled":false`, 1)
	if session, err = service.RefreshSession(); err != nil || session.SyncBlocked != codeSyncDisabled || backend.inits != 2 {
		t.Fatalf("switched off = %#v, inits=%d, %v", session, backend.inits, err)
	}
}

func TestAdminUserManagement(t *testing.T) {
	backend := newAccountBackend(t)
	service := newAccountService(t, t.TempDir())
	if _, err := service.Login(backend.server.URL, "a@example.com", "password"); err != nil {
		t.Fatal(err)
	}
	page, err := service.AdminUsers("甲 &", 20, 40)
	if err != nil || page.Total != 7 || len(page.Users) != 1 || page.Users[0].LlmRemaining != -1 {
		t.Fatalf("users = %#v, %v", page, err)
	}
	if last := backend.calls[len(backend.calls)-1]; last != "GET /v1/admin/users?limit=20&offset=40&q=%E7%94%B2+%26" {
		t.Fatalf("asked %s", last)
	}
	zero := 0
	if _, err := service.UpdateAdminUser("usr_2", AdminUserPatch{LlmRemaining: &zero}); err != nil {
		t.Fatal(err)
	}
	if sent := backend.bodies["/v1/admin/users/usr_2"]; len(sent) != 1 || sent["llmRemaining"] != float64(0) {
		t.Fatalf("patch sent %v", sent)
	}
	if err := service.DeleteAdminUser("usr_2"); err != nil {
		t.Fatal(err)
	}
	if err := service.DeleteAdminUser("../x"); err == nil {
		t.Fatal("an id that is a path was accepted")
	}
}
