package cloud

import (
	"context"
	"log"
	"time"
)

// AccountPublisher hands the signed-in account to the local engine: the
// backend and session token, or two empty strings once signed out or out of
// LLM requests.
//
// An account with LLM requests left is served models at /v1/llm on the Tokyo
// server, and the engine offers them as one more provider ("Nonoka Cloud").
// The engine reads every credential from its own settings, so it has to be
// told when the account changes rather than asking this package on each call.
type AccountPublisher func(ctx context.Context, backend, key string) error

// handedAccount is what the engine was last told.
type handedAccount struct{ backend, key string }

const accountPublishTimeout = 10 * time.Second

// SetAccountPublisher wires the hand-over. A package function rather than a
// method so it stays out of the renderer's bindings.
func SetAccountPublisher(s *Service, publish AccountPublisher) {
	s.publishMu.Lock()
	defer s.publishMu.Unlock()
	s.publishAccount = publish
	s.publishedValid = false
}

// publishAccountState hands the current account over unless the last
// successful hand-over already carried it. Called on login, logout and every
// session refresh: the sidecar may be down at the moment the account changes,
// and the next refresh is what makes up for it. Failure is logged, never
// returned -- signing in must not depend on the local engine being up.
func (s *Service) publishAccountState() {
	s.publishMu.Lock()
	defer s.publishMu.Unlock()
	if s.publishAccount == nil {
		return
	}
	s.mu.RLock()
	current := handedAccount{s.session.Backend, s.session.Key}
	if s.session.Key == "" || s.llmSpent {
		current = handedAccount{}
	}
	s.mu.RUnlock()
	if s.publishedValid && s.published == current {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), accountPublishTimeout)
	defer cancel()
	if err := s.publishAccount(ctx, current.backend, current.key); err != nil {
		log.Printf("cloud: cannot hand the account to the local engine: %v", err)
		return
	}
	s.published = current
	s.publishedValid = true
}
