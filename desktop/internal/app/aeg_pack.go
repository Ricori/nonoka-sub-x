package app

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"fmt"
	"github.com/Ricori/nonoka-x/desktop/internal/aegsubtitles"
	"github.com/Ricori/nonoka-x/desktop/internal/automation"
	"github.com/Ricori/nonoka-x/desktop/internal/netproxy"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

//go:embed aeg-windows-amd64.sha256
var aegWindowsDigest string

const aegBase = "https://cloudfile.nonoka.online/desktop-updates/aeg/windows-amd64/"
const aegLimit = 16 << 20

// Only the Windows x64 client uses this pack. Keep user autoload files outside
// the versioned tree so repairing a pack never replaces user scripts.
type aegPack struct {
	root, url, digest string
	prepareMu         sync.Mutex
	mu                sync.Mutex
	ready             bool
}

func newAegPack(dataDir, base, digest string) *aegPack {
	digest = strings.TrimSpace(digest)
	return &aegPack{root: filepath.Join(dataDir, "aeg-resources", digest), url: base + digest + ".zip", digest: digest}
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
		return fmt.Errorf("Aeg 资源准备失败，请检查网络并重试：%w", err)
	}
	p.ready = true
	return nil
}

func (p *aegPack) download() ([]byte, error) {
	client := netproxy.NewClient(90 * time.Second)
	defer client.CloseIdleConnections()
	resp, err := client.Get(p.url)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, aegLimit+1))
	if err != nil {
		return nil, err
	}
	if len(data) > aegLimit {
		return nil, fmt.Errorf("Aeg 资源包体积超过上限")
	}
	return data, nil
}

func (p *aegPack) readOfflinePack() []byte {
	directory := offlineSubdirectory(filepath.Join("files", strings.ToLower(p.digest)))
	if directory == "" {
		return nil
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 1 || !entries[0].Type().IsRegular() {
		return nil
	}
	candidate := filepath.Join(directory, entries[0].Name())
	info, err := os.Lstat(candidate)
	if err != nil || !info.Mode().IsRegular() || info.Size() > aegLimit {
		return nil
	}
	data, err := os.ReadFile(candidate)
	if err != nil || !p.valid(data) {
		return nil
	}
	return data
}

func (p *aegPack) valid(data []byte) bool {
	return len(data) > 0 && len(data) <= aegLimit && fmt.Sprintf("%x", sha256.Sum256(data)) == p.digest
}

func (p *aegPack) install() error {
	if raw, err := hex.DecodeString(p.digest); err != nil || len(raw) != sha256.Size {
		return fmt.Errorf("invalid Aeg digest")
	}
	cache := filepath.Join(p.root, "pack.zip")
	var data []byte
	if info, err := os.Lstat(cache); err == nil && info.Mode().IsRegular() && info.Size() <= aegLimit {
		data, _ = os.ReadFile(cache)
	}
	cached := p.valid(data)
	if !cached {
		if offlineData := p.readOfflinePack(); offlineData != nil {
			data = offlineData
		} else {
			var err error
			data, err = p.download()
			if err != nil {
				return err
			}
			if !p.valid(data) {
				return fmt.Errorf("Aeg SHA-256 校验失败")
			}
		}
	}
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	base := filepath.Dir(p.root)
	if cached && packIntact(p.root, z) {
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
	if err := os.WriteFile(filepath.Join(tmp, "pack.zip"), data, 0600); err != nil {
		return err
	}
	// Move any damaged root aside before swapping the fresh staging tree into
	// place so a transient rename error or loaded DLL never deletes pack.zip.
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

// Compare every extracted file with the pinned archive once per process.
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
	if err != nil || count != len(z.File)+1 {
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
