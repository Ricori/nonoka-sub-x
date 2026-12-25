package library

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestReadSubtitleReturnsTheBytesAsTheyAre(t *testing.T) {
	folder := t.TempDir()
	service := &Service{}
	content := []byte{0xff, 0xfe, 'a', 0, '\r', 0, '\n', 0}
	for _, name := range []string{"a.ass", "b.SSA", "c.srt"} {
		path := filepath.Join(folder, name)
		if err := os.WriteFile(path, content, 0o600); err != nil {
			t.Fatal(err)
		}
		if data, err := service.ReadSubtitle(path); err != nil || !bytes.Equal(data, content) {
			t.Fatalf("ReadSubtitle(%s) = %v, %v", name, data, err)
		}
	}
}

func TestReadSubtitleRefusesOtherFiles(t *testing.T) {
	folder := t.TempDir()
	service := &Service{}
	other := filepath.Join(folder, "a.txt")
	if err := os.WriteFile(other, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(folder, "folder.ass")
	if err := os.Mkdir(directory, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{other, directory, filepath.Join(folder, "gone.srt"), "relative.srt"} {
		if data, err := service.ReadSubtitle(path); err == nil {
			t.Fatalf("ReadSubtitle(%s) = %q, want an error", path, data)
		}
	}
}
