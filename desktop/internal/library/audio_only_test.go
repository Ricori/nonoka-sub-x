package library

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

type pathFixtureTools struct {
	metadata  map[string]Metadata
	noPicture map[string]bool
	durations []float64
}

func (f *pathFixtureTools) Probe(_ context.Context, path string) (Metadata, error) {
	metadata, ok := f.metadata[path]
	if !ok {
		return Metadata{}, fmt.Errorf("no probe fixture for %s", path)
	}
	return metadata, nil
}

func (f *pathFixtureTools) Generate(_ context.Context, input, output string, duration float64) error {
	f.durations = append(f.durations, duration)
	if f.noPicture[input] {
		return errors.New("fixture has no picture")
	}
	return os.WriteFile(output, []byte("jpeg-fixture"), 0o600)
}

type discardThumbnailOutput struct {
	thumbnailer
}

func (f discardThumbnailOutput) Generate(ctx context.Context, input, output string, duration float64) error {
	if err := f.thumbnailer.Generate(ctx, input, output, duration); err != nil {
		return err
	}
	if err := os.Remove(output); err != nil {
		return err
	}
	return errors.New("fixture thumbnail unavailable")
}

func writeAudioFixture(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestImportPersistsProbeDerivedAudioOnlyAndRelinkChangesKind(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	audioPath := filepath.Join(root, "voice.flac")
	videoPath := filepath.Join(root, "scene.mp4")
	coverPath := filepath.Join(root, "cover.m4a")
	coverOnlyPath := filepath.Join(root, "cover-only.mp3")
	writeAudioFixture(t, audioPath, "voice")
	writeAudioFixture(t, videoPath, "scene")
	writeAudioFixture(t, coverPath, "cover-audio")
	writeAudioFixture(t, coverOnlyPath, "cover-only")
	tools := &pathFixtureTools{
		metadata: map[string]Metadata{
			audioPath:     {Duration: 90, HasAudio: true},
			videoPath:     {Duration: 45, Width: 1920, Height: 1080, HasVideo: true, HasAudio: true},
			coverPath:     {Duration: 20, HasAudio: true, HasCover: true},
			coverOnlyPath: {Duration: 20, HasCover: true},
		},
		noPicture: map[string]bool{audioPath: true},
	}
	service, err := newServiceWithTools(data, tools, tools)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		service.mu.RLock()
		media := service.media
		service.mu.RUnlock()
		if media != nil {
			if err := media.Close(); err != nil {
				t.Errorf("close media server: %v", err)
			}
		}
	})
	result := service.Import([]string{audioPath, coverPath, coverOnlyPath})
	if len(result.Added) != 2 || len(result.Failed) != 1 {
		t.Fatalf("import result = %#v", result)
	}
	audio := result.Added[0]
	assertMediaResponse := func(wantBody, wantContentType string) {
		t.Helper()
		mediaURL, err := service.MediaURL(audio.ID)
		if err != nil {
			t.Fatalf("get media URL: %v", err)
		}
		response, err := http.Get(mediaURL)
		if err != nil {
			t.Fatalf("request media URL: %v", err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatalf("read media response: %v", err)
		}
		if response.StatusCode != http.StatusOK || string(body) != wantBody || response.Header.Get("Content-Type") != wantContentType {
			t.Fatalf("media response = status %d, type %q, body %q; want status %d, type %q, body %q",
				response.StatusCode, response.Header.Get("Content-Type"), string(body), http.StatusOK, wantContentType, wantBody)
		}
	}
	if !audio.AudioOnly || audio.Width != 0 || audio.Height != 0 || audio.Duration != 90 {
		t.Fatalf("audio entry = %#v", audio)
	}
	if result.Added[1].AudioOnly != true {
		t.Fatalf("audio with cover entry = %#v", result.Added[1])
	}
	if len(tools.durations) != 2 || tools.durations[0] != 0 || tools.durations[1] != 0 {
		t.Fatalf("thumbnail durations = %v, want zero for audio sources", tools.durations)
	}
	if _, err := service.CacheMedia(audio.ID); err != nil {
		t.Fatalf("cache audio source: %v", err)
	}
	assertMediaResponse("voice", "audio/flac")
	if _, err := service.FilmstripTile(audio.ID, 0, 1, 1); err == nil || err.Error() != "纯音频素材没有画面" {
		t.Fatalf("audio filmstrip error = %v", err)
	}
	if _, err := service.VideoFrameTimes(audio.ID); err == nil || err.Error() != "纯音频素材没有视频帧" {
		t.Fatalf("audio frame-time error = %v", err)
	}
	if _, err := service.ExportVideoRange(audio.ID, "", "", 0, 1, 21, "medium", 0, ""); !errors.Is(err, errAudioOnlyExport) {
		t.Fatalf("audio range export error = %v", err)
	}
	if _, err := service.ExportVideoPieces(audio.ID, "", "", []Range{{T0: 0, T1: 1}}, 21, "medium", 0, "", "mp4", false); !errors.Is(err, errAudioOnlyExport) {
		t.Fatalf("audio pieces export error = %v", err)
	}

	stored, err := service.Get(audio.ID)
	if err != nil || !stored.AudioOnly {
		t.Fatalf("stored audio entry = %#v, %v", stored, err)
	}
	reloaded, err := New(data)
	if err != nil {
		t.Fatal(err)
	}
	listed := reloaded.List()
	if len(listed) != 2 || !listed[0].AudioOnly || !listed[1].AudioOnly {
		t.Fatalf("reloaded entries = %#v", listed)
	}

	video, err := service.Relink(audio.ID, videoPath)
	if err != nil || video.AudioOnly || video.Width != 1920 || video.Height != 1080 {
		t.Fatalf("audio-to-video relink = %#v, %v", video, err)
	}
	assertMediaResponse("scene", "video/mp4")
	if _, err := service.CacheMedia(audio.ID); err != nil {
		t.Fatalf("cache relinked video source: %v", err)
	}
	backToAudio, err := service.Relink(audio.ID, audioPath)
	if err != nil || !backToAudio.AudioOnly || backToAudio.Width != 0 || backToAudio.Height != 0 {
		t.Fatalf("video-to-audio relink = %#v, %v", backToAudio, err)
	}
	assertMediaResponse("voice", "audio/flac")
	if backToAudio.ThumbnailAvailable {
		t.Fatal("audio relink without cover art retained the previous video thumbnail")
	}
	if _, err := os.Stat(service.thumbnailPath(audio.ID)); !os.IsNotExist(err) {
		t.Fatalf("video thumbnail remained after audio relink: %v", err)
	}
	listed = service.List()
	foundAudio := false
	for _, current := range listed {
		if current.ID == audio.ID {
			foundAudio = true
			if current.ThumbnailAvailable {
				t.Fatalf("library list retained a video thumbnail after audio relink: %#v", current)
			}
		}
	}
	if !foundAudio {
		t.Fatal("audio entry disappeared from the library after relink")
	}
	if persisted, err := New(data); err != nil {
		t.Fatal(err)
	} else if current, err := persisted.Get(audio.ID); err != nil || !current.AudioOnly {
		t.Fatalf("persisted relinked audio = %#v, %v", current, err)
	}
}

func TestTranscodeInstallRejectsSourceReplacedByRelink(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	originalPath := filepath.Join(root, "original.mp4")
	relinkedPath := filepath.Join(root, "relinked.mp4")
	writeAudioFixture(t, originalPath, "original-video")
	writeAudioFixture(t, relinkedPath, "relinked-video")
	tools := &pathFixtureTools{metadata: map[string]Metadata{
		originalPath: {Duration: 12, Width: 1280, Height: 720, HasVideo: true},
		relinkedPath: {Duration: 15, Width: 1920, Height: 1080, HasVideo: true},
	}}
	service, err := newServiceWithTools(data, tools, tools)
	if err != nil {
		t.Fatal(err)
	}
	imported := service.Import([]string{originalPath})
	if len(imported.Added) != 1 {
		t.Fatalf("import result = %#v", imported)
	}
	entry := imported.Added[0]
	stat, err := os.Stat(originalPath)
	if err != nil {
		t.Fatal(err)
	}
	fingerprint, err := fileFingerprint(originalPath, stat.Size())
	if err != nil {
		t.Fatal(err)
	}
	destination := filepath.Join(service.cacheDirectory(), entry.ID+".mp4")
	part := destination + ".h264.part"
	writeAudioFixture(t, part, "stale-transcode")
	if _, err := service.Relink(entry.ID, relinkedPath); err != nil {
		t.Fatal(err)
	}
	if err := service.installTranscodedFromSource(entry.ID, originalPath, fingerprint, part, destination); err == nil {
		t.Fatal("stale transcode output was installed after relinking the media")
	}
	if fileExists(destination) {
		t.Fatal("stale transcode output replaced the current media cache")
	}
}

func TestAudioRenderCachesFollowRelinkedSource(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	firstPath := filepath.Join(root, "first.flac")
	secondPath := filepath.Join(root, "second.m4a")
	writeAudioFixture(t, firstPath, "first-audio")
	writeAudioFixture(t, secondPath, "second-audio")
	tools := &pathFixtureTools{
		metadata: map[string]Metadata{
			firstPath:  {Duration: 30, HasAudio: true},
			secondPath: {Duration: 30, HasAudio: true},
		},
		noPicture: map[string]bool{firstPath: true, secondPath: true},
	}
	service, err := newServiceWithTools(data, tools, tools)
	if err != nil {
		t.Fatal(err)
	}
	imported := service.Import([]string{firstPath})
	if len(imported.Added) != 1 {
		t.Fatalf("import result = %#v", imported)
	}
	entry := imported.Added[0]
	firstIdentity := audioSourceCacheIdentity(entry, firstPath)
	firstPCMKey := audioPCMCacheKey(entry.ID, firstIdentity, 0, 1)
	firstSpectrumKey := audioSpectrumCacheKey(entry.ID, firstIdentity, 0, 1, 10, 32)
	service.audioPCM[firstPCMKey] = audioPCMRange{samples: []int16{1}}
	service.spectrumMagnitudes[firstSpectrumKey] = AudioSpectrumResult{Magnitudes: "stale"}

	relinked, err := service.Relink(entry.ID, secondPath)
	if err != nil {
		t.Fatal(err)
	}
	secondIdentity := audioSourceCacheIdentity(relinked, secondPath)
	secondPCMKey := audioPCMCacheKey(entry.ID, secondIdentity, 0, 1)
	secondSpectrumKey := audioSpectrumCacheKey(entry.ID, secondIdentity, 0, 1, 10, 32)
	if secondPCMKey == firstPCMKey || secondSpectrumKey == firstSpectrumKey {
		t.Fatal("audio render cache keys did not change with the relinked source")
	}
	if len(service.audioPCM) != 0 || len(service.spectrumMagnitudes) != 0 {
		t.Fatalf("relink retained stale derived audio caches: PCM=%d spectrum=%d", len(service.audioPCM), len(service.spectrumMagnitudes))
	}
}

func TestRelinkSaveFailureRetainsPreviousThumbnail(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	originalPath := filepath.Join(root, "original.mp4")
	relinkedPath := filepath.Join(root, "relinked.mp4")
	writeAudioFixture(t, originalPath, "original-video")
	writeAudioFixture(t, relinkedPath, "relinked-video")
	tools := &pathFixtureTools{metadata: map[string]Metadata{
		originalPath: {Duration: 12, Width: 1280, Height: 720, HasVideo: true},
		relinkedPath: {Duration: 15, Width: 1920, Height: 1080, HasVideo: true},
	}}
	service, err := newServiceWithTools(data, tools, tools)
	if err != nil {
		t.Fatal(err)
	}
	imported := service.Import([]string{originalPath})
	if len(imported.Added) != 1 {
		t.Fatalf("import result = %#v", imported)
	}
	entry := imported.Added[0]
	thumbnailPath := service.thumbnailPath(entry.ID)
	originalThumbnail, err := os.ReadFile(thumbnailPath)
	if err != nil {
		t.Fatal(err)
	}
	cachedPath, err := service.CacheMedia(entry.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(originalPath); err != nil {
		t.Fatal(err)
	}
	blockedIndex := filepath.Join(root, "blocked-index")
	if err := os.Mkdir(blockedIndex, 0o755); err != nil {
		t.Fatal(err)
	}
	service.indexPath = blockedIndex
	if _, err := service.Relink(entry.ID, relinkedPath); err == nil {
		t.Fatal("expected Relink to fail when the library index cannot be replaced")
	}
	current, err := service.Get(entry.ID)
	if err != nil || current.SourcePath != originalPath {
		t.Fatalf("entry after failed relink = %#v, %v", current, err)
	}
	cachedMedia, err := os.ReadFile(cachedPath)
	if err != nil || string(cachedMedia) != "original-video" {
		t.Fatalf("cached media after failed relink = %q, %v", cachedMedia, err)
	}
	currentThumbnail, err := os.ReadFile(thumbnailPath)
	if err != nil || string(currentThumbnail) != string(originalThumbnail) {
		t.Fatalf("thumbnail after failed relink = %q, %v; want original %q", currentThumbnail, err, originalThumbnail)
	}
}

func TestRelinkKeepsSourceBehaviorWhenThumbnailGenerationFails(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	originalPath := filepath.Join(root, "original.mp4")
	relinkedPath := filepath.Join(root, "relinked.m4a")
	writeAudioFixture(t, originalPath, "original-video")
	writeAudioFixture(t, relinkedPath, "relinked-audio")
	tools := &pathFixtureTools{metadata: map[string]Metadata{
		originalPath: {Duration: 12, Width: 1280, Height: 720, HasVideo: true},
		relinkedPath: {Duration: 15, HasAudio: true},
	}}
	service, err := newServiceWithTools(data, tools, tools)
	if err != nil {
		t.Fatal(err)
	}
	imported := service.Import([]string{originalPath})
	if len(imported.Added) != 1 {
		t.Fatalf("import result = %#v", imported)
	}
	service.thumbnailer = discardThumbnailOutput{thumbnailer: tools}
	relinked, err := service.Relink(imported.Added[0].ID, relinkedPath)
	if err != nil {
		t.Fatalf("relink should succeed despite optional thumbnail failure: %v", err)
	}
	if relinked.SourcePath != relinkedPath || !relinked.AudioOnly {
		t.Fatalf("relink result = %#v; want committed audio entry", relinked)
	}
	if relinked.ThumbnailAvailable || fileExists(service.thumbnailPath(relinked.ID)) {
		t.Fatalf("thumbnail after failed generation = %#v; want no stale thumbnail", relinked)
	}
	persisted, getErr := service.Get(relinked.ID)
	if getErr != nil || persisted.SourcePath != relinkedPath || !persisted.AudioOnly {
		t.Fatalf("persisted entry after thumbnail failure = %#v, %v", persisted, getErr)
	}
}

func TestImportAttachesAudioToMissingSourcePlaceholder(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	audioPath := filepath.Join(root, "remote.flac")
	writeAudioFixture(t, audioPath, "remote-audio")
	stat, err := os.Stat(audioPath)
	if err != nil {
		t.Fatal(err)
	}
	fingerprint, err := fileFingerprint(audioPath, stat.Size())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(audioPath); err != nil {
		t.Fatal(err)
	}
	tools := &pathFixtureTools{
		metadata:  map[string]Metadata{audioPath: {Duration: 31, HasAudio: true}},
		noPicture: map[string]bool{audioPath: true},
	}
	service, err := newServiceWithTools(data, tools, tools)
	if err != nil {
		t.Fatal(err)
	}
	placeholder, err := service.AddPlaceholder("remote", fingerprint, 31)
	if err != nil {
		t.Fatal(err)
	}
	writeAudioFixture(t, audioPath, "remote-audio")
	result := service.Import([]string{audioPath})
	if len(result.Added) != 0 || len(result.Failed) != 0 {
		t.Fatalf("placeholder attach result = %#v", result)
	}
	entry, err := service.Get(placeholder.ID)
	if err != nil || !entry.AudioOnly || entry.SourcePath != audioPath || !entry.Available {
		t.Fatalf("attached placeholder = %#v, %v", entry, err)
	}
	reloaded, err := New(data)
	if err != nil {
		t.Fatal(err)
	}
	if current, err := reloaded.Get(placeholder.ID); err != nil || !current.AudioOnly || current.SourcePath != audioPath || !current.Available {
		t.Fatalf("reloaded attached placeholder = %#v, %v", current, err)
	}
}

func TestDecodeProbeOutputSeparatesCoverArtFromVideo(t *testing.T) {
	coverAndAudio := []byte(`{"format":{"duration":"24.5"},"streams":[{"codec_type":"video","width":600,"height":600,"disposition":{"attached_pic":1}},{"codec_type":"audio","disposition":{"attached_pic":0}}]}`)
	metadata, err := decodeProbeOutput(coverAndAudio)
	if err != nil {
		t.Fatal(err)
	}
	if !metadata.HasAudio || !metadata.HasCover || metadata.HasVideo || metadata.Width != 0 || !usableMetadata(metadata) || thumbnailDuration(metadata) != 0 {
		t.Fatalf("cover art was treated as video: %#v", metadata)
	}
	videoAndAudio := []byte(`{"format":{"duration":"24.5"},"streams":[{"codec_type":"video","width":1920,"height":1080,"disposition":{"attached_pic":0}},{"codec_type":"audio"}]}`)
	metadata, err = decodeProbeOutput(videoAndAudio)
	if err != nil || !metadata.HasVideo || metadata.HasCover || metadata.Width != 1920 || thumbnailDuration(metadata) != 24.5 {
		t.Fatalf("video metadata = %#v, %v", metadata, err)
	}
	coverOnly := Metadata{Duration: 24.5, HasCover: true}
	if usableMetadata(coverOnly) {
		t.Fatal("cover art without an audio or real video stream was accepted")
	}
}
