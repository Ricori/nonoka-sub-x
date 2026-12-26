package aegaudio

import (
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Ricori/nonoka-x/desktop/internal/testsupport"
)

func TestSaveAudioClipWritesContinuousWAVWithNativeSampleRangeAndClampsAtEOF(t *testing.T) {
	root := t.TempDir()
	testsupport.UseMediaTools(t, root)
	source := filepath.Join(root, "source.wav")
	const sampleRate = 44100
	const sourceFrames = sampleRate * 2
	writeSyntheticStereoWAV(t, source, sampleRate, sourceFrames)

	service := New(root, func(mediaID string) (Source, error) {
		if mediaID != "synthetic-source" {
			return Source{}, fmt.Errorf("unknown media id %q", mediaID)
		}
		return Source{Path: source, ProtectedPaths: []string{source}}, nil
	})

	if err := service.SaveAudioClip("synthetic-source", filepath.Join(root, "range"), 13, 1500); err != nil {
		t.Fatal(err)
	}
	rangeWAV := readPCM16WAV(t, filepath.Join(root, "range.wav"))
	start := int64(574) // ceil(13 ms * 44.1 kHz)
	end := int64(66150) // ceil(1500 ms * 44.1 kHz)
	if rangeWAV.sampleRate != sampleRate || rangeWAV.channels != 1 || rangeWAV.bitsPerSample != 16 {
		t.Fatalf("WAV format = %d Hz, %d channels, %d bits; want mono S16 at %d Hz",
			rangeWAV.sampleRate, rangeWAV.channels, rangeWAV.bitsPerSample, sampleRate)
	}
	if got, want := len(rangeWAV.samples), int(end-start); got != want {
		t.Fatalf("clip samples = %d, want %d", got, want)
	}
	assertSyntheticSample(t, rangeWAV.samples[0], start)
	// A non-adjacent subtitle selection becomes one range; samples in its gap remain audible.
	gapSample := int64(13230) // 300 ms, inside a hypothetical 13-25 ms / 300-1500 ms selection
	assertSyntheticSample(t, rangeWAV.samples[gapSample-start], gapSample)
	assertSyntheticSample(t, rangeWAV.samples[len(rangeWAV.samples)-1], end-1)

	if err := service.SaveAudioClip("synthetic-source", filepath.Join(root, "past-eof.wav"), 1900, 3000); err != nil {
		t.Fatal(err)
	}
	boundaryWAV := readPCM16WAV(t, filepath.Join(root, "past-eof.wav"))
	physicalStart := int64(83790) // ceil(1900 ms * 44.1 kHz)
	if got, want := len(boundaryWAV.samples), sourceFrames-int(physicalStart); got != want {
		t.Fatalf("EOF-clamped clip samples = %d, want %d", got, want)
	}
	assertSyntheticSample(t, boundaryWAV.samples[0], physicalStart)
	assertSyntheticSample(t, boundaryWAV.samples[len(boundaryWAV.samples)-1], sourceFrames-1)
	if err := service.SaveAudioClip("synthetic-source", filepath.Join(root, "empty.wav"), 0, 0); err != nil {
		t.Fatal(err)
	}
	if emptyWAV := readPCM16WAV(t, filepath.Join(root, "empty.wav")); len(emptyWAV.samples) != 0 {
		t.Fatalf("zero-width clip has %d samples, want a valid empty WAV", len(emptyWAV.samples))
	}

	before, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.SaveAudioClip("synthetic-source", source, 0, 10); err == nil {
		t.Fatal("saving over the active media source should fail")
	}
	after, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("refusing source overwrite still changed the media file")
	}
}

func TestSaveAudioClipUsesLookaheadForLowRateInterpolation(t *testing.T) {
	root := t.TempDir()
	testsupport.UseMediaTools(t, root)
	source := filepath.Join(root, "low-rate.wav")
	writeSyntheticStereoWAV(t, source, 22050, 22050*2)
	service := New(root, func(string) (Source, error) {
		return Source{Path: source, ProtectedPaths: []string{source}}, nil
	})

	if err := service.SaveAudioClip("synthetic-source", filepath.Join(root, "low-rate-range"), 0, 100); err != nil {
		t.Fatal(err)
	}
	clip := readPCM16WAV(t, filepath.Join(root, "low-rate-range.wav"))
	if clip.sampleRate != 44100 || clip.channels != 1 || len(clip.samples) != 4410 {
		t.Fatalf("low-rate WAV = %d Hz, %d channels, %d frames", clip.sampleRate, clip.channels, len(clip.samples))
	}
	assertSyntheticSample(t, clip.samples[4409], 2204)
}

func TestSaveAudioClipAlignsDelayedAudioToFirstVideoTrack(t *testing.T) {
	root := t.TempDir()
	testsupport.UseMediaTools(t, root)
	audioSource := filepath.Join(root, "audio.wav")
	writeSyntheticStereoWAV(t, audioSource, 44100, 44100*2)
	source := filepath.Join(root, "delayed.mkv")
	command := exec.Command("ffmpeg", "-y", "-v", "error",
		"-f", "lavfi", "-i", "color=c=black:s=16x16:r=1:d=3",
		"-itsoffset", "0.57", "-i", audioSource,
		"-map", "0:v:0", "-map", "1:a:0", "-c:v", "ffv1", "-c:a", "copy", "-shortest", source,
	)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("generate delayed synthetic source: %v: %s", err, output)
	}

	service := New(root, func(string) (Source, error) {
		return Source{Path: source, ProtectedPaths: []string{source}}, nil
	})
	format, err := service.probeAudioFormat(source)
	if err != nil {
		t.Fatal(err)
	}
	if format.delaySamples != 25137 {
		t.Fatalf("audio delay = %d samples, want 25137", format.delaySamples)
	}
	if err := service.SaveAudioClip("synthetic-source", filepath.Join(root, "delayed-range"), 560, 580); err != nil {
		t.Fatal(err)
	}
	clip := readPCM16WAV(t, filepath.Join(root, "delayed-range.wav"))
	if got, want := len(clip.samples), 882; got != want {
		t.Fatalf("aligned clip samples = %d, want %d", got, want)
	}
	for index, sample := range clip.samples[:441] {
		if sample != 0 {
			t.Fatalf("sample %d before delayed audio start = %d, want silence", index, sample)
		}
	}
	assertSyntheticSample(t, clip.samples[441], 0)
	assertSyntheticSample(t, clip.samples[len(clip.samples)-1], 440)
}

func TestSaveAudioClipIgnoresAttachedPictureWhenAligningPureAudio(t *testing.T) {
	root := t.TempDir()
	testsupport.UseMediaTools(t, root)
	audioSource := filepath.Join(root, "audio.wav")
	writeSyntheticStereoWAV(t, audioSource, 44100, 44100)
	cover := filepath.Join(root, "cover-%01d.jpg")
	coverCommand := exec.Command("ffmpeg", "-y", "-v", "error",
		"-f", "lavfi", "-i", "color=c=red:s=16x16:d=1",
		"-frames:v", "1", cover,
	)
	if output, err := coverCommand.CombinedOutput(); err != nil {
		t.Fatalf("generate attached cover image: %v: %s", err, output)
	}
	source := filepath.Join(root, "audio-with-cover.mp3")
	command := exec.Command("ffmpeg", "-y", "-v", "error",
		"-i", audioSource,
		"-i", filepath.Join(root, "cover-1.jpg"),
		"-map", "0:a:0", "-map", "1:v:0", "-c:a", "libmp3lame", "-q:a", "4",
		"-c:v", "copy", "-disposition:v", "attached_pic", source,
	)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("generate audio with attached cover: %v: %s", err, output)
	}

	service := New(root, func(string) (Source, error) {
		return Source{Path: source, ProtectedPaths: []string{source}}, nil
	})
	format, err := service.probeAudioFormat(source)
	if err != nil {
		t.Fatal(err)
	}
	if format.delaySamples != 0 {
		t.Fatalf("pure-audio cover was treated as a timed video track: delay = %d samples", format.delaySamples)
	}
	if err := service.SaveAudioClip("synthetic-source", filepath.Join(root, "audio-range"), 0, 100); err != nil {
		t.Fatal(err)
	}
	clip := readPCM16WAV(t, filepath.Join(root, "audio-range.wav"))
	if got, want := len(clip.samples), 4410; got != want {
		t.Fatalf("pure-audio clip samples = %d, want %d", got, want)
	}
	for _, sample := range clip.samples {
		if sample != 0 {
			return
		}
	}
	t.Fatal("pure-audio clip contains no audio samples")
}

func TestSaveAudioClipProtectsOriginalWhenCacheIsDecoded(t *testing.T) {
	root := t.TempDir()
	testsupport.UseMediaTools(t, root)
	original := filepath.Join(root, "original.wav")
	cache := filepath.Join(root, "cache.wav")
	writeSyntheticStereoWAV(t, original, 44100, 44100)
	writeSyntheticStereoWAV(t, cache, 44100, 44100)
	before, err := os.ReadFile(original)
	if err != nil {
		t.Fatal(err)
	}
	service := New(root, func(string) (Source, error) {
		return Source{Path: cache, ProtectedPaths: []string{cache, original}}, nil
	})
	if err := service.SaveAudioClip("synthetic-source", original, 0, 10); err == nil {
		t.Fatal("saving over the original media path should fail even when a cache path is decoded")
	} else if !strings.Contains(err.Error(), "不能将音频剪辑覆盖当前媒体") {
		t.Fatalf("saving over the original media returned the wrong error: %v", err)
	}
	after, err := os.ReadFile(original)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("refusing an original-media overwrite changed the media file")
	}
}

func TestNormalizeAudioMatchesNativeLowRateSampleDoubling(t *testing.T) {
	raw := filepath.Join(t.TempDir(), "source.s16le")
	file, err := os.Create(raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, sample := range []int16{100, 200, 300} {
		if err := binary.Write(file, binary.LittleEndian, sample); err != nil {
			file.Close()
			t.Fatal(err)
		}
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	normalizedPath, count, err := normalizeAudio(raw, audioFormat{sampleRate: 16000, channels: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(normalizedPath)
	data, err := os.ReadFile(normalizedPath)
	if err != nil {
		t.Fatal(err)
	}
	got := make([]int16, len(data)/2)
	for index := range got {
		got[index] = int16(binary.LittleEndian.Uint16(data[index*2:]))
	}
	want := []int16{100, 150, 200, 250, 300, 150}
	if count != int64(len(want)) || len(got) != len(want) {
		t.Fatalf("normalized sample count = %d (%d decoded), want %d", count, len(got), len(want))
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("normalized sample %d = %d, want %d", index, got[index], want[index])
		}
	}
}

type decodedWAV struct {
	sampleRate    int
	channels      int
	bitsPerSample int
	samples       []int16
}

func writeSyntheticStereoWAV(t *testing.T, path string, sampleRate, frames int) {
	t.Helper()
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	dataSize := frames * 4
	var header [44]byte
	copy(header[0:4], "RIFF")
	binary.LittleEndian.PutUint32(header[4:8], uint32(dataSize+36))
	copy(header[8:16], "WAVEfmt ")
	binary.LittleEndian.PutUint32(header[16:20], 16)
	binary.LittleEndian.PutUint16(header[20:22], 1)
	binary.LittleEndian.PutUint16(header[22:24], 2)
	binary.LittleEndian.PutUint32(header[24:28], uint32(sampleRate))
	binary.LittleEndian.PutUint32(header[28:32], uint32(sampleRate*4))
	binary.LittleEndian.PutUint16(header[32:34], 4)
	binary.LittleEndian.PutUint16(header[34:36], 16)
	copy(header[36:40], "data")
	binary.LittleEndian.PutUint32(header[40:44], uint32(dataSize))
	if _, err := file.Write(header[:]); err != nil {
		t.Fatal(err)
	}
	buffer := make([]byte, 64*1024)
	used := 0
	flush := func() {
		t.Helper()
		if used == 0 {
			return
		}
		if _, err := file.Write(buffer[:used]); err != nil {
			t.Fatal(err)
		}
		used = 0
	}
	for frame := 0; frame < frames; frame++ {
		pattern := int16(frame % 1000)
		binary.LittleEndian.PutUint16(buffer[used:], uint16(1000+pattern))
		binary.LittleEndian.PutUint16(buffer[used+2:], uint16(3000+pattern))
		used += 4
		if used+4 > len(buffer) {
			flush()
		}
	}
	flush()
}

func readPCM16WAV(t *testing.T, path string) decodedWAV {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) < 44 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WAVE" || string(data[36:40]) != "data" {
		t.Fatalf("invalid PCM WAV header in %s", path)
	}
	channels := int(binary.LittleEndian.Uint16(data[22:24]))
	bits := int(binary.LittleEndian.Uint16(data[34:36]))
	dataSize := int(binary.LittleEndian.Uint32(data[40:44]))
	if len(data) != 44+dataSize || dataSize%2 != 0 {
		t.Fatalf("WAV data size = %d in %d-byte file", dataSize, len(data))
	}
	samples := make([]int16, dataSize/2)
	for index := range samples {
		samples[index] = int16(binary.LittleEndian.Uint16(data[44+index*2:]))
	}
	return decodedWAV{
		sampleRate: int(binary.LittleEndian.Uint32(data[24:28])),
		channels:   channels, bitsPerSample: bits, samples: samples,
	}
}

func assertSyntheticSample(t *testing.T, got int16, sourceFrame int64) {
	t.Helper()
	want := int16(2000 + sourceFrame%1000)
	if got != want {
		t.Fatalf("sample at source frame %d = %d, want %d", sourceFrame, got, want)
	}
}
