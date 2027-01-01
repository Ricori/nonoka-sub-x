package library

import (
	"context"
	"fmt"
	"image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/testsupport"
)

func TestEditorExportAudioArgs(t *testing.T) {
	mp4, mkv := exportContainers["mp4"], exportContainers["mkv"]
	aac192 := []string{"-c:a", "aac", "-b:a", "192k"}
	copyArgs := []string{"-c:a", "copy", "-copypriorss", "0"}
	tests := []struct {
		name      string
		option    string
		container exportContainer
		joined    bool
		want      []string
	}{
		{name: "copies source audio", option: "copy", container: mp4, want: copyArgs},
		{name: "copies source audio into mkv", option: "copy", container: mkv, want: copyArgs},
		{name: "encodes 320k AAC", option: "320k", container: mp4, want: []string{"-c:a", "aac", "-b:a", "320k"}},
		{name: "keeps existing 256k option", option: "256k", container: mkv, want: []string{"-c:a", "aac", "-b:a", "256k"}},
		{name: "defaults invalid input", option: "lossless", container: mp4, want: aac192},
		{name: "encodes flac into mkv", option: "flac", container: mkv, want: []string{"-c:a", "flac"}},
		{name: "keeps flac out of mp4", option: "flac", container: mp4, want: aac192},
		{name: "joined mp4 copy falls back to AAC", option: "copy", container: mp4, joined: true, want: aac192},
		{name: "joined mkv copy stays lossless", option: "copy", container: mkv, joined: true, want: []string{"-c:a", "flac"}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := editorExportAudioArgs(test.option, test.container, test.joined); !reflect.DeepEqual(got, test.want) {
				t.Fatalf("editorExportAudioArgs(%q) = %#v; want %#v", test.option, got, test.want)
			}
		})
	}
}

func TestExportContainerFor(t *testing.T) {
	if got := exportContainerFor("MKV"); got.muxer != "matroska" || got.ext != ".mkv" {
		t.Fatalf("mkv container = %#v", got)
	}
	if got := exportContainerFor("avi"); got.name != "mp4" {
		t.Fatalf("unknown container = %#v; want mp4", got)
	}
}

func TestExportFileName(t *testing.T) {
	mkv := exportContainers["mkv"]
	for input, want := range map[string]string{
		"clip - 字幕.mp4": "clip - 字幕.mkv",
		"clip - 字幕.MKV": "clip - 字幕.mkv",
		"clip - 字幕":     "clip - 字幕.mkv",
		"ep.01":         "ep.01.mkv",
	} {
		if got := exportFileName(input, mkv); got != want {
			t.Fatalf("exportFileName(%q) = %q; want %q", input, got, want)
		}
	}
}

func TestBuildEditorExportArgsSinglePieceMKV(t *testing.T) {
	args := strings.Join(buildEditorExportArgs(editorExportJob{
		video: "cache.mp4", audio: "source.mkv", pieces: []Range{{T0: 10, T1: 25}},
		filter: "subtitles=subtitle.ass", crf: 21, preset: "medium",
		audioArgs: editorExportAudioArgs("copy", exportContainers["mkv"], false), container: exportContainers["mkv"], output: "out.mkv.part.mkv",
	}), " ")
	for _, part := range []string{
		"-ss 10.000 -t 15.000 -i cache.mp4 -ss 10.000 -t 15.000 -i source.mkv",
		"-vf subtitles=subtitle.ass -map 0:V:0 -map 1:a?",
		"-sn -dn -c:v libx264",
		"-c:a copy -copypriorss 0 -f matroska -progress pipe:1 -nostats out.mkv.part.mkv",
	} {
		if !strings.Contains(args, part) {
			t.Fatalf("args missing %q:\n%s", part, args)
		}
	}
}

func TestBuildEditorExportArgsSameSourceMP4(t *testing.T) {
	args := strings.Join(buildEditorExportArgs(editorExportJob{
		video: "source.mp4", audio: "source.mp4", pieces: []Range{{T0: 0, T1: 5}},
		filter: "subtitles=subtitle.ass", crf: 21, preset: "medium",
		audioArgs: []string{"-c:a", "aac", "-b:a", "192k"}, container: exportContainers["mp4"], output: "out.part.mp4",
	}), " ")
	if strings.Count(args, " -i ") != 1 || !strings.Contains(args, "-map 0:V:0 -map 0:a:0?") || !strings.Contains(args, "-f mp4") {
		t.Fatalf("args = %s", args)
	}
}

func TestBuildEditorExportArgsJoinedPieces(t *testing.T) {
	args := strings.Join(buildEditorExportArgs(editorExportJob{
		video: "cache.mp4", audio: "source.mkv", pieces: []Range{{T0: 10, T1: 12}, {T0: 15, T1: 20}},
		hasAudio: true, filter: "subtitles=subtitle.ass", crf: 21, preset: "medium",
		audioArgs: []string{"-c:a", "flac"}, container: exportContainers["mkv"], output: "out.part.mkv",
	}), " ")
	if !strings.Contains(args, "-ss 10.000 -t 10.000 -i source.mkv -/filter_complex graph.txt -map [vo] -map [ac] -sn") ||
		strings.Contains(args, "-vf") {
		t.Fatalf("args = %s", args)
	}
}

func TestExportAudioSourcePrefersOriginal(t *testing.T) {
	directory := t.TempDir()
	original := filepath.Join(directory, "source.mkv")
	cache := filepath.Join(directory, "cache.mp4")
	for _, path := range []string{original, cache} {
		if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if got := exportAudioSource(Entry{SourcePath: original}, cache); got != original {
		t.Fatalf("audio source = %q; want original", got)
	}
	if got := exportAudioSource(Entry{SourcePath: original}, original); got != original {
		t.Fatalf("audio source = %q; want original", got)
	}
	if got := exportAudioSource(Entry{SourcePath: filepath.Join(directory, "gone.mkv")}, cache); got != cache {
		t.Fatalf("audio source = %q; want cache when the original is gone", got)
	}
}

func TestParseExportProgress(t *testing.T) {
	done, ok := parseExportProgress("out_time_us=12500000", 20)
	if !ok || done != 12.5 {
		t.Fatalf("progress = %v, %v; want 12.5, true", done, ok)
	}
	done, ok = parseExportProgress("out_time_us=25000000", 20)
	if !ok || done != 20 {
		t.Fatalf("clamped progress = %v, %v; want 20, true", done, ok)
	}
}

func TestParseExportProgressRejectsOtherOutput(t *testing.T) {
	for _, line := range []string{"frame=12", "out_time_us=invalid", "out_time_us=-1"} {
		if _, ok := parseExportProgress(line, 20); ok {
			t.Fatalf("accepted invalid progress line %q", line)
		}
	}
}

func TestCancelExport(t *testing.T) {
	service := &Service{
		exportCancels: make(map[string]context.CancelFunc),
	}
	cancelled := false
	id := "loc_0123456789ab"
	service.exportCancels[id] = func() { cancelled = true }

	if err := service.CancelExport("invalid"); err == nil {
		t.Fatal("expected error for invalid id")
	}
	if err := service.CancelExport(id); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !cancelled {
		t.Fatal("expected cancel func to be called")
	}
}

func TestBuildEditorExportArgsWithPreTrimmedCleanedVideo(t *testing.T) {
	args := buildEditorExportArgs(editorExportJob{
		video:           "cleaned.mp4",
		audio:           "original.mp4",
		pieces:          []Range{{T0: 10, T1: 25}},
		videoPreTrimmed: true,
		videoSpanStart:  10,
		filter:          "subtitles=subtitle.ass",
		crf:             21,
		preset:          "medium",
		audioArgs:       []string{"-c:a", "copy", "-copypriorss", "0"},
		container:       exportContainers["mp4"],
		output:          "out.mp4.part.mp4",
	})
	joined := strings.Join(args, " ")
	if strings.Contains(joined, "-ss 10.000 -t 15.000 -i cleaned.mp4") {
		t.Fatalf("pre-trimmed cleaned video must not seek by span start: %s", joined)
	}
	if !strings.Contains(joined, "-t 15.000 -i cleaned.mp4 -ss 10.000 -t 15.000 -i original.mp4") {
		t.Fatalf("unexpected pre-trimmed export args: %s", joined)
	}
}

func TestPlanAegFrameSamplesUsesIndexedVFRTimesAcrossPieces(t *testing.T) {
	samples, err := planAegFrameSamples(
		[]float64{0, 0.04, 0.08, 0.15, 0.20, 0.25, 0.30},
		[]Range{{T0: 0.03, T1: 0.15}, {T0: 0.25, T1: 0.30}},
	)
	if err != nil {
		t.Fatal(err)
	}
	want := []aegFrameSample{
		{frameIndex: 0, seconds: 0, duration: 0.01},
		{frameIndex: 1, seconds: 0.01, duration: 0.04},
		{frameIndex: 2, seconds: 0.05, duration: 0.07},
		{frameIndex: 5, seconds: 0.12, duration: 0.05},
	}
	if len(samples) != len(want) {
		t.Fatalf("Aeg frame samples = %#v; want %#v", samples, want)
	}
	for index, sample := range samples {
		if sample.frameIndex != want[index].frameIndex || math.Abs(sample.seconds-want[index].seconds) > 1e-9 ||
			math.Abs(sample.duration-want[index].duration) > 1e-9 {
			t.Fatalf("Aeg frame sample %d = %#v; want %#v", index, sample, want[index])
		}
	}
}

func TestBuildAegEditorExportArgsUsesCompositedFramesAndJoinedAudio(t *testing.T) {
	args := strings.Join(buildAegEditorExportArgs(aegEditorExportJob{
		manifest: "frames.ffconcat", audio: "source.mkv",
		pieces: []Range{{T0: 10, T1: 12}, {T0: 15, T1: 17}}, hasAudio: true,
		scaleH: 720, crf: 21, preset: "medium", encoder: softwareExportEncoder,
		audioArgs: []string{"-c:a", "aac", "-b:a", "192k"}, container: exportContainers["mp4"],
		output: "out.part.mp4", duration: 4,
	}), " ")
	for _, part := range []string{
		"-f concat -safe 0 -i frames.ffconcat -i source.mkv -/filter_complex audio_graph.txt",
		"-vf scale=-2:720,setsar=1 -fps_mode vfr -map 0:v:0 -map [ac]",
		"-sn -dn -c:v libx264 -pix_fmt yuv420p -preset medium -crf 21 -c:a aac -b:a 192k",
		"-t 4.000000 -f mp4 -progress pipe:1 -nostats out.part.mp4",
	} {
		if !strings.Contains(args, part) {
			t.Fatalf("Aeg export args missing %q:\n%s", part, args)
		}
	}
	if strings.Contains(args, "subtitles=") {
		t.Fatalf("Aeg export must not use FFmpeg's subtitle filter: %s", args)
	}
}

func TestWriteBGRXPNGPreservesCompositedPixelChannels(t *testing.T) {
	path := filepath.Join(t.TempDir(), "frame.png")
	if err := writeBGRXPNG(path, 1, 1, []byte{3, 2, 1, 0}); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	frame, err := png.Decode(file)
	if err != nil {
		t.Fatal(err)
	}
	r, g, b, a := frame.At(0, 0).RGBA()
	if r != 1*257 || g != 2*257 || b != 3*257 || a != 65535 {
		t.Fatalf("decoded RGBA16 = %d,%d,%d,%d; want 257,514,771,65535", r, g, b, a)
	}
}

type fakeInpaintEngine struct {
	cancelledID string
	startedReq  map[string]any
}

func (f *fakeInpaintEngine) StartTask(req map[string]any) (map[string]any, error) {
	f.startedReq = req
	return map[string]any{"task_id": "inpaint-1", "state": "running"}, nil
}

func (f *fakeInpaintEngine) TaskStatus(string) (map[string]any, error) {
	return map[string]any{"task_id": "inpaint-1", "state": "running"}, nil
}

func (f *fakeInpaintEngine) CancelTask(taskID string) (map[string]any, error) {
	f.cancelledID = taskID
	return map[string]any{"task_id": taskID, "state": "cancelled"}, nil
}

func TestRunEraseIntermediateCancelsTask(t *testing.T) {
	prev := inpaintPollInterval
	inpaintPollInterval = time.Millisecond
	t.Cleanup(func() { inpaintPollInterval = prev })

	engine := &fakeInpaintEngine{}
	service := &Service{inpaintEngine: engine}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(15 * time.Millisecond)
		cancel()
	}()
	_, err := service.runEraseIntermediate(
		ctx, t.TempDir(), Entry{ID: "loc_0123456789ab", Title: "demo.mp4", Duration: 30},
		"demo.mp4", 5, 15, EraseOptions{Enabled: true, PlatesASS: "[Events]\n"}, "export", "exp_1", "out.mp4",
	)
	if err == nil || !strings.Contains(err.Error(), "已取消") {
		t.Fatalf("expected cancellation error, got %v", err)
	}
	if engine.cancelledID != "inpaint-1" {
		t.Fatalf("expected provider CancelTask(inpaint-1), got %q", engine.cancelledID)
	}
	if engine.startedReq["target"] != "screen-text-inpaint" {
		t.Fatalf("unexpected target: %v", engine.startedReq["target"])
	}
}

func TestAegPNGExportPreservesPresentationTimes(t *testing.T) {
	dir := t.TempDir()
	testsupport.UseMediaTools(t, dir)
	if err := os.Mkdir(filepath.Join(dir, "frames"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := writeBGRXPNG(filepath.Join(dir, "frames", "sample.png"), 64, 64, make([]byte, 64*64*4)); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		ms   []int
	}{
		{"60fps", []int{0, 16, 33, 50, 66, 83, 100}},
		{"25fps", []int{0, 40, 80, 120, 160}},
		{"single", []int{0, 120}},
		{"vfr", []int{0, 10, 50, 120, 170, 200}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var manifest strings.Builder
			manifest.WriteString("ffconcat version 1.0\n")
			for i, ms := range tc.ms {
				if err := writeAegFrameFile(&manifest, "sample.png"); err != nil {
					t.Fatal(err)
				}
				if i+1 < len(tc.ms) {
					fmt.Fprintf(&manifest, "duration %s\n", formatConcatDuration(float64(tc.ms[i+1]-ms)/1000))
				}
			}
			if err := os.WriteFile(filepath.Join(dir, "frames.ffconcat"), []byte(manifest.String()), 0600); err != nil {
				t.Fatal(err)
			}
			n := len(tc.ms) - 1
			args := buildAegEditorExportArgs(aegEditorExportJob{
				manifest: "frames.ffconcat", output: "output.mp4", preset: "fast", crf: 18,
				container: exportContainers["mp4"], duration: float64(tc.ms[n]) / 1000,
			})
			cmd := exec.Command("ffmpeg", args...)
			cmd.Dir = dir
			if output, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%v: %s", err, output)
			}
			probe := exec.Command("ffprobe", "-v", "error", "-select_streams", "v",
				"-show_entries", "frame=pts_time:stream=duration", "-of", "default=noprint_wrappers=1:nokey=1", "output.mp4")
			probe.Dir = dir
			output, err := probe.Output()
			if err != nil {
				t.Fatal(err)
			}
			values := strings.Fields(string(output))
			if len(values) != len(tc.ms) {
				t.Fatalf("expected frame PTS and duration %v ms, got %s", tc.ms, output)
			}
			for i, ms := range tc.ms {
				seconds, err := strconv.ParseFloat(values[i], 64)
				if err != nil || math.Abs(seconds*1000-float64(ms)) > 0.5 {
					t.Fatalf("expected %v ms, got %s", tc.ms, output)
				}
			}
		})
	}
}

func TestSafeVideoExportName(t *testing.T) {
	mp4, mkv := exportContainers["mp4"], exportContainers["mkv"]
	if got := safeVideoExportName("0101", "clip.mp4", mp4); got != "0101.mp4" {
		t.Fatalf("got %q, want 0101.mp4", got)
	}
	if got := safeVideoExportName("clip - 字幕.mp4", "clip.mp4", mkv); got != "clip - 字幕.mkv" {
		t.Fatalf("got %q, want clip - 字幕.mkv", got)
	}
	if got := safeVideoExportName("2026/01:02*?", "clip.mp4", mp4); got != "2026_01_02__.mp4" {
		t.Fatalf("got %q, want 2026_01_02__.mp4", got)
	}
	if got := safeVideoExportName("CON", "clip.mp4", mp4); got != "_CON.mp4" {
		t.Fatalf("got %q, want _CON.mp4", got)
	}
	if got := safeVideoExportName("  ", "episode.mkv", mp4); got != "episode - 字幕.mp4" {
		t.Fatalf("got %q, want episode - 字幕.mp4", got)
	}
}

func TestNextAvailableExportPath(t *testing.T) {
	dir := t.TempDir()
	first, err := nextAvailableExportPath(dir, "0101.mp4")
	if err != nil || first != filepath.Join(dir, "0101.mp4") {
		t.Fatalf("first = %q, %v", first, err)
	}
	if err := os.WriteFile(first, []byte("existing"), 0o600); err != nil {
		t.Fatal(err)
	}
	second, err := nextAvailableExportPath(dir, "0101.mp4")
	if err != nil || second != filepath.Join(dir, "0101 (2).mp4") {
		t.Fatalf("second = %q, %v", second, err)
	}
	// Protected source path is skipped even when the file does not exist yet on disk.
	protected := filepath.Join(dir, "0101 (2).mp4")
	third, err := nextAvailableExportPath(dir, "0101.mp4", protected)
	if err != nil || third != filepath.Join(dir, "0101 (3).mp4") {
		t.Fatalf("third = %q, %v", third, err)
	}
}
