package app

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/aegsubtitles"
	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestAegPackIntegrityAndRepair(t *testing.T) {
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	const file = "automation/autoload/test.lua"
	w, err := z.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = w.Write([]byte("test")); err != nil {
		t.Fatal(err)
	}
	if err = z.Close(); err != nil {
		t.Fatal(err)
	}
	digest := fmt.Sprintf("%x", sha256.Sum256(b.Bytes()))
	root := t.TempDir()
	p := newAegPack(root, digest, []byte("wrong"))
	if p.ensure() == nil {
		t.Fatal("accepted corrupt pack")
	}
	if _, err := os.Stat(p.root); !os.IsNotExist(err) {
		t.Fatal("partial installation")
	}
	p.archive = b.Bytes()
	var group sync.WaitGroup
	for range 5 {
		group.Go(func() {
			if err := p.ensure(); err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	f := filepath.Join(p.root, file)
	if err := os.WriteFile(f, []byte("junk"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := newAegPack(root, digest, b.Bytes()).ensure(); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(f); err != nil || string(data) != "test" {
		t.Fatal("offline repair failed")
	}
	stale := filepath.Join(filepath.Dir(p.root), "0000000000000000000000000000000000000000000000000000000000000000")
	if err := os.MkdirAll(stale, 0700); err != nil {
		t.Fatal(err)
	}
	if err := newAegPack(root, digest, b.Bytes()).ensure(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("stale pack directory survived: %v", err)
	}
}

func TestAegEmbeddedPack(t *testing.T) {
	dir := t.TempDir()
	p := platformAegPack(dir)
	if p == nil {
		if runtime.GOOS == "windows" && runtime.GOARCH == "amd64" {
			t.Fatal("missing Windows x64 Aeg pack")
		}
		t.Skip("Windows x64 only")
	}
	if _, err := os.Stat(p.root); !os.IsNotExist(err) {
		t.Fatal("unexpected eager installation")
	}
	renderer := aegsubtitles.NewService()
	aegsubtitles.SetRendererResource(renderer, filepath.Join(p.root, "subtitle-renderer", "windows-amd64", "VSFilterMod.dll"))
	aegsubtitles.SetResourceLoader(renderer, p.ensure)
	if err := p.prepareEditor(renderer); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"automation-runtime/windows-amd64/luajit.exe", "automation/autoload/kara-templater.lua", "subtitle-renderer/windows-amd64/VSFilterMod.dll"} {
		if _, err := os.Stat(filepath.Join(p.root, name)); err != nil {
			t.Fatal(err)
		}
	}
	script := filepath.Join(p.root, "automation/autoload/kara-templater.lua")
	original, err := os.ReadFile(script)
	if err != nil {
		t.Fatal(err)
	}
	// Verify byte comparisons even if the damaged file has the same length.
	damaged := bytes.Clone(original)
	damaged[0] ^= 1
	if err := os.WriteFile(script, damaged, 0600); err != nil {
		t.Fatal(err)
	}
	if err := p.prepareEditor(renderer); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(script); err != nil || !bytes.Equal(got, original) {
		t.Fatal("script was not repaired")
	}
	extra := filepath.Join(p.root, "automation/autoload/extra.lua")
	legacy := filepath.Join(p.root, "pack.zip")
	for _, path := range []string{extra, legacy} {
		if err := os.WriteFile(path, []byte("stale"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.prepareEditor(renderer); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{extra, legacy} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("unexpected file after repair: %s", path)
		}
	}
}

func TestAegEntryBlockedWhenUnavailable(t *testing.T) {
	s := &WindowService{aegSupported: func() bool { return true }}
	if s.PrepareAeg() == nil {
		t.Fatal("accepted absent resources")
	}
	s.prepareAeg = func() error { return os.ErrNotExist }
	if s.PrepareAeg() == nil {
		t.Fatal("ignored resource failure")
	}
	if s.SwitchAegDraft("a", "b", nil) == nil {
		t.Fatal("accepted backup without resources")
	}
	if s.OpenAegVideoExport("a", "a.mp4", "ass", nil, "", nil) == nil {
		t.Fatal("accepted Aeg video export without resources")
	}
	unsupported := &WindowService{
		aegSupported: func() bool { return false },
		prepareAeg:   func() error { return nil },
	}
	if unsupported.PrepareAeg() == nil {
		t.Fatal("accepted Aeg on unsupported platform")
	}
	if unsupported.OpenAegVideoExport("a", "a.mp4", "ass", nil, "", nil) == nil {
		t.Fatal("accepted Aeg video export on unsupported platform")
	}
}

func TestAegEntryHandoffDeduplicatesOnce(t *testing.T) {
	var checks atomic.Int32
	s := &WindowService{
		aegSupported: func() bool { return true },
		prepareAeg: func() error {
			checks.Add(1)
			return nil
		},
	}
	if err := s.PrepareAeg(); err != nil {
		t.Fatal(err)
	}
	if err := s.PrepareAeg(); err != nil {
		t.Fatal(err)
	}
	if checks.Load() != 2 {
		t.Fatalf("direct PrepareAeg calls = %d, want 2", checks.Load())
	}
	// Without an open editor window, aegEntryVerified must not skip checks.
	s.editor = nil
	s.aegEntryVerified = true
	s.aegEntryVerifiedAt = time.Now()
	if err := s.PrepareAeg(); err != nil {
		t.Fatal(err)
	}
	if checks.Load() != 3 {
		t.Fatalf("PrepareAeg without open editor skipped check: calls = %d, want 3", checks.Load())
	}
	// Expired handoff tokens must not skip checks even with an open editor.
	s.editor = &application.WebviewWindow{}
	s.aegEntryVerified = true
	s.aegEntryVerifiedAt = time.Now().Add(-2 * aegEntryHandoffWindow)
	if err := s.PrepareAeg(); err != nil {
		t.Fatal(err)
	}
	if checks.Load() != 4 {
		t.Fatalf("expired handoff skipped check: calls = %d, want 4", checks.Load())
	}
	// With an open editor window and fresh handoff, the token is consumed once
	// and a subsequent reload/check runs full verification again.
	s.aegEntryVerified = true
	s.aegEntryVerifiedAt = time.Now()
	if err := s.PrepareAeg(); err != nil {
		t.Fatal(err)
	}
	if checks.Load() != 4 {
		t.Fatalf("editor handoff did not deduplicate first check: calls = %d, want 4", checks.Load())
	}
	if err := s.PrepareAeg(); err != nil {
		t.Fatal(err)
	}
	if checks.Load() != 5 {
		t.Fatalf("subsequent PrepareAeg did not re-check after handoff: calls = %d, want 5", checks.Load())
	}
}
