// Package aegsubtitles owns the fixed VSFilterMod renderer used by Aeg previews
// and by downstream Aeg frame-composition consumers.
package aegsubtitles

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"
)

const maxRendererFrameBytes = 256 << 20

type subtitleRenderer interface {
	SetTrack(ass string) error
	RenderOverlayPNG(width, height int, seconds float64) ([]byte, error)
	CompositeBGRX(width, height int, seconds float64, frame []byte) ([]byte, error)
	Close() error
}

// Service owns the fixed VSFilterMod resource and its short-lived render
// sessions. Each Aeg preview surface opens one session; V2-11 can use the same
// public composite method while encoding video frames.
type Service struct {
	ensureResources func() error
	mu              sync.Mutex
	dllPath         string
	sessions        map[string]subtitleRenderer
}

func NewService() *Service {
	return &Service{sessions: map[string]subtitleRenderer{}}
}

// SetRendererResource injects the packaged fixed DLL selected by the desktop
// resource loader. The path does not select among backends.
func SetRendererResource(service *Service, dllPath string) {
	service.mu.Lock()
	service.dllPath = filepath.Clean(dllPath)
	service.mu.Unlock()
}

// SetResourceLoader configures lazy preparation before the service is published.
func SetResourceLoader(s *Service, ensure func() error) { s.ensureResources = ensure }

func (s *Service) OpenRenderer(ass string) (string, error) {
	if s.ensureResources != nil {
		if err := s.ensureResources(); err != nil {
			return "", err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dllPath == "" {
		return "", errors.New("固定 VSFilterMod 渲染器资源未配置")
	}
	renderer, err := openRenderer(s.dllPath, ass)
	if err != nil {
		return "", err
	}
	id, err := newSessionID()
	if err != nil {
		_ = renderer.Close()
		return "", fmt.Errorf("创建字幕渲染会话标识：%w", err)
	}
	s.sessions[id] = renderer
	return id, nil
}

// SetTrack replaces a session's ASS track. CSRI has no in-place track update.
func (s *Service) SetTrack(id, ass string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	renderer, ok := s.sessions[id]
	if !ok {
		return errors.New("字幕渲染会话已关闭")
	}
	return renderer.SetTrack(ass)
}

// RenderOverlay returns a transparent PNG data URL for the Aeg preview canvas.
func (s *Service) RenderOverlay(id string, width, height int, seconds float64) (string, error) {
	s.mu.Lock()
	renderer, ok := s.sessions[id]
	if !ok {
		s.mu.Unlock()
		return "", errors.New("字幕渲染会话已关闭")
	}
	pngBytes, err := renderer.RenderOverlayPNG(width, height, seconds)
	s.mu.Unlock()
	if err != nil {
		return "", err
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes), nil
}

// CompositeBGRX burns subtitles into a top-first BGRX frame. The input frame
// is copied so callers can retain it for other encoders or preview consumers.
func (s *Service) CompositeBGRX(id string, width, height int, seconds float64, frame []byte) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	renderer, ok := s.sessions[id]
	if !ok {
		return nil, errors.New("字幕渲染会话已关闭")
	}
	return renderer.CompositeBGRX(width, height, seconds, frame)
}

func (s *Service) CloseRenderer(id string) error {
	s.mu.Lock()
	renderer, ok := s.sessions[id]
	if ok {
		delete(s.sessions, id)
	}
	s.mu.Unlock()
	if !ok {
		return nil
	}
	return renderer.Close()
}

// CloseService releases every remaining CSRI instance before the desktop exits.
func CloseService(service *Service) error {
	if service == nil {
		return nil
	}
	service.mu.Lock()
	sessions := service.sessions
	service.sessions = map[string]subtitleRenderer{}
	service.mu.Unlock()
	var failures []error
	for _, renderer := range sessions {
		if err := renderer.Close(); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

func prepareASS(ass string) ([]byte, error) {
	if strings.TrimSpace(ass) == "" {
		return nil, errors.New("ASS 字幕内容为空")
	}
	if !utf8.ValidString(ass) {
		return nil, errors.New("ASS 字幕不是有效的 UTF-8")
	}
	contents := []byte(ass)
	if !strings.HasPrefix(ass, "\uFEFF") {
		contents = append([]byte{0xEF, 0xBB, 0xBF}, contents...)
	}
	return contents, nil
}

func validateRendererFrame(width, height int) (int, error) {
	if width < 1 || height < 1 || width > 32768 || height > 32768 {
		return 0, fmt.Errorf("字幕渲染画面尺寸无效：%d×%d", width, height)
	}
	pixels := int64(width) * int64(height)
	bytes := pixels * 4
	if bytes > maxRendererFrameBytes {
		return 0, fmt.Errorf("字幕渲染画面超过支持的大小：%d×%d", width, height)
	}
	return int(bytes), nil
}

func newSessionID() (string, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", err
	}
	return "aeg_" + hex.EncodeToString(id[:]), nil
}
