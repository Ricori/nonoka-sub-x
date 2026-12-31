package app

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/Ricori/nonoka-x/desktop/internal/aegsubtitles"
	"github.com/Ricori/nonoka-x/desktop/internal/automation"
)

const aegLimit = 16 << 20

// Only the Windows x64 client uses this pack. Keep user autoload files outside
// the versioned tree so repairing a pack never replaces user scripts.
type aegPack struct {
	root, digest string
	archive      []byte
	prepareMu    sync.Mutex
	mu           sync.Mutex
	ready        bool
}

func newAegPack(dataDir, digest string, archive []byte) *aegPack {
	digest = strings.TrimSpace(digest)
	return &aegPack{root: filepath.Join(dataDir, "aeg-resources", digest), digest: digest, archive: archive}
}

const probeASS = `[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,A
`

func (p *aegPack) prepareEditor(renderer *aegsubtitles.Service) error {
	// Serialize full entry checks so a concurrent call cannot replace p.root
	// while LuaJIT or VSFilterMod is being probed. Keep p.mu separate so
	// renderer.OpenRenderer's ensureResources callback does not deadlock.
	p.prepareMu.Lock()
	defer p.prepareMu.Unlock()
	// Revalidate on each entry even if the files were available at startup.
	p.mu.Lock()
	p.ready = false
	err := p.prepareLocked()
	p.mu.Unlock()
	if err != nil {
		return err
	}
	if err := automation.CheckRuntime(filepath.Join(p.root, "automation-runtime", "windows-amd64", "luajit.exe")); err != nil {
		return fmt.Errorf("LuaJIT 无法启动：%w", err)
	}
	id, err := renderer.OpenRenderer(probeASS)
	if err != nil {
		return fmt.Errorf("字幕渲染器不可用：%w", err)
	}
	return renderer.CloseRenderer(id)
}

func (p *aegPack) ensure() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.prepareLocked()
}

func (p *aegPack) prepareLocked() error {
	if p.ready {
		return nil
	}
	if err := p.install(); err != nil {
		return fmt.Errorf("Aeg 本地资源准备失败：%w", err)
	}
	p.ready = true
	return nil
}

func (p *aegPack) install() error {
	if len(p.archive) == 0 || len(p.archive) > aegLimit || fmt.Sprintf("%x", sha256.Sum256(p.archive)) != p.digest {
		return fmt.Errorf("内置 Aeg 资源包 SHA-256 校验失败，请重新安装应用")
	}
	z, err := zip.NewReader(bytes.NewReader(p.archive), int64(len(p.archive)))
	if err != nil {
		return err
	}
	base := filepath.Dir(p.root)
	if packIntact(p.root, z) {
		pruneAegPackVersions(base, filepath.Base(p.root))
		return nil
	}
	if err := os.MkdirAll(base, 0700); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(base, ".install-")
	if err != nil {
		return err
	}
	defer removeAllWithRetry(tmp)
	for _, f := range z.File {
		rel, err := filepath.Localize(f.Name)
		if err != nil || !f.Mode().IsRegular() {
			return fmt.Errorf("无效资源路径 %q", f.Name)
		}
		if err := unpackResource(f, filepath.Join(tmp, rel), 0600); err != nil {
			return err
		}
	}
	// Keep the old tree available for rollback if the swap fails.
	var backup string
	if _, statErr := os.Lstat(p.root); statErr == nil {
		backup = filepath.Join(base, ".backup-"+filepath.Base(tmp))
		if err := renamePathWithRetry(p.root, backup); err != nil {
			return err
		}
	}
	if err := renamePathWithRetry(tmp, p.root); err != nil {
		if backup != "" {
			_ = renamePathWithRetry(backup, p.root)
		}
		return err
	}
	if backup != "" {
		_ = removeAllWithRetry(backup)
	}
	pruneAegPackVersions(base, filepath.Base(p.root))
	return nil
}

// pruneAegPackVersions removes superseded digest trees and stale temp staging
// folders once the pinned digest is intact. Best effort: an in-use directory on
// Windows is skipped rather than failing entry.
func pruneAegPackVersions(base, keep string) {
	entries, err := os.ReadDir(base)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.Name() == keep {
			continue
		}
		_ = os.RemoveAll(filepath.Join(base, entry.Name()))
	}
}

// Compare every extracted file with the pinned archive on editor entry.
// Reject extra files as well, including injected autoload scripts.
func packIntact(root string, z *zip.Reader) bool {
	count := 0
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fs.ErrInvalid
		}
		count++
		return nil
	})
	if err != nil || count != len(z.File) {
		return false
	}
	for _, f := range z.File {
		rel, err := filepath.Localize(f.Name)
		if err != nil {
			return false
		}
		path := filepath.Join(root, rel)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() != int64(f.UncompressedSize64) {
			return false
		}
		got, err := os.ReadFile(path)
		if err != nil {
			return false
		}
		want, err := fs.ReadFile(z, f.Name)
		if err != nil || !bytes.Equal(got, want) {
			return false
		}
	}
	return true
}
