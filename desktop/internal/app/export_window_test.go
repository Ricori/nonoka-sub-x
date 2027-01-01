package app

import (
	"path/filepath"
	"testing"
)

func TestSelectVideoExport(t *testing.T) {
	for _, tc := range []struct {
		name          string
		aeg, burn     bool
		cover, erase  bool
		fileName      string
		wantName      string
		wantASS       string
		wantErase     bool
		wantRenderAeg bool
	}{
		{"Aeg with subtitles", true, true, false, false, "", "clip - 剪辑.mp4", "visible ASS", false, true},
		{"Aeg without subtitles", true, false, false, false, "", "clip - 剪辑 - 无字幕.mp4", "", false, false},
		{"Aeg ignores erase", true, true, true, true, "", "clip - 剪辑.mp4", "visible ASS", false, true},
		{"Aeg clean ignores erase", true, false, true, true, "", "clip - 剪辑 - 无字幕.mp4", "", false, false},
		{"NNK with erase", false, true, true, true, "", "clip - 剪辑.mp4", "no plates", true, false},
		{"NNK clean", false, false, false, false, "", "clip - 剪辑 - 无字幕.mp4", "", false, false},
		{"Custom file name overrides default", false, false, false, false, "  0101  ", "0101", "", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			draft := VideoExportDraft{DefaultName: "clip - 剪辑.mp4", Aeg: tc.aeg, HasCoverBoxes: tc.cover}
			got := selectVideoExport(draft, "visible ASS", "no plates", "plates", tc.burn, tc.erase, tc.fileName)
			if got.name != tc.wantName || got.ass != tc.wantASS || got.erase.Enabled != tc.wantErase || got.renderAeg != tc.wantRenderAeg {
				t.Fatalf("selection = %#v", got)
			}
			if tc.wantErase && got.erase.PlatesASS != "plates" {
				t.Fatalf("erase plates = %q", got.erase.PlatesASS)
			}
		})
	}
}

func TestResolveInitialExportDir(t *testing.T) {
	saved := t.TempDir()
	source := t.TempDir()
	missing := filepath.Join(t.TempDir(), "missing")

	if dir, custom := resolveInitialExportDir(saved, source); dir != saved || !custom {
		t.Fatalf("saved dir = (%q, %v), want (%q, true)", dir, custom, saved)
	}
	if dir, custom := resolveInitialExportDir(missing, source); dir != source || custom {
		t.Fatalf("missing saved dir = (%q, %v), want (%q, false)", dir, custom, source)
	}
	if dir, custom := resolveInitialExportDir("", source); dir != source || custom {
		t.Fatalf("empty saved dir = (%q, %v), want (%q, false)", dir, custom, source)
	}
}
