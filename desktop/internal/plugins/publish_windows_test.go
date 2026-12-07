package plugins

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestPublishDirectoryWaitsOutAHeldFile(t *testing.T) {
	root := t.TempDir()
	staging := filepath.Join(root, "staging")
	if err := os.Mkdir(staging, 0o755); err != nil {
		t.Fatal(err)
	}
	held, err := os.Create(filepath.Join(staging, manifestName))
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if err := os.Rename(staging, staging+"-probe"); err == nil {
		t.Skip("this Windows build allows renaming a directory with an open handle inside")
	}

	time.AfterFunc(200*time.Millisecond, func() { _ = held.Close() })
	destination := filepath.Join(root, "published")
	if err := publishDirectory(staging, destination); err != nil {
		t.Fatalf("gave up on a file that was released during the retries: %v", err)
	}
	if _, err := os.Stat(filepath.Join(destination, manifestName)); err != nil {
		t.Fatal(err)
	}
}

func TestPublishDirectoryDoesNotRetryAMissingSource(t *testing.T) {
	root := t.TempDir()
	started := time.Now()
	if err := publishDirectory(filepath.Join(root, "missing"), filepath.Join(root, "published")); err == nil {
		t.Fatal("publishing a missing directory succeeded")
	}
	if waited := time.Since(started); waited > publishBackoff {
		t.Fatalf("waited %v on an error that cannot clear", waited)
	}
}
