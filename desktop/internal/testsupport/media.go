package testsupport

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/Ricori/nonoka-x/desktop/internal/managedtools"
	"github.com/Ricori/nonoka-x/desktop/internal/storage"
)

// UseMediaTools gives production calls a managed tool layer and puts the same
// tools on PATH for test fixture commands. Only the test profile is written.
func UseMediaTools(t *testing.T, dataDir string) {
	t.Helper()
	ffmpeg, ffprobe := "", ""
	if runtimeDir := os.Getenv("NONOKA_TEST_MEDIA_RUNTIME"); runtimeDir != "" {
		if _, err := storage.Set(dataDir, storage.RuntimeTarget, runtimeDir); err != nil {
			t.Fatal(err)
		}
		var err error
		if ffmpeg, err = managedtools.Find(dataDir, "ffmpeg"); err != nil {
			t.Fatal(err)
		}
		if ffprobe, err = managedtools.Find(dataDir, "ffprobe"); err != nil {
			t.Fatal(err)
		}
	} else {
		var err error
		if ffmpeg, err = exec.LookPath("ffmpeg"); err != nil {
			t.Skip("ffmpeg is not available")
		}
		if ffprobe, err = exec.LookPath("ffprobe"); err != nil {
			t.Skip("ffprobe is not available")
		}
		layer := filepath.Join(storage.RuntimeDirectory(dataDir), "layers", "tools")
		tools := filepath.Join(layer, "fixture", "ffmpeg")
		if err := os.MkdirAll(tools, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, executable := range []string{ffmpeg, ffprobe} {
			name := filepath.Join(tools, filepath.Base(executable))
			source, err := filepath.EvalSymlinks(executable)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Link(source, name); err != nil {
				data, err := os.ReadFile(source)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(name, data, 0o700); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := os.WriteFile(filepath.Join(layer, "current.json"), []byte(`{"version":"fixture"}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", filepath.Dir(ffmpeg)+string(os.PathListSeparator)+filepath.Dir(ffprobe)+string(os.PathListSeparator)+os.Getenv("PATH"))
}
