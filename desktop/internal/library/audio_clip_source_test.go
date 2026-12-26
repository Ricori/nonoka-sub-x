package library

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveAudioClipSourceDoesNotTouchLibraryEntry(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "source.wav")
	if err := os.WriteFile(source, []byte("audio"), 0o600); err != nil {
		t.Fatal(err)
	}
	service := &Service{
		root: root, cacheDir: filepath.Join(root, "cache"),
		entries: []Entry{{ID: "loc_0123456789ab", SourcePath: source, LastAccess: 123}},
	}

	got, protectedPaths, err := ResolveAudioClipSource(service, "loc_0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	if got != source {
		t.Fatalf("source = %q, want %q", got, source)
	}
	entry, err := service.entryByID("loc_0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	if entry.LastAccess != 123 {
		t.Fatalf("LastAccess changed to %d while resolving a read-only clip source", entry.LastAccess)
	}
	if len(protectedPaths) != 1 || protectedPaths[0] != source {
		t.Fatalf("protected paths = %#v, want the source path", protectedPaths)
	}
}

func TestResolveAudioClipSourceProtectsOriginalWhenCacheIsPreferred(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "original.wav")
	if err := os.WriteFile(source, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	cacheDir := filepath.Join(root, "cache")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cache := filepath.Join(cacheDir, "loc_0123456789ab.wav")
	if err := os.WriteFile(cache, []byte("cached"), 0o600); err != nil {
		t.Fatal(err)
	}
	service := &Service{
		root: root, cacheDir: cacheDir,
		entries: []Entry{{ID: "loc_0123456789ab", SourcePath: source, LastAccess: 123}},
	}

	got, protectedPaths, err := ResolveAudioClipSource(service, "loc_0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	if got != cache {
		t.Fatalf("source = %q, want cache-first path %q", got, cache)
	}
	if len(protectedPaths) != 2 || protectedPaths[0] != cache || protectedPaths[1] != source {
		t.Fatalf("protected paths = %#v, want cache and original", protectedPaths)
	}
}
