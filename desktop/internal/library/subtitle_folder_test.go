package library

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSaveSubtitleToFolderNeverReplacesAFile(t *testing.T) {
	folder := t.TempDir()
	service := &Service{}
	first, err := service.SaveSubtitleToFolder(folder, `Ep 1: "A/B".ass`, "first")
	if err != nil {
		t.Fatal(err)
	}
	second, err := service.SaveSubtitleToFolder(folder, `Ep 1: "A/B".ass`, "second")
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(first) != "Ep 1_ _A_B_.ass" || filepath.Base(second) != "Ep 1_ _A_B_ (2).ass" {
		t.Fatalf("paths = %s, %s", first, second)
	}
	if data, err := os.ReadFile(first); err != nil || string(data) != "first" {
		t.Fatalf("the first file changed: %q, %v", data, err)
	}
}

func TestSaveSubtitleToFolderRefusesBadInput(t *testing.T) {
	folder := t.TempDir()
	service := &Service{}
	for _, call := range [][3]string{
		{folder, "a.exe", "x"},
		{folder, "a.srt", " \n"},
		{filepath.Join(folder, "gone"), "a.srt", "x"},
		{"relative", "a.srt", "x"},
	} {
		if path, err := service.SaveSubtitleToFolder(call[0], call[1], call[2]); err == nil {
			t.Fatalf("%v was written to %s", call, path)
		}
	}
}

func TestSaveSubtitleBesideMediaUsesEachVideosFolder(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	service := &Service{entries: []Entry{
		{ID: "loc_000000000001", SourcePath: filepath.Join(first, "a.mp4")},
		{ID: "loc_000000000002", SourcePath: filepath.Join(t.TempDir(), "erased.mp4"), ErasedFrom: filepath.Join(second, "b.mp4")},
		{ID: "loc_000000000003", SourcePath: filepath.Join(first, "gone", "c.mp4")},
	}}
	for id, folder := range map[string]string{"loc_000000000001": first, "loc_000000000002": second} {
		path, err := service.SaveSubtitleBesideMedia(id, "x.srt", "text")
		if err != nil || path != filepath.Join(folder, "x.srt") {
			t.Fatalf("%s saved to %q, %v; want folder %q", id, path, err, folder)
		}
	}
	if path, err := service.SaveSubtitleBesideMedia("loc_000000000003", "x.srt", "text"); err == nil {
		t.Fatalf("a video whose folder is gone was written to %q", path)
	}
}

func TestSafeSubtitleName(t *testing.T) {
	cases := map[string]string{
		`【歌枠】a/b:c?.srt`: "【歌枠】a_b_c_.srt",
		`a<b>"c"|d*.SRT`: "a_b__c__d_.srt",
		"trailing. .srt": "trailing.srt",
		"CON.srt":        "_CON.srt",
		"com3.srt":       "_com3.srt",
		"console.srt":    "console.srt",
		".ass":           "subtitle.ass",
		"???.srt":        "___.srt",
	}
	for input, want := range cases {
		if got := safeSubtitleName(input); got != want {
			t.Errorf("safeSubtitleName(%q) = %q, want %q", input, got, want)
		}
	}
}
