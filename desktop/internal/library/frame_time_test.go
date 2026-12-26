package library

import (
	"context"
	"errors"
	"math"
	"sync"
	"sync/atomic"
	"testing"
)

func TestParseVideoFrameTimestampsKeepsEveryVFRFrameInDisplayOrder(t *testing.T) {
	output := []byte(`{"frames":[{"best_effort_timestamp_time":"2.000000"},{"best_effort_timestamp_time":"2.040000"},{"best_effort_timestamp_time":"2.120000"}]}`)

	got, err := parseVideoFrameTimestamps(output)
	if err != nil {
		t.Fatal(err)
	}
	want := []float64{0, 0.04, 0.12}
	if len(got) != len(want) {
		t.Fatalf("got %d frame timestamps, want %d: %v", len(got), len(want), got)
	}
	for index := range want {
		if math.Abs(got[index]-want[index]) > 1e-9 {
			t.Fatalf("frame %d timestamp = %f, want %f", index, got[index], want[index])
		}
	}
}

func TestParseVideoFrameTimestampsUsesPacketPTSWhenBestEffortIsMissing(t *testing.T) {
	output := []byte(`{"frames":[{"pkt_pts_time":"2.000000"},{"best_effort_timestamp_time":"2.040000","pkt_pts_time":"2.039000"}]}`)

	got, err := parseVideoFrameTimestamps(output)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || math.Abs(got[0]) > 1e-9 || math.Abs(got[1]-0.04) > 1e-9 {
		t.Fatalf("frame timestamps = %v, want [0 0.04]", got)
	}
}

func TestParseVideoFrameTimestampsRejectsMissingOrOutOfOrderTimestamps(t *testing.T) {
	for _, output := range [][]byte{
		[]byte(`{"frames":[{}]}`),
		[]byte(`{"frames":[{"best_effort_timestamp_time":"0.040000"},{"best_effort_timestamp_time":"0.000000"}]}`),
	} {
		if _, err := parseVideoFrameTimestamps(output); err == nil {
			t.Fatalf("parseVideoFrameTimestamps(%s) unexpectedly succeeded", output)
		}
	}
}

func TestParseVideoFrameInfoPlacesKeyframeMarkersAtAegStartTimes(t *testing.T) {
	output := []byte(`{"frames":[{"best_effort_timestamp_time":"10.000000","key_frame":1},{"best_effort_timestamp_time":"10.041000","key_frame":0},{"best_effort_timestamp_time":"10.081000","key_frame":1},{"best_effort_timestamp_time":"10.121000","key_frame":1}]}`)

	timings, err := parseVideoFrameInfo(output)
	if err != nil {
		t.Fatal(err)
	}
	if want := []float64{0, .041, .081, .121}; !equalFloatSlicesWithin(timings.frameTimes, want, 1e-9) {
		t.Fatalf("frame timestamps = %v, want %v", timings.frameTimes, want)
	}
	if want := []float64{.061, .101}; !equalFloatSlicesWithin(timings.audioKeyframeMarkers, want, 1e-9) {
		t.Fatalf("Aeg keyframe marker times = %v, want %v", timings.audioKeyframeMarkers, want)
	}
}

func TestParseVideoFrameInfoPreservesKeyframeFrameTimesIncludingFirstFrame(t *testing.T) {
	output := []byte(`{"frames":[{"best_effort_timestamp_time":"2.000000","key_frame":1},{"best_effort_timestamp_time":"2.040000","key_frame":0},{"best_effort_timestamp_time":"2.120000","key_frame":1}]}`)

	timings, err := parseVideoFrameInfo(output)
	if err != nil {
		t.Fatal(err)
	}
	if want := []float64{0, .04, .12}; !equalFloatSlicesWithin(timings.frameTimes, want, 1e-9) {
		t.Fatalf("VFR frame timestamps = %v, want %v", timings.frameTimes, want)
	}
	if want := []float64{0, .12}; !equalFloatSlicesWithin(timings.keyframeFrameTimes, want, 1e-9) {
		t.Fatalf("exact keyframe frame times = %v, want %v", timings.keyframeFrameTimes, want)
	}
}

func TestParseVideoFrameInfoTruncatesSourcePTSBeforeNormalizingAegStartTimes(t *testing.T) {
	output := []byte(`{"frames":[{"best_effort_timestamp_time":"0.000000","key_frame":1},{"best_effort_timestamp_time":"0.083333","key_frame":1},{"best_effort_timestamp_time":"0.166667","key_frame":0},{"best_effort_timestamp_time":"0.916667","key_frame":0},{"best_effort_timestamp_time":"1.000000","key_frame":1}]}`)

	timings, err := parseVideoFrameInfo(output)
	if err != nil {
		t.Fatal(err)
	}
	if want := []float64{0, .083, .166, .916, 1}; !equalFloatSlicesWithin(timings.frameTimes, want, 1e-9) {
		t.Fatalf("truncated normalized frame times = %v, want %v", timings.frameTimes, want)
	}
	if want := []float64{.042, .958}; !equalFloatSlicesWithin(timings.audioKeyframeMarkers, want, 1e-9) {
		t.Fatalf("Aeg START marker times = %v, want %v", timings.audioKeyframeMarkers, want)
	}
}

func TestVideoFrameDataCoalescesConcurrentSourceScans(t *testing.T) {
	service := &Service{}
	started := make(chan struct{})
	release := make(chan struct{})
	var loads atomic.Int32
	load := func(context.Context, func(string, int64)) (videoFrameTimings, error) {
		if loads.Add(1) == 1 {
			close(started)
		}
		<-release
		return videoFrameTimings{
			frameTimes: []float64{0, .04, .12}, audioKeyframeMarkers: []float64{.02},
			keyframeFrameTimes: []float64{0, .12},
		}, nil
	}

	const callers = 8
	results := make(chan error, callers)
	var ready sync.WaitGroup
	ready.Add(callers)
	for caller := 0; caller < callers; caller++ {
		id := string(rune('a' + caller))
		go func() {
			ready.Done()
			timings, err := service.videoFrameData(id, "same-source-version", load)
			matches := equalFloatSlicesWithin(timings.frameTimes, []float64{0, .04, .12}, 1e-9) &&
				equalFloatSlicesWithin(timings.audioKeyframeMarkers, []float64{.02}, 1e-9) &&
				equalFloatSlicesWithin(timings.keyframeFrameTimes, []float64{0, .12}, 1e-9)
			if err == nil && !matches {
				err = errors.New("shared frame index bundle differs")
			}
			results <- err
		}()
	}
	ready.Wait()
	<-started
	close(release)
	for caller := 0; caller < callers; caller++ {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	if got := loads.Load(); got != 1 {
		t.Fatalf("source scans = %d, want one shared ffprobe scan", got)
	}
}

func equalFloatSlicesWithin(got, want []float64, epsilon float64) bool {
	if len(got) != len(want) {
		return false
	}
	for index := range want {
		if math.Abs(got[index]-want[index]) > epsilon {
			return false
		}
	}
	return true
}
