package cloud

import (
	"context"
	"errors"
	"log"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// The refusals the desktop acts on, as the backend codes them.
const (
	codeSessionInvalid  = "session_invalid"
	codeLegacyKey       = "legacy_key"
	codeLegacyInvalid   = "legacy_invalid"
	codeLegacyClaimed   = "legacy_claimed"
	codeTranscribeQuota = "transcribe_quota"
	codeSyncFull        = "sync_full"
	codeSyncDisabled    = "sync_disabled"
)

// sessionTokenPrefix starts every token an account's sign-in returns. Anything
// else in the store is a Nonoka key from before accounts.
const sessionTokenPrefix = "nks_"

// adminLegacyID is the account id the deployment's admin token claims.
const adminLegacyID = "admin"

const logoutTimeout = 5 * time.Second

func errorCode(err error) string {
	var status *httpStatusError
	if errors.As(err, &status) {
		return status.Code
	}
	return ""
}

func (s *Service) Session() Session {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.session.describe()
}

func (stored storedSession) describe() Session {
	return Session{
		Authenticated: stored.Key != "", Backend: stored.Backend, UserID: stored.UserID, Email: stored.Email,
		HasLegacyKey: stored.legacyKey() != "", SignedOutBy: stored.SignedOutBy,
	}
}

func (stored storedSession) legacyKey() string {
	if stored.LegacyKey != "" {
		return stored.LegacyKey
	}
	if stored.Key != "" && !strings.HasPrefix(stored.Key, sessionTokenPrefix) {
		return stored.Key
	}
	return ""
}

func (s *Service) RefreshSession() (Session, error) {
	s.mu.RLock()
	stored := s.session
	s.mu.RUnlock()
	if stored.Backend == "" || stored.Key == "" {
		s.publishAccountState()
		return stored.describe(), nil
	}
	result, err := s.fetchSession(stored)
	if err != nil {
		// Signed out by the answer: a state to show, not a failure to report.
		if now := s.Session(); !now.Authenticated {
			return now, nil
		}
		return Session{}, err
	}
	return result, nil
}

// fetchSession asks the backend about stored and acts on the answer: the
// engine is told what it may use, and local subtitles are synced.
func (s *Service) fetchSession(stored storedSession) (Session, error) {
	var result Session
	if err := s.do(context.Background(), stored, http.MethodGet, "/v1/session", nil, &result); err != nil {
		return Session{}, s.signOutIfRefused(stored, err)
	}
	result.Authenticated = true
	result.Backend = stored.Backend
	s.mu.Lock()
	if s.session.Key == stored.Key {
		s.llmSpent = result.LlmRemaining != nil && *result.LlmRemaining <= 0
	}
	s.mu.Unlock()
	s.publishAccountState()
	s.mergeLocalLibrary(&result)
	return result, nil
}

// signOutIfRefused forgets the session a coded 401 says is over and returns
// err. A 401 without a code is a backend from before accounts, or a gateway,
// and proves nothing about the session.
func (s *Service) signOutIfRefused(session storedSession, err error) error {
	code := errorCode(err)
	if code != codeSessionInvalid && code != codeLegacyKey {
		return err
	}
	s.mu.Lock()
	if s.session.Key != session.Key || s.session.Key == "" {
		s.mu.Unlock()
		return err
	}
	s.session = storedSession{Backend: session.Backend, Email: session.Email, LegacyKey: session.legacyKey(), SignedOutBy: code}
	if saveErr := s.saveLocked(); saveErr != nil {
		log.Printf("cloud: cannot save the ended session: %v", saveErr)
	}
	s.mu.Unlock()
	s.publishAccountState()
	return err
}

// signIn stores a session and loads what it opens. The session stands even if
// that load fails: the backend has already opened it.
func (s *Service) signIn(next storedSession) (Session, error) {
	s.mu.Lock()
	previous := s.session
	if next.UserID != "" && next.LegacyKey == "" && previous.legacyKey() != next.UserID && next.UserID != adminLegacyID {
		// Signed in to an account that did not claim the key kept here.
		next.LegacyKey = previous.legacyKey()
	}
	s.session = next
	if err := s.saveLocked(); err != nil {
		s.session = previous
		s.mu.Unlock()
		return Session{}, err
	}
	s.syncFailures = map[string]syncFailureState{}
	s.llmSpent = false
	s.mu.Unlock()
	result, err := s.fetchSession(next)
	if err != nil {
		if now := s.Session(); now.Authenticated && errorCode(err) == "" {
			log.Printf("cloud: signed in, but the session did not load: %v", err)
			now.Videos = []Entry{}
			return now, nil
		}
		return Session{}, err
	}
	return result, nil
}

type signInResponse struct {
	Token  string `json:"token"`
	UserID string `json:"userId"`
}

// signInRequest calls one of the endpoints that take no session.
func (s *Service) signInRequest(backend, path string, body map[string]any, result any) (string, error) {
	resolved, err := validBackend(backend)
	if err != nil {
		return "", err
	}
	err = s.do(context.Background(), storedSession{Backend: resolved}, http.MethodPost, "/v1/auth/"+path, body, result)
	var status *httpStatusError
	if errors.As(err, &status) && status.Code == "" && (status.Status == http.StatusUnauthorized || status.Status == http.StatusNotFound) {
		return "", errors.New("账号注册即将开放，请过几天再试")
	}
	return resolved, err
}

func (s *Service) openAccount(backend, path, email string, body map[string]any) (Session, error) {
	name, _ := os.Hostname()
	body["email"], body["deviceName"] = email, name
	var opened signInResponse
	resolved, err := s.signInRequest(backend, path, body, &opened)
	if err != nil {
		return Session{}, err
	}
	if !strings.HasPrefix(opened.Token, sessionTokenPrefix) || !validUserID.MatchString(opened.UserID) {
		return Session{}, errors.New("cloud returned an invalid session")
	}
	return s.signIn(storedSession{Backend: resolved, Key: opened.Token, UserID: opened.UserID, Email: strings.ToLower(strings.TrimSpace(email))})
}

// SendCode mails a code; purpose is register or reset.
func (s *Service) SendCode(backend, email, purpose string) error {
	_, err := s.signInRequest(backend, "send-code", map[string]any{"email": email, "purpose": purpose}, nil)
	return err
}

// Register opens an account and signs in to it. claimStored claims the key
// this desktop was signed in with before accounts; legacyKey is one typed in.
func (s *Service) Register(backend, email, code, password, name, legacyKey string, claimStored bool) (Session, error) {
	legacyKey = strings.TrimSpace(legacyKey)
	if legacyKey == "" && claimStored {
		s.mu.RLock()
		legacyKey = s.session.legacyKey()
		s.mu.RUnlock()
	}
	session, err := s.openAccount(backend, "register", email, map[string]any{
		"code": code, "password": password, "name": strings.TrimSpace(name), "legacyKey": legacyKey,
	})
	if claimed := errorCode(err); claimStored && (claimed == codeLegacyInvalid || claimed == codeLegacyClaimed) {
		s.dropLegacyKey()
	}
	return session, err
}

// dropLegacyKey stops offering a key that can no longer be claimed.
func (s *Service) dropLegacyKey() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.session.LegacyKey = ""
	if !strings.HasPrefix(s.session.Key, sessionTokenPrefix) {
		s.session.Key = ""
	}
	if err := s.saveLocked(); err != nil {
		log.Printf("cloud: cannot save the session: %v", err)
	}
}

func (s *Service) Login(backend, email, password string) (Session, error) {
	return s.openAccount(backend, "login", email, map[string]any{"password": password})
}

// ResetPassword sets a new password from a mailed code. Every device is signed
// out by it, this one included at its next request.
func (s *Service) ResetPassword(backend, email, code, password string) error {
	_, err := s.signInRequest(backend, "reset-password", map[string]any{"email": email, "code": code, "password": password}, nil)
	return err
}

func (s *Service) ChangePassword(oldPassword, password string) error {
	return s.authenticatedDo(context.Background(), http.MethodPost, "/v1/auth/change-password", map[string]any{"oldPassword": oldPassword, "password": password}, nil)
}

// Logout ends the session on the backend if it can be reached, and here
// either way.
func (s *Service) Logout() error {
	s.mu.Lock()
	ended := s.session
	s.session = storedSession{}
	s.llmSpent = false
	s.syncFailures = map[string]syncFailureState{}
	err := os.Remove(s.configPath)
	s.mu.Unlock()
	s.publishAccountState()
	if strings.HasPrefix(ended.Key, sessionTokenPrefix) {
		// Signing out must not hang on a backend that does not answer.
		ctx, cancel := context.WithTimeout(context.Background(), logoutTimeout)
		defer cancel()
		if endErr := s.do(ctx, ended, http.MethodPost, "/v1/auth/logout", map[string]any{}, nil); endErr != nil {
			log.Printf("cloud: the session was not ended on the backend: %v", endErr)
		}
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// syncBlocked is why the account takes no new entries, going by its session.
func syncBlocked(session Session) string {
	switch {
	case session.SyncEnabled == nil:
		return ""
	case !*session.SyncEnabled:
		return codeSyncDisabled
	case session.SyncUsedEntries >= session.SyncMaxEntries || session.SyncUsedBytes >= session.SyncMaxBytes:
		return codeSyncFull
	}
	return ""
}

func syncBlockedBy(err error) string {
	if code := errorCode(err); code == codeSyncFull || code == codeSyncDisabled {
		return code
	}
	return ""
}

// AdminUser is one account as the admin console shows it. -1 LLM requests is
// unlimited.
type AdminUser struct {
	ID                  string `json:"id"`
	Email               string `json:"email"`
	Name                string `json:"name"`
	Role                string `json:"role"`
	Status              string `json:"status"`
	TranscribeRemaining int    `json:"transcribeRemaining"`
	LlmRemaining        int    `json:"llmRemaining"`
	SyncEnabled         bool   `json:"syncEnabled"`
	SyncMaxEntries      int    `json:"syncMaxEntries"`
	SyncMaxBytes        int64  `json:"syncMaxBytes"`
	SyncUsedEntries     int    `json:"syncUsedEntries"`
	SyncUsedBytes       int64  `json:"syncUsedBytes"`
	Running             int    `json:"running"`
	CreatedAt           string `json:"createdAt"`
	LastActiveAt        string `json:"lastActiveAt,omitempty"`
}

type AdminUsersPage struct {
	Users []AdminUser `json:"users"`
	Total int         `json:"total"`
}

// AdminUserPatch changes the fields it carries and leaves the rest.
type AdminUserPatch struct {
	Name                *string `json:"name,omitempty"`
	Role                *string `json:"role,omitempty"`
	Status              *string `json:"status,omitempty"`
	TranscribeRemaining *int    `json:"transcribeRemaining,omitempty"`
	LlmRemaining        *int    `json:"llmRemaining,omitempty"`
	SyncEnabled         *bool   `json:"syncEnabled,omitempty"`
	SyncMaxEntries      *int    `json:"syncMaxEntries,omitempty"`
	SyncMaxBytes        *int64  `json:"syncMaxBytes,omitempty"`
}

func (s *Service) AdminUsers(query string, limit, offset int) (AdminUsersPage, error) {
	params := url.Values{"q": {query}, "limit": {strconv.Itoa(limit)}, "offset": {strconv.Itoa(offset)}}
	page := AdminUsersPage{}
	err := s.authenticatedDo(context.Background(), http.MethodGet, "/v1/admin/users?"+params.Encode(), nil, &page)
	if page.Users == nil {
		page.Users = []AdminUser{}
	}
	return page, err
}

func (s *Service) UpdateAdminUser(id string, patch AdminUserPatch) (AdminUser, error) {
	if !validUserID.MatchString(id) {
		return AdminUser{}, errors.New("invalid account id")
	}
	var result AdminUser
	err := s.authenticatedDo(context.Background(), http.MethodPatch, "/v1/admin/users/"+id, patch, &result)
	return result, err
}

// DeleteAdminUser removes an account with everything it stored.
func (s *Service) DeleteAdminUser(id string) error {
	if !validUserID.MatchString(id) {
		return errors.New("invalid account id")
	}
	return s.authenticatedDo(context.Background(), http.MethodDelete, "/v1/admin/users/"+id, nil, nil)
}
