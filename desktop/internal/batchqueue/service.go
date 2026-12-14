// Package batchqueue keeps the batch page's queue on disk, so a queue survives
// the app being closed. The renderer owns the queue's meaning; this only stores it.
package batchqueue

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
)

const (
	maxEncodedSize = 16 << 20
	fileName       = "batch-queue.json"
)

type Service struct {
	mu   sync.Mutex
	path string
}

func New(dataDirectory string) (*Service, error) {
	root, err := filepath.Abs(dataDirectory)
	if err != nil {
		return nil, err
	}
	return &Service{path: filepath.Join(root, fileName)}, nil
}

// Get returns the stored queue, or nil when there is none or it is damaged.
func (s *Service) Get() (map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var queue map[string]any
	if json.Unmarshal(data, &queue) != nil {
		return nil, nil
	}
	return queue, nil
}

// Save replaces the stored queue.
func (s *Service) Save(queue map[string]any) error {
	data, err := json.Marshal(queue)
	if err != nil {
		return err
	}
	if len(data) > maxEncodedSize {
		return errors.New("batch queue exceeds the storage limit")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeAtomic(s.path, data)
}

func writeAtomic(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), ".batch-queue-*.tmp")
	if err != nil {
		return err
	}
	name := temporary.Name()
	defer os.Remove(name)
	_, err = temporary.Write(data)
	if closeErr := temporary.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(name, path)
	}
	return err
}
