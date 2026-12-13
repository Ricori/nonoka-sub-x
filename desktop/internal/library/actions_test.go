package library

import (
	"os"
	"path/filepath"
	"testing"
)

func TestActiveSourceDirectoryTracksEditorMedia(t *testing.T) {
	root := t.TempDir()
	videoDir := filepath.Join(root, "videos", "ep01")
	if err := os.MkdirAll(videoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(videoDir, "episode.mp4")
	if err := os.WriteFile(source, []byte("media-fixture"), 0o600); err != nil {
		t.Fatal(err)
	}

	tools := fixtureTools{metadata: Metadata{Duration: 42, HasVideo: true, HasAudio: true}}
	service, err := newServiceWithTools(filepath.Join(root, "data"), tools, tools)
	if err != nil {
		t.Fatal(err)
	}
	entry := service.Import([]string{source}).Added[0]

	if got := service.activeSourceDirectory(); got != "" {
		t.Fatalf("without active media: got %q, want empty", got)
	}

	if err := service.SetActiveMedia(entry.ID); err != nil {
		t.Fatal(err)
	}
	if got := service.activeSourceDirectory(); got != videoDir {
		t.Fatalf("with active media: got %q, want %q", got, videoDir)
	}

	// Even when the video has been copied into the managed video cache, exports
	// must still open next to the user's original file.
	if _, err := service.CacheMedia(entry.ID); err != nil {
		t.Fatal(err)
	}
	if got := service.activeSourceDirectory(); got != videoDir {
		t.Fatalf("with cached media: got %q, want %q", got, videoDir)
	}

	// Clearing active media (closing the editor) leaves the save dialog free to
	// use the OS default directory again.
	if err := service.SetActiveMedia(""); err != nil {
		t.Fatal(err)
	}
	if got := service.activeSourceDirectory(); got != "" {
		t.Fatalf("after clearing active media: got %q, want empty", got)
	}
}

func TestSourceDirectoryPrefersOriginalOverErasedCacheCopy(t *testing.T) {
	root := t.TempDir()
	originalDir := filepath.Join(root, "original")
	erasedDir := filepath.Join(root, "cache", erasedDirName)
	if err := os.MkdirAll(originalDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(erasedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(originalDir, "show.mp4")
	erased := filepath.Join(erasedDir, "show-erased.mp4")
	if err := os.WriteFile(erased, []byte("erased"), 0o600); err != nil {
		t.Fatal(err)
	}

	const id = "loc_0123456789ab"
	service := &Service{
		entries: []Entry{{
			ID:         id,
			SourcePath: erased,
			ErasedFrom: original,
		}},
		activeMedia: id,
	}

	if got := service.activeSourceDirectory(); got != originalDir {
		t.Fatalf("with erased copy: got %q, want %q", got, originalDir)
	}

	// If the original folder is gone (e.g. unplugged drive), fall back to empty
	// instead of pointing the user's save dialog into the internal cache folder.
	if err := os.RemoveAll(originalDir); err != nil {
		t.Fatal(err)
	}
	if got := service.activeSourceDirectory(); got != "" {
		t.Fatalf("with missing original folder: got %q, want empty", got)
	}
}

func TestSourceDirectoryIgnoresMissingPlaceholderAndRelativePaths(t *testing.T) {
	root := t.TempDir()
	missingDir := filepath.Join(root, "gone")
	service := &Service{
		entries: []Entry{
			{ID: "loc_000000000001", SourcePath: ""},
			{ID: "loc_000000000002", SourcePath: filepath.Join(missingDir, "clip.mp4")},
			{ID: "loc_000000000003", SourcePath: "clip.mp4"},
		},
	}

	for _, id := range []string{
		"loc_000000000001",
		"loc_000000000002",
		"loc_000000000003",
		"loc_ffffffffffff",
		"invalid",
	} {
		if got := service.sourceDirectory(id); got != "" {
			t.Fatalf("sourceDirectory(%q) = %q, want empty", id, got)
		}
	}
}
