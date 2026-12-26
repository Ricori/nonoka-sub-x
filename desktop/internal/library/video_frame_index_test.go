package library

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

type fakeVideoFrameIndexer struct {
	mu      sync.Mutex
	calls   int
	timings videoFrameTimings
	started chan struct{}
	block   bool
	once    sync.Once
	mutate  string
}

func TestVideoFrameIndexDataEncodesEmptyKeyframeListsAsArrays(t *testing.T) {
	data := (videoFrameTimings{frameTimes: []float64{0}}).publicData()
	encoded, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"frameTimes":[0],"audioKeyframeMarkers":[],"keyframeFrameTimes":[]}`
	if string(encoded) != want {
		t.Fatalf("frame index JSON = %s, want %s", encoded, want)
	}
}

func (indexer *fakeVideoFrameIndexer) Index(ctx context.Context, _ string,
	reportProgress func(string, int64)) (videoFrameTimings, error) {
	indexer.mu.Lock()
	indexer.calls++
	block, started, mutate := indexer.block, indexer.started, indexer.mutate
	timings := cloneVideoFrameTimings(indexer.timings)
	indexer.mu.Unlock()
	if started != nil {
		indexer.once.Do(func() { close(started) })
	}
	if block {
		<-ctx.Done()
		return videoFrameTimings{}, ctx.Err()
	}
	if mutate != "" {
		if err := os.WriteFile(mutate, []byte("changed while indexing"), 0o600); err != nil {
			return videoFrameTimings{}, err
		}
	}
	reportProgress("packets", 2)
	return timings, nil
}

func newFrameIndexTestService(t *testing.T) (*Service, string, Entry) {
	t.Helper()
	root := t.TempDir()
	source := filepath.Join(root, "source.mp4")
	if err := os.WriteFile(source, []byte("source video"), 0o600); err != nil {
		t.Fatal(err)
	}
	tools := fixtureTools{metadata: Metadata{Duration: 4, HasVideo: true, HasAudio: true}}
	data := filepath.Join(root, "Nonoka X")
	service, err := newServiceWithTools(data, tools, tools)
	if err != nil {
		t.Fatal(err)
	}
	entry := service.Import([]string{source}).Added[0]
	return service, data, entry
}

func TestVideoFrameIndexPersistsAcrossServiceRestart(t *testing.T) {
	service, data, entry := newFrameIndexTestService(t)
	indexer := &fakeVideoFrameIndexer{timings: videoFrameTimings{
		frameTimes: []float64{0, .04, .12}, audioKeyframeMarkers: []float64{.08}, keyframeFrameTimes: []float64{0, .12},
	}}
	service.frameIndexer = indexer
	index, err := service.VideoFrameIndex(entry.ID)
	if err != nil || !equalFloatSlicesWithin(index.FrameTimes, []float64{0, .04, .12}, 1e-9) ||
		!equalFloatSlicesWithin(index.AudioKeyframeMarkers, []float64{.08}, 1e-9) ||
		!equalFloatSlicesWithin(index.KeyframeFrameTimes, []float64{0, .12}, 1e-9) {
		t.Fatalf("cold frame index bundle = %#v, %v", index, err)
	}
	indexFiles, err := filepath.Glob(filepath.Join(service.frameIndexDirectory(), entry.ID, "*.json"))
	if err != nil || len(indexFiles) != 1 {
		t.Fatalf("persisted frame indexes = %v, %v", indexFiles, err)
	}
	if got := service.CacheStatus().Files; got != 0 {
		t.Fatalf("Aeg frame index changed shared media cache file count: %d", got)
	}

	reopened, err := newService(data, commandMediaTools{})
	if err != nil {
		t.Fatal(err)
	}
	reopenedIndex := &fakeVideoFrameIndexer{timings: videoFrameTimings{frameTimes: []float64{9}}}
	reopened.frameIndexer = reopenedIndex
	index, err = reopened.VideoFrameIndex(entry.ID)
	if err != nil || !equalFloatSlicesWithin(index.FrameTimes, []float64{0, .04, .12}, 1e-9) ||
		!equalFloatSlicesWithin(index.AudioKeyframeMarkers, []float64{.08}, 1e-9) ||
		!equalFloatSlicesWithin(index.KeyframeFrameTimes, []float64{0, .12}, 1e-9) {
		t.Fatalf("reopened frame index bundle = %#v, %v", index, err)
	}
	keyframes, err := reopened.VideoKeyframes(entry.ID)
	if err != nil || !equalFloatSlicesWithin(keyframes, []float64{.08}, 1e-9) {
		t.Fatalf("reopened keyframe markers = %v, %v", keyframes, err)
	}
	if reopenedIndex.calls != 0 {
		t.Fatalf("reopened index scans = %d, want no scan on persistent cache hit", reopenedIndex.calls)
	}
}

func TestVideoFrameIndexInvalidatesSamePathAfterSourceChanges(t *testing.T) {
	service, _, entry := newFrameIndexTestService(t)
	indexer := &fakeVideoFrameIndexer{timings: videoFrameTimings{frameTimes: []float64{0, .04}}}
	service.frameIndexer = indexer
	if _, err := service.VideoFrameTimes(entry.ID); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entry.SourcePath, []byte("same path but changed size"), 0o600); err != nil {
		t.Fatal(err)
	}
	indexer.timings = videoFrameTimings{frameTimes: []float64{0, .05}}
	frames, err := service.VideoFrameTimes(entry.ID)
	if err != nil || !equalFloatSlicesWithin(frames, []float64{0, .05}, 1e-9) {
		t.Fatalf("changed source frame index = %v, %v", frames, err)
	}
	if indexer.calls != 2 {
		t.Fatalf("source scans = %d, want one scan per source version", indexer.calls)
	}
}

func TestVideoFrameIndexDoesNotPublishWhenSourceChangesDuringScan(t *testing.T) {
	service, _, entry := newFrameIndexTestService(t)
	indexer := &fakeVideoFrameIndexer{
		timings: videoFrameTimings{frameTimes: []float64{0, .04}}, mutate: entry.SourcePath,
	}
	service.frameIndexer = indexer
	if _, err := service.VideoFrameTimes(entry.ID); err == nil || err.Error() != "视频来源在读取过程中发生变化" {
		t.Fatalf("index result after source change = %v", err)
	}
	if got := service.CacheStatus().Files; got != 0 {
		t.Fatalf("published files after source change = %d, want none", got)
	}
}

func TestVideoFrameIndexCancellationDoesNotPersistPartialData(t *testing.T) {
	service, _, entry := newFrameIndexTestService(t)
	started := make(chan struct{})
	indexer := &fakeVideoFrameIndexer{started: started, block: true}
	service.frameIndexer = indexer
	result := make(chan error, 1)
	go func() {
		_, err := service.VideoFrameIndex(entry.ID)
		result <- err
	}()
	<-started
	if err := service.CancelVideoFrameIndex(entry.ID); err != nil {
		t.Fatal(err)
	}
	if err := <-result; err == nil || !errors.Is(errors.Unwrap(err), context.Canceled) && err.Error() != "视频帧索引已取消" {
		t.Fatalf("cancelled frame index error = %v", err)
	}
	if got := service.CacheStatus().Files; got != 0 {
		t.Fatalf("published files after cancellation = %d, want none", got)
	}
	indexer.mu.Lock()
	indexer.block = false
	indexer.started = nil
	indexer.timings = videoFrameTimings{frameTimes: []float64{0, .04}}
	indexer.once = sync.Once{}
	indexer.mu.Unlock()
	if _, err := service.VideoFrameIndex(entry.ID); err != nil {
		t.Fatalf("retry after cancellation: %v", err)
	}
	if indexer.calls != 2 || service.CacheStatus().Files != 0 {
		t.Fatalf("retry state: scans=%d cache files=%d", indexer.calls, service.CacheStatus().Files)
	}
	if files, err := filepath.Glob(filepath.Join(service.frameIndexDirectory(), entry.ID, "*.json")); err != nil || len(files) != 1 {
		t.Fatalf("persisted retry indexes = %v, %v", files, err)
	}
}

func TestVideoPacketIndexUsesSortedPTSAndRejectsAmbiguousMappings(t *testing.T) {
	packets := []videoPacketTimestamp{
		{time: .08, keyframe: true}, {time: 0, keyframe: true}, {time: .04},
	}
	timings, ok := videoFrameTimingsFromPackets(packets, "3")
	if !ok || !equalFloatSlicesWithin(timings.frameTimes, []float64{0, .04, .08}, 1e-9) ||
		!equalFloatSlicesWithin(timings.keyframeFrameTimes, []float64{0, .08}, 1e-9) {
		t.Fatalf("packet frame timings = %#v, %v", timings, ok)
	}
	if _, ok := videoFrameTimingsFromPackets([]videoPacketTimestamp{{time: 0}, {time: 0}}, "2"); ok {
		t.Fatal("duplicate packet PTS was accepted as a one-to-one frame mapping")
	}
	if _, ok := videoFrameTimingsFromPackets([]videoPacketTimestamp{{time: 0}}, "2"); ok {
		t.Fatal("packet/frame count mismatch was accepted")
	}
}

func TestVideoFrameIndexFastPathRequiresKnownH264MP4FrameCount(t *testing.T) {
	for _, test := range []struct {
		name  string
		probe videoFrameIndexProbe
		want  bool
	}{
		{name: "h264 mp4", probe: videoFrameIndexProbe{Streams: []videoFrameIndexStream{{CodecName: "h264", FrameCount: "4"}}, Format: struct {
			Name string `json:"format_name"`
		}{Name: "mov,mp4,m4a,3gp,3g2,mj2"}}, want: true},
		{name: "unknown count", probe: videoFrameIndexProbe{Streams: []videoFrameIndexStream{{CodecName: "h264"}}, Format: struct {
			Name string `json:"format_name"`
		}{Name: "mov,mp4"}}},
		{name: "matroska", probe: videoFrameIndexProbe{Streams: []videoFrameIndexStream{{CodecName: "h264", FrameCount: "4"}}, Format: struct {
			Name string `json:"format_name"`
		}{Name: "matroska,webm"}}},
		{name: "hevc", probe: videoFrameIndexProbe{Streams: []videoFrameIndexStream{{CodecName: "hevc", FrameCount: "4"}}, Format: struct {
			Name string `json:"format_name"`
		}{Name: "mp4"}}},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := test.probe.supportsPacketIndex(); got != test.want {
				t.Fatalf("supportsPacketIndex = %v, want %v", got, test.want)
			}
		})
	}
}

func TestVideoFrameCacheClearLeavesSharedCacheStatusUnchanged(t *testing.T) {
	service, _, entry := newFrameIndexTestService(t)
	service.frameIndexer = &fakeVideoFrameIndexer{timings: videoFrameTimings{frameTimes: []float64{0, .04}}}
	if _, err := service.VideoFrameTimes(entry.ID); err != nil {
		t.Fatal(err)
	}
	indexedStatus := service.CacheStatus()
	if indexedStatus.Files != 0 || indexedStatus.Bytes != 0 {
		t.Fatalf("Aeg frame index appeared in shared cache status: %#v", indexedStatus)
	}
	if err := service.SetActiveMedia(""); err != nil {
		t.Fatal(err)
	}
	status, err := service.ClearVideoCache()
	if err != nil || status.Files != 0 {
		t.Fatalf("clear frame index cache = %#v, %v", status, err)
	}
	if _, err := os.Stat(filepath.Join(service.frameIndexDirectory(), entry.ID)); !os.IsNotExist(err) {
		t.Fatalf("frame index directory after clear: %v", err)
	}
}
