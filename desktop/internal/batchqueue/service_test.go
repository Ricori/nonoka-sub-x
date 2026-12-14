package batchqueue

import (
	"os"
	"path/filepath"
	"testing"
)

func TestQueueSurvivesRelaunch(t *testing.T) {
	root := t.TempDir()
	service, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	if queue, err := service.Get(); err != nil || queue != nil {
		t.Fatalf("a fresh directory has no queue: %#v, %v", queue, err)
	}
	if err := service.Save(map[string]any{"active": true, "items": []any{map[string]any{"id": "a"}}}); err != nil {
		t.Fatal(err)
	}
	relaunched, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	queue, err := relaunched.Get()
	if err != nil || queue["active"] != true || len(queue["items"].([]any)) != 1 {
		t.Fatalf("queue = %#v, %v", queue, err)
	}
}

func TestDamagedQueueReadsAsEmpty(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, fileName), []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	service, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	if queue, err := service.Get(); err != nil || queue != nil {
		t.Fatalf("queue = %#v, %v", queue, err)
	}
}
