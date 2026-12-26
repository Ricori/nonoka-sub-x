package library

import (
	"math"
	"path/filepath"
	"testing"
)

func TestProbeExportSourceUsesEntryWhenSourceIsUnavailable(t *testing.T) {
	root := t.TempDir()
	cacheDirectory := filepath.Join(root, "videos")
	service := &Service{
		root:     root,
		cacheDir: cacheDirectory,
		entries: []Entry{{
			ID:         "loc_0123456789ab",
			SourcePath: filepath.Join(root, "missing.mkv"),
			Size:       8_000_000,
			Duration:   10,
			Width:      1920,
			Height:     1080,
		}},
	}

	got := ProbeExportSource(service, "loc_0123456789ab")
	if got.Width != 1920 || got.Height != 1080 || got.FPS != 0 || !got.HasAudio {
		t.Fatalf("fallback stream details = %#v", got)
	}
	if got.VideoKbps != 6240 {
		t.Fatalf("fallback video bitrate = %g Kbps, want 6240", got.VideoKbps)
	}
}

func TestParseExportSourceRates(t *testing.T) {
	if got := parseKbps("96000"); got != 96 {
		t.Fatalf("parseKbps = %g, want 96", got)
	}
	for _, value := range []string{"", "0", "-1", "NaN", "Inf", "unknown"} {
		if got := parseKbps(value); got != 0 {
			t.Errorf("parseKbps(%q) = %g, want 0", value, got)
		}
	}
	if got := parseFrameRate("24000/1001"); math.Abs(got-23.976023976) > 0.00001 {
		t.Fatalf("parseFrameRate = %g, want about 23.976", got)
	}
	if got := parseFrameRate("1/1001"); math.Abs(got-1.0/1001) > 1e-12 {
		t.Fatalf("parseFrameRate(1/1001) = %g, want %g", got, 1.0/1001)
	}
	for _, value := range []string{"", "0/1", "24/0", "NaN/1"} {
		if got := parseFrameRate(value); got != 0 {
			t.Errorf("parseFrameRate(%q) = %g, want 0", value, got)
		}
	}
}
