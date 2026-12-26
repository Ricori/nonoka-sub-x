package library

import (
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestVideoEditPersistsWithMediaAndCanReset(t *testing.T) {
	root := t.TempDir()
	id := "loc_0123456789ab"
	service := &Service{indexPath: filepath.Join(root, "library.json"), entries: []Entry{{ID: id, Duration: 10}}}
	ok, err := service.SetVideoEdit(id, VideoEdit{Pieces: []Range{{T0: 0, T1: 2}, {T0: 3, T1: 5}}})
	if err != nil || !ok {
		t.Fatalf("SetVideoEdit() = %v, %v", ok, err)
	}
	reopened := &Service{indexPath: service.indexPath}
	if err := reopened.load(); err != nil {
		t.Fatal(err)
	}
	got := reopened.GetVideoEdit(id)
	want := VideoEdit{Pieces: []Range{{T0: 0, T1: 2}, {T0: 3, T1: 5}}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("GetVideoEdit() = %#v; want %#v", got, want)
	}
	if _, err := reopened.SetVideoEdit(id, VideoEdit{}); err != nil {
		t.Fatal(err)
	}
	reset := reopened.GetVideoEdit(id)
	if len(reset.Pieces) != 0 {
		t.Fatalf("reset video edit = %#v", reset)
	}
}

func TestNormalizePiecesMergesAndClamps(t *testing.T) {
	got := normalizePieces([]Range{
		{T0: 30, T1: 40},
		{T0: -5, T1: 10},
		{T0: 10.02, T1: 12}, // gap under minPieceSeconds snaps shut, split kept
		{T0: 11, T1: 11.03}, // sliver dropped
		{T0: 38, T1: 100},   // overlap merges, end clamps
		{T0: 60, T1: 50},    // inverted dropped
	}, 45)
	want := []Range{{T0: 0, T1: 10}, {T0: 10, T1: 12}, {T0: 30, T1: 45}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("pieces = %#v", got)
	}
	if joined := joinPieces(got); !reflect.DeepEqual(joined, []Range{{T0: 0, T1: 12}, {T0: 30, T1: 45}}) {
		t.Fatalf("joined = %#v", joined)
	}
}

func TestPiecesFilterGraph(t *testing.T) {
	pieces := []Range{{T0: 10, T1: 12}, {T0: 15, T1: 20}}
	graph := piecesFilterGraph(pieces, 10, 10, 0, true, "30000/1001", "subtitles=subtitle.ass")
	for _, part := range []string{
		"[0:v]select='if(lt(t,2.000),gte(t,0.000)*lt(t,2.000),gte(t,5.000)*lt(t,10.000))',",
		"setpts='(if(lt(T,2.000),T-0.000,T-3.000))/TB',fps=30000/1001,trim=end=7.000,subtitles=subtitle.ass[vo];",
		"[0:a]atrim=start=5.000:end=10.000,asetpts=PTS-STARTPTS,apad=whole_dur=5.000,afade=t=in:d=0.010,afade=t=out:st=4.990:d=0.010[a1];",
		"[a0][a1]concat=n=2:v=0:a=1[ac]",
	} {
		if !strings.Contains(graph, part) {
			t.Fatalf("graph missing %q:\n%s", part, graph)
		}
	}
	// Separate video and audio offsets (e.g. cleaned intermediate video starting at 10s, audio at 0s)
	split := piecesFilterGraph(pieces, 10, 0, 1, true, "", "subtitles=subtitle.ass")
	for _, part := range []string{
		"gte(t,5.000)*lt(t,10.000)",
		"/TB',subtitles=subtitle.ass[vo]",
		"[1:a]atrim=start=10.000:end=12.000,asetpts=PTS-STARTPTS",
		"[1:a]atrim=start=15.000:end=20.000,asetpts=PTS-STARTPTS",
	} {
		if !strings.Contains(split, part) {
			t.Fatalf("split offset graph missing %q:\n%s", part, split)
		}
	}
	// No subtitles, no scaling, no sound
	silent := piecesFilterGraph([]Range{{T0: 0, T1: 1}, {T0: 2, T1: 3}}, 0, 0, 0, false, "", "")
	if strings.Contains(silent, "atrim") || !strings.HasSuffix(silent, "/TB'[vo]") {
		t.Fatalf("silent graph = %s", silent)
	}
}

func TestConstantFrameRate(t *testing.T) {
	for _, test := range []struct{ nominal, average, want string }{
		{"30000/1001", "30000/1001", "30000/1001"},
		{"60/1", "3598/60", "60/1"},
		{"60/1", "41/1", ""},
		{"90000/1", "0/0", ""},
		{"0/0", "0/0", ""},
	} {
		if got := constantFrameRate(test.nominal, test.average); got != test.want {
			t.Fatalf("constantFrameRate(%q, %q) = %q; want %q", test.nominal, test.average, got, test.want)
		}
	}
}

func TestFilmstripArgsPicksSamplingMode(t *testing.T) {
	dense := strings.Join(filmstripArgs("in.mp4", "out.jpg", 10, 8, 100, 8, false), " ")
	if !strings.Contains(dense, "-ss 10.500 -t 8.000 -i in.mp4") || !strings.Contains(dense, "fps=1/1.000,scale=-2:54,setsar=1,tile=8x1") {
		t.Fatalf("dense args = %s", dense)
	}
	// A dense range that overruns the media seeks per frame and pulls the tail back in.
	tail := strings.Join(filmstripArgs("in.mp4", "out.jpg", 96, 8, 100, 8, false), " ")
	if strings.Contains(tail, "fps=") || !strings.Contains(tail, "-ss 99.900 -i in.mp4") {
		t.Fatalf("tail args = %s", tail)
	}
	sparse := strings.Join(filmstripArgs("in.mp4", "out.jpg", 90, 20, 100, 2, false), " ")
	// The second slot's middle (105s) lies past the media end and is pulled back.
	if !strings.Contains(sparse, "-ss 95.000 -i in.mp4 -ss 99.900 -i in.mp4") || !strings.Contains(sparse, "[f0][f1]hstack=inputs=2") {
		t.Fatalf("sparse args = %s", sparse)
	}
}

func TestFilmstripArgsKeyframesSeekPerFrame(t *testing.T) {
	// Even a dense range seeks per frame and decodes only keyframes.
	args := strings.Join(filmstripArgs("in.mp4", "out.jpg", 10, 2, 100, 2, true), " ")
	if strings.Contains(args, "fps=") ||
		!strings.Contains(args, "-threads 2 -skip_frame nokey -noaccurate_seek -ss 10.500 -i in.mp4") ||
		!strings.Contains(args, "[1:v]setpts=0,trim=end_frame=1,scale=-2:54,setsar=1[f1];") {
		t.Fatalf("keyframe args = %s", args)
	}
}
