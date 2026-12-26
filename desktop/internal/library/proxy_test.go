package library

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNeedsProxyFromShortSide(t *testing.T) {
	for _, test := range []struct {
		entry Entry
		want  bool
	}{
		{Entry{Width: 3840, Height: 2160}, true},
		{Entry{Width: 2560, Height: 1440}, true},
		{Entry{Width: 2160, Height: 3840}, true},
		{Entry{Width: 1920, Height: 1080}, false},
		{Entry{Width: 3840, Height: 2160, AudioOnly: true}, false},
	} {
		if got := needsProxy(test.entry); got != test.want {
			t.Fatalf("needsProxy(%dx%d audio=%v) = %v", test.entry.Width, test.entry.Height, test.entry.AudioOnly, got)
		}
	}
}

func TestProxySizeKeepsAspectAndEvenSides(t *testing.T) {
	for _, test := range []struct{ width, height, wantW, wantH int }{
		{3840, 2160, 1280, 720},
		{2160, 3840, 720, 1280},
		{4096, 2160, 1366, 720},
		{3440, 1440, 1720, 720},
	} {
		if w, h := proxySize(test.width, test.height); w != test.wantW || h != test.wantH {
			t.Fatalf("proxySize(%d, %d) = %dx%d", test.width, test.height, w, h)
		}
	}
}

func TestFilmstripRangeMatchesTimelineSlotBudget(t *testing.T) {
	service := &Service{}
	id := "loc_0123456789ab"
	if _, err := service.FilmstripTile(id, 0, 6000, 1); err == nil || err.Error() != "media entry not found" {
		t.Fatalf("maximum timeline tile range error = %v, want entry lookup", err)
	}
	if _, err := service.FilmstripTile(id, 0, 6001, 1); err == nil || err.Error() != "invalid filmstrip range" {
		t.Fatalf("out-of-budget tile range error = %v, want request validation", err)
	}
}

func TestProxyPipelineArgs(t *testing.T) {
	args := strings.Join(proxyPipelines[0].args("in.mkv", "out.part", 1280, 720), " ")
	for _, part := range []string{
		"-hwaccel cuda -hwaccel_output_format cuda -i in.mkv",
		"-vf scale_cuda=1280:720:format=yuv420p -c:v h264_nvenc",
		"-g 30 -bf 0",
		"-f mp4 -progress pipe:1 -nostats out.part",
	} {
		if !strings.Contains(args, part) {
			t.Fatalf("args missing %q: %s", part, args)
		}
	}
}

func TestOrderedProxyPipelinesPrefersLastSuccess(t *testing.T) {
	service := &Service{}
	if first := service.orderedProxyPipelines()[0].name; first != "nvidia" {
		t.Fatalf("first = %s", first)
	}
	service.rememberProxyPipeline("software")
	ordered := service.orderedProxyPipelines()
	if ordered[0].name != "software" || len(ordered) != len(proxyPipelines) {
		t.Fatalf("ordered = %v", ordered)
	}
}

func TestInstallProxyDoesNotInstallAfterCacheCleanupCancelsBuild(t *testing.T) {
	root := t.TempDir()
	service := &Service{}
	part := filepath.Join(root, "video.mp4.part")
	destination := filepath.Join(root, "video.mp4")
	if err := os.WriteFile(part, []byte("completed part"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	service.cacheMu.Lock()
	started := make(chan struct{})
	result := make(chan error, 1)
	go func() {
		close(started)
		result <- service.installProxy(ctx, part, destination)
	}()
	<-started
	cancel()
	service.cacheMu.Unlock()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("installProxy error = %v, want cancellation", err)
	}
	if fileExists(destination) {
		t.Fatal("cancelled build installed its completed .part file")
	}
}

func TestProxiesCountTowardsCacheAndGoWithMedia(t *testing.T) {
	root := t.TempDir()
	id := "loc_0123456789ab"
	cacheDir := filepath.Join(root, "videos")
	service := &Service{root: root, cacheDir: cacheDir, cacheConfig: defaultCacheConfig(), proxyCancels: map[string]context.CancelFunc{}}
	if err := os.MkdirAll(service.proxyDirectory(), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(service.proxyPath(id), []byte("proxy"), 0o600); err != nil {
		t.Fatal(err)
	}
	// An unfinished build is neither a proxy nor counted.
	if err := os.WriteFile(service.proxyPath(id)+".part", []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if service.readyProxy(id) == "" {
		t.Fatal("finished proxy not found")
	}
	if status := service.CacheStatus(); status.Files != 1 || status.Bytes != int64(len("proxy")) {
		t.Fatalf("status = %#v", status)
	}
	if err := service.removeCachedMedia(id); err != nil {
		t.Fatal(err)
	}
	if service.readyProxy(id) != "" {
		t.Fatal("proxy survived removing the media")
	}
}

func TestClearVideoCacheKeepsActiveProxy(t *testing.T) {
	root := t.TempDir()
	service, err := newService(root, commandMediaTools{dataDirectory: root})
	if err != nil {
		t.Fatal(err)
	}
	active, inactive := "loc_0123456789ab", "loc_1123456789ab"
	if err := os.MkdirAll(service.proxyDirectory(), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{active, inactive} {
		if err := os.WriteFile(service.proxyPath(id), []byte(id), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := service.SetActiveMedia(active); err != nil {
		t.Fatal(err)
	}
	activeCancelled, inactiveCancelled := false, false
	service.mu.Lock()
	service.proxyCancels[active] = func() { activeCancelled = true }
	service.proxyCancels[inactive] = func() { inactiveCancelled = true }
	service.mu.Unlock()
	status, err := service.ClearVideoCache()
	if err != nil {
		t.Fatal(err)
	}
	if service.readyProxy(active) == "" || service.readyProxy(inactive) != "" {
		t.Fatalf("active proxy = %q; inactive proxy = %q", service.readyProxy(active), service.readyProxy(inactive))
	}
	if status.Files != 1 {
		t.Fatalf("cache status = %#v, want only the active proxy", status)
	}
	if activeCancelled || !inactiveCancelled {
		t.Fatalf("proxy build cancellation active=%v inactive=%v", activeCancelled, inactiveCancelled)
	}
}

func TestRelinkInvalidatesProxyFilmstripsAndRunningBuild(t *testing.T) {
	root := t.TempDir()
	dataDirectory := filepath.Join(root, "library")
	original := filepath.Join(root, "original.mp4")
	relinked := filepath.Join(root, "relinked.mp4")
	if err := os.WriteFile(original, []byte("original media"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(relinked, []byte("relinked media"), 0o600); err != nil {
		t.Fatal(err)
	}
	tools := fixtureTools{metadata: Metadata{Duration: 20, Width: 3840, Height: 2160, HasVideo: true, HasAudio: true}}
	service, err := newServiceWithTools(dataDirectory, tools, tools)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	entry := service.Import([]string{original}).Added[0]
	if err := os.MkdirAll(service.proxyDirectory(), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(service.proxyPath(entry.ID), []byte("old proxy"), 0o600); err != nil {
		t.Fatal(err)
	}
	filmstripDirectory := filepath.Join(dataDirectory, "temporary", "filmstrip", entry.ID)
	if err := os.MkdirAll(filmstripDirectory, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filmstripDirectory, "tile.jpg"), []byte("old tile"), 0o600); err != nil {
		t.Fatal(err)
	}
	cancelled := false
	service.proxyCancels[entry.ID] = func() { cancelled = true }

	if _, err := service.Relink(entry.ID, relinked); err != nil {
		t.Fatal(err)
	}
	if !cancelled {
		t.Fatal("relink did not cancel the running proxy build")
	}
	if service.readyProxy(entry.ID) != "" {
		t.Fatal("relink retained a proxy built from the old source")
	}
	if _, err := os.Stat(filmstripDirectory); !os.IsNotExist(err) {
		t.Fatalf("relink retained old filmstrips: %v", err)
	}
}

// TestBuildProxySample runs the real pipelines on a sample file:
// NONOKA_PROXY_SAMPLE=path/to/4k.mp4 go test -run TestBuildProxySample -v
func TestBuildProxySample(t *testing.T) {
	sample := os.Getenv("NONOKA_PROXY_SAMPLE")
	if sample == "" {
		t.Skip("NONOKA_PROXY_SAMPLE not set")
	}
	root := t.TempDir()
	service, err := newService(root, commandMediaTools{dataDirectory: root})
	if err != nil {
		t.Fatal(err)
	}
	metadata, err := service.prober.Probe(context.Background(), sample)
	if err != nil {
		t.Fatal(err)
	}
	id := "loc_0123456789ab"
	entry := Entry{ID: id, SourcePath: sample, Width: metadata.Width, Height: metadata.Height, Duration: metadata.Duration}
	service.entries = []Entry{entry}
	started := time.Now()
	if err := service.buildProxy(context.Background(), id, sample, entry); err != nil {
		t.Fatal(err)
	}
	t.Logf("pipeline %s built a %.0fs proxy in %s", service.proxyPipeline, metadata.Duration, time.Since(started).Round(time.Millisecond))
	proxy, err := service.prober.Probe(context.Background(), service.readyProxy(id))
	if err != nil {
		t.Fatal(err)
	}
	if want, _ := proxySize(metadata.Width, metadata.Height); proxy.Width != want {
		t.Fatalf("proxy is %dx%d", proxy.Width, proxy.Height)
	}
}

// The player's range requests must not queue behind cache work: CacheMedia
// holds cacheMu for the whole copy of a large source.
func TestMediaServerDoesNotWaitOnCacheLock(t *testing.T) {
	root := t.TempDir()
	id := "loc_0123456789ab"
	source := filepath.Join(root, "source.mp4")
	if err := os.WriteFile(source, []byte("video bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	service := &Service{root: root, cacheDir: filepath.Join(root, "videos"), indexPath: filepath.Join(root, "library.json"),
		entries: []Entry{{ID: id, SourcePath: source}}}
	url, err := service.MediaURL(id)
	if err != nil {
		t.Fatal(err)
	}
	defer service.Close()
	service.cacheMu.Lock()
	defer service.cacheMu.Unlock()
	done := make(chan error, 1)
	go func() {
		response, err := http.Get(url)
		if err == nil {
			response.Body.Close()
			if response.StatusCode != http.StatusOK {
				err = errors.New(response.Status)
			}
		}
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("media request waited on cacheMu")
	}
}
