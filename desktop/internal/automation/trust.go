package automation

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const trustStoreVersion = 1

type trustRecord struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Path      string    `json:"path"`
	GrantedAt time.Time `json:"grantedAt"`
}

type trustDocument struct {
	Version int           `json:"version"`
	Grants  []trustRecord `json:"grants"`
}

type trustStore struct {
	path    string
	records map[string]trustRecord
}

func newTrustStore(path string) (*trustStore, error) {
	store := &trustStore{path: path, records: make(map[string]trustRecord)}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return store, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read Automation trust store: %w", err)
	}
	var document trustDocument
	if err := json.Unmarshal(data, &document); err != nil {
		return nil, fmt.Errorf("parse Automation trust store: %w", err)
	}
	if document.Version != trustStoreVersion {
		return nil, fmt.Errorf("unsupported Automation trust store version %d", document.Version)
	}
	for _, record := range document.Grants {
		if !validScriptID(record.ID) || record.Name == "" || record.Path == "" || record.GrantedAt.IsZero() {
			return nil, errors.New("Automation trust store contains an invalid grant")
		}
		store.records[record.ID] = record
	}
	return store, nil
}

func (s *trustStore) contains(scriptID string) bool {
	_, exists := s.records[scriptID]
	return exists
}

func (s *trustStore) record(scriptID string) (trustRecord, bool) {
	record, exists := s.records[scriptID]
	return record, exists
}

func (s *trustStore) grant(info ScriptInfo) error {
	if !validScriptID(info.ID) || info.Name == "" || info.Path == "" {
		return errors.New("cannot trust an invalid Automation script identity")
	}
	previous := s.records
	next := make(map[string]trustRecord, len(previous)+1)
	for id, record := range previous {
		if sameScriptPath(record.Path, info.Path) {
			continue
		}
		next[id] = record
	}
	next[info.ID] = trustRecord{
		ID:        info.ID,
		Name:      info.Name,
		Path:      info.Path,
		GrantedAt: time.Now().UTC(),
	}
	s.records = next
	if err := s.persist(); err != nil {
		s.records = previous
		return err
	}
	return nil
}

func (s *trustStore) revoke(scriptID string) error {
	if !validScriptID(scriptID) {
		return errors.New("invalid Automation script identity")
	}
	if _, exists := s.records[scriptID]; !exists {
		return nil
	}
	previous := s.records
	next := make(map[string]trustRecord, len(previous)-1)
	for id, record := range previous {
		if id != scriptID {
			next[id] = record
		}
	}
	s.records = next
	if err := s.persist(); err != nil {
		s.records = previous
		return err
	}
	return nil
}

func (s *trustStore) allRecords() []trustRecord {
	result := make([]trustRecord, 0, len(s.records))
	for _, record := range s.records {
		result = append(result, record)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Name != result[j].Name {
			return strings.ToLower(result[i].Name) < strings.ToLower(result[j].Name)
		}
		return result[i].ID < result[j].ID
	})
	return result
}

func (s *trustStore) persist() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return fmt.Errorf("create Automation trust directory: %w", err)
	}
	document := trustDocument{Version: trustStoreVersion, Grants: s.allRecords()}
	contents, err := json.MarshalIndent(document, "", "  ")
	if err != nil {
		return fmt.Errorf("encode Automation trust store: %w", err)
	}
	temporary, err := os.CreateTemp(filepath.Dir(s.path), "trust-*.tmp")
	if err != nil {
		return fmt.Errorf("create temporary Automation trust store: %w", err)
	}
	temporaryPath := temporary.Name()
	defer os.Remove(temporaryPath)
	if err := temporary.Chmod(0o600); err != nil {
		_ = temporary.Close()
		return fmt.Errorf("protect temporary Automation trust store: %w", err)
	}
	if _, err := temporary.Write(contents); err != nil {
		_ = temporary.Close()
		return fmt.Errorf("write Automation trust store: %w", err)
	}
	if err := temporary.Sync(); err != nil {
		_ = temporary.Close()
		return fmt.Errorf("flush Automation trust store: %w", err)
	}
	if err := temporary.Close(); err != nil {
		return fmt.Errorf("close Automation trust store: %w", err)
	}
	if err := os.Rename(temporaryPath, s.path); err != nil {
		return fmt.Errorf("commit Automation trust store: %w", err)
	}
	return nil
}

func validScriptID(scriptID string) bool {
	if len(scriptID) != sha256.Size*2 {
		return false
	}
	_, err := hex.DecodeString(scriptID)
	return err == nil
}

func sameScriptPath(left, right string) bool {
	return scriptPathKey(left) == scriptPathKey(right)
}

// scriptPathKey matches Windows path identity even when callers preserve a
// different casing for the same filesystem path.
func scriptPathKey(path string) string {
	path = filepath.Clean(path)
	if os.PathSeparator == '\\' {
		path = strings.ToLower(path)
	}
	return path
}
