package library

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const maxSubtitleReadBytes = 64 << 20

// ReadSubtitle returns the raw bytes of a subtitle file dropped on the window,
// which reaches the page only as a path. The page works out the encoding.
func (s *Service) ReadSubtitle(path string) ([]byte, error) {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".ass", ".ssa", ".srt":
	default:
		return nil, errors.New("subtitle file must be .ass, .ssa or .srt")
	}
	if !filepath.IsAbs(path) {
		return nil, errors.New("subtitle path must be absolute")
	}
	if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("找不到这个字幕文件")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxSubtitleReadBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxSubtitleReadBytes {
		return nil, errors.New("字幕文件超过 64 MB")
	}
	return data, nil
}
