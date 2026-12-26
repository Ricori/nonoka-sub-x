package library

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/Ricori/nonoka-x/desktop/internal/testsupport"
	"time"
)

func TestAudioRenderRangeAllowsThirteenMinuteTimelineViewport(t *testing.T) {
	service, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	service.entries = []Entry{{
		ID: "loc_001122334455", SourcePath: "missing-media.mp4", Duration: 60 * 60,
	}}

	_, err = service.AudioSpectrum("loc_001122334455", 0, 13*60, 768, 1024)
	if err != nil && strings.Contains(err.Error(), "音频渲染范围无效") {
		t.Fatalf("13 分钟的时间线视口不应在媒体解析前被拒绝：%v", err)
	}
}

func TestLongAudioRenderPlanCoversViewportWithBoundedChunks(t *testing.T) {
	const start = 137.25
	const duration = 3*60*60 + 1
	const columns = 768
	chunks := planAudioRenderChunks(start, duration, columns)
	if len(chunks) < 2 {
		t.Fatalf("long viewport produced %d chunk(s)", len(chunks))
	}
	covered := make([]bool, columns)
	wantStart := start
	for index, chunk := range chunks {
		if chunk.duration <= 0 || chunk.duration > maxAudioRenderChunkDuration+1e-6 {
			t.Fatalf("chunk %d duration = %f", index, chunk.duration)
		}
		if math.Abs(chunk.start-wantStart) > 1e-6 {
			t.Fatalf("chunk %d starts at %f; expected contiguous start %f", index, chunk.start, wantStart)
		}
		wantStart = chunk.start + chunk.duration
		if chunk.firstColumn < 0 || chunk.columnCount < 1 || chunk.firstColumn+chunk.columnCount > columns {
			t.Fatalf("invalid column range in chunk %d: %#v", index, chunk)
		}
		for column := chunk.firstColumn; column < chunk.firstColumn+chunk.columnCount; column++ {
			covered[column] = true
		}
	}
	if math.Abs(wantStart-(start+duration)) > 1e-6 {
		t.Fatalf("chunks end at %f; expected %f", wantStart, start+duration)
	}
	for column, ok := range covered {
		if !ok {
			t.Fatalf("output column %d was not covered", column)
		}
	}
}

func TestSpectrumPartialColumnUsesTheGlobalAegBlockAtPixelStart(t *testing.T) {
	const duration = 120.0
	const viewStart = 0.06
	const columns = 1
	const fftSize = 32

	samples := make([]int16, 4096)
	for index := range samples {
		samples[index] = int16(index - 2048)
	}
	const pcmStart = 0.05
	const sampleRate = 32000
	centerSample := aegSpectrumFrameCenterSample(viewStart, pcmStart, sampleRate)
	got := spectrumRangeColumnValues(samples, pcmStart, sampleRate, viewStart, duration, columns, 0, 1, fftSize)
	frame := make([]int16, fftSize)
	copy(frame, samples[centerSample-fftSize/2:centerSample+fftSize/2])
	want := spectrumMagnitudes(frame, fftSize)
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("centered spectrum bin %d = %f, expected %f", index, got[index], want[index])
		}
	}
}

func TestSpectrumUsesOfficialWindowsAegFFTBlockAtEachPixelStart(t *testing.T) {
	const sampleRate = 48000
	const fftSize = 1024
	const viewStart = 0.06
	const viewDuration = 0.04
	const columns = 4

	samples := make([]int16, sampleRate/10)
	samples[2400] = 12000
	got := spectrumRangeColumnValues(samples, 0, sampleRate, viewStart, viewDuration, columns, 0, columns, fftSize)
	// The official Windows Aeg build enables FFTW3. With the default quality
	// option, f437ba4 selects a 1024-sample FFT and a 64-sample derivation hop.
	// At x=0.06s the fixed renderer uses block center 2880; that frame contains
	// this impulse. The following pixel starts at 0.07s and its selected block
	// does not, so its spectrum is silent.
	wantImpulse := float32(math.Log10(1 + (12000.0/32768.0)*9/math.Sqrt(2*fftSize)))
	if math.Abs(float64(got[1]-wantImpulse)) > 1e-7 {
		t.Fatalf("first visible FFT bin at pixel 0 = %.9f, want the fixed Aeg impulse magnitude %.9f", got[1], wantImpulse)
	}
	if got[(fftSize/2)+1] != 0 {
		t.Fatalf("first visible FFT bin at pixel 1 = %.9f, want silence outside the selected Aeg block", got[(fftSize/2)+1])
	}
}

func TestSpectrumFirstVisibleBlockIncludesPCMBeforeTheViewport(t *testing.T) {
	const sampleRate = 48000
	const fftSize = 1024
	const mediaDuration = 0.2
	const viewStart = 0.06
	const viewDuration = 0.04
	const columns = 4

	source := make([]int16, int(mediaDuration*sampleRate))
	source[2400] = 12000
	contextSeconds := float64(fftSize)/(2*32000) + 0.01
	decodeStart, decodeEnd := spectrumContextRange(viewStart, viewStart+viewDuration, mediaDuration, contextSeconds)
	pcmStartSample := int(math.Round(decodeStart * sampleRate))
	pcmEndSample := int(math.Round(decodeEnd * sampleRate))
	got := spectrumRangeColumnValues(
		source[pcmStartSample:pcmEndSample], float64(pcmStartSample)/sampleRate,
		sampleRate, viewStart, viewDuration, columns, 0, 1, fftSize,
	)
	want := float32(math.Log10(1 + (12000.0/32768.0)*9/math.Sqrt(2*fftSize)))
	if math.Abs(float64(got[1]-want)) > 1e-7 {
		t.Fatalf("first visible FFT bin = %.9f, want the pre-viewport impulse in Aeg's selected block %.9f", got[1], want)
	}
}

func TestConvertInterleavedPCMToMonoS16PreservesMonoAndCancelsOppositeStereo(t *testing.T) {
	mono := convertInterleavedPCMToMonoS16([]int32{-32768, -16384, 0, 16384, 32767}, 1, 16)
	for index, want := range []int16{-32768, -16384, 0, 16384, 32767} {
		if mono[index] != want {
			t.Fatalf("单声道样本 %d = %d，期望 %d", index, mono[index], want)
		}
	}

	// Aeg 的解码链路会把多声道轨道转换为中置单声道 S16 流，因此等幅反相的立体声
	// 必须变为静音，而不能变成峰值。
	stereo := convertInterleavedPCMToMonoS16([]int32{24000, -24000, -12000, 12000}, 2, 16)
	for index, sample := range stereo {
		if sample != 0 {
			t.Fatalf("反相立体声帧 %d = %d，期望 0", index, sample)
		}
	}
}

func TestConvertInterleavedPCMToMonoS16ConvertsLowerBitDepth(t *testing.T) {
	got := convertInterleavedPCMToMonoS16([]int32{-128, 0, 127}, 1, 8)
	want := []int16{-32768, 0, 32512}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("8 位样本 %d = %d，期望 %d", index, got[index], want[index])
		}
	}
}

func TestDownmixInterleavedS16UsesTheSameArithmeticMeanAsAegisub(t *testing.T) {
	// 此函数是 renderPCM 在 FFmpeg 完成位深转换后的生产混音路径；每帧直接
	// 算术平均，而不是采用声道布局相关的 ffmpeg -ac 1 混音矩阵。
	got := downmixInterleavedS16([]int16{24000, -24000, -12000, 12000, 30000, 6000}, 2)
	want := []int16{0, 0, 18000}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("S16 混音帧 %d = %d，期望 %d", index, got[index], want[index])
		}
	}
}

func TestParseAudioStreamFormatAcceptsFFprobeCSV(t *testing.T) {
	got, ok := parseAudioStreamFormat("48000,2\r\n")
	if !ok || got != (audioStreamFormat{sampleRate: 48000, channels: 2}) {
		t.Fatalf("ffprobe 格式 = %#v, %t", got, ok)
	}
	if _, ok := parseAudioStreamFormat("48000"); ok {
		t.Fatal("不完整的 ffprobe 格式不应被接受")
	}
}

func TestAudioStreamFormatCacheCoalescesAndTracksSourceIdentity(t *testing.T) {
	root := t.TempDir()
	testsupport.UseMediaTools(t, filepath.Join(root, "library"))
	source := filepath.Join(root, "tones.m4a")
	writeAudioSpectrumTestFixture(t, root, source, 22050)
	service, id := newAudioSpectrumTestService(t, source, 3)

	const workers = 8
	start := make(chan struct{})
	probeStarted := make(chan struct{}, 1)
	releaseProbe := make(chan struct{})
	var probeCalls int
	var probeMu sync.Mutex
	service.audioFormatProbe = func(string) (audioStreamFormat, error) {
		probeMu.Lock()
		probeCalls++
		call := probeCalls
		probeMu.Unlock()
		if call == 1 {
			probeStarted <- struct{}{}
			<-releaseProbe
			return audioStreamFormat{sampleRate: 22050, channels: 1}, nil
		}
		return audioStreamFormat{sampleRate: 48000, channels: 1}, nil
	}
	var ready sync.WaitGroup
	var finished sync.WaitGroup
	ready.Add(workers)
	finished.Add(workers)
	for range workers {
		go func() {
			defer finished.Done()
			ready.Done()
			<-start
			result, err := service.AudioSpectrum(id, 0.25, 0.5, 1, 1024)
			if err != nil || result.SampleRate != 44100 {
				t.Errorf("concurrent public spectrum result = %#v, err = %v", result, err)
			}
		}()
	}
	ready.Wait()
	close(start)
	<-probeStarted
	time.Sleep(25 * time.Millisecond)
	close(releaseProbe)
	finished.Wait()
	probeMu.Lock()
	gotCalls := probeCalls
	probeMu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("concurrent public spectrum requests ran the format probe %d times, want one", gotCalls)
	}

	replacement := filepath.Join(root, "replacement.m4a")
	writeAudioSpectrumTestFixture(t, root, replacement, 48000)
	if err := os.Remove(source); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, source); err != nil {
		t.Fatal(err)
	}
	result, err := service.AudioSpectrum(id, 0.75, 0.5, 1, 1024)
	if err != nil || result.SampleRate != 48000 {
		t.Fatalf("public spectrum after source replacement = %d Hz, err = %v; want 48000 Hz", result.SampleRate, err)
	}
	probeMu.Lock()
	gotCalls = probeCalls
	probeMu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("changed source caused %d format probes, want a fresh probe", gotCalls)
	}
}

func TestAudioStreamFormatFailureCanBeRetriedThroughPublicSpectrum(t *testing.T) {
	root := t.TempDir()
	testsupport.UseMediaTools(t, filepath.Join(root, "library"))
	source := filepath.Join(root, "tones.m4a")
	writeAudioSpectrumTestFixture(t, root, source, 22050)
	service, id := newAudioSpectrumTestService(t, source, 3)

	var probeMu sync.Mutex
	probeCalls := 0
	service.audioFormatProbe = func(string) (audioStreamFormat, error) {
		probeMu.Lock()
		probeCalls++
		call := probeCalls
		probeMu.Unlock()
		if call == 1 {
			return audioStreamFormat{}, errors.New("synthetic format probe failure")
		}
		return audioStreamFormat{sampleRate: 22050, channels: 1}, nil
	}
	if _, err := service.AudioSpectrum(id, 0.25, 0.5, 1, 1024); err == nil || !strings.Contains(err.Error(), "synthetic format probe failure") {
		t.Fatalf("failed public spectrum request returned err = %v", err)
	}
	probeMu.Lock()
	gotCalls := probeCalls
	probeMu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("failed public spectrum request ran the format probe %d times, want one", gotCalls)
	}

	result, err := service.AudioSpectrum(id, 0.25, 0.5, 1, 1024)
	if err != nil || result.SampleRate != 44100 {
		t.Fatalf("public spectrum retry = %#v, err = %v; want successful 44100 Hz result", result, err)
	}
	probeMu.Lock()
	gotCalls = probeCalls
	probeMu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("independent retry ran %d format probes, want two total", gotCalls)
	}
}

func TestAudioRenderInputSeekPreservesAACSampleTimingAndAegFFT(t *testing.T) {

	const inputRate = 22050
	const seconds = 3
	root := t.TempDir()
	testsupport.UseMediaTools(t, filepath.Join(root, "library"))
	sourcePath := filepath.Join(root, "tones.m4a")
	writeAudioSpectrumTestFixture(t, root, sourcePath, inputRate)
	service, id := newAudioSpectrumTestService(t, sourcePath, seconds)
	for _, check := range []struct {
		start     float64
		duration  float64
		frequency int
	}{
		{start: 0.25, duration: 0.5, frequency: 440},
		{start: 1.25, duration: 0.5, frequency: 880},
		{start: 2.25, duration: 0.5, frequency: 1760},
	} {
		result, err := service.AudioSpectrum(id, check.start, check.duration, 1, 1024)
		if err != nil {
			t.Fatalf("render public spectrum at %.3fs: %v", check.start, err)
		}
		if result.SampleRate != 44100 || math.Abs(result.Start-check.start) > 0.001 || math.Abs(result.Duration-check.duration) > 0.001 {
			t.Fatalf("public spectrum range = %.3f+%.3f at %d Hz, want %.3f+%.3f at 44100 Hz after low-rate up-sampling",
				result.Start, result.Duration, result.SampleRate, check.start, check.duration)
		}
		assertAudioSpectrumPeak(t, result, check.frequency, 44100)
	}

	nearEnd, err := service.AudioSpectrum(id, 2.75, 0.24, 1, 1024)
	if err != nil {
		t.Fatalf("render public spectrum near media end: %v", err)
	}
	if nearEnd.SampleRate != 44100 || math.Abs(nearEnd.Start-2.75) > 0.001 || math.Abs(nearEnd.Duration-0.24) > 0.001 {
		t.Fatalf("near-end public spectrum = %.3f+%.3f at %d Hz, want 2.750+0.240 at 44100 Hz",
			nearEnd.Start, nearEnd.Duration, nearEnd.SampleRate)
	}
	assertAudioSpectrumPeak(t, nearEnd, 1760, 44100)
}

func newAudioSpectrumTestService(t *testing.T, source string, duration float64) (*Service, string) {
	t.Helper()
	service, err := New(filepath.Join(filepath.Dir(source), "library"))
	if err != nil {
		t.Fatal(err)
	}
	const id = "loc_001122334455"
	service.entries = []Entry{{ID: id, SourcePath: source, Duration: duration}}
	return service, id
}

func writeAudioSpectrumTestFixture(t *testing.T, root, source string, inputRate int) {
	t.Helper()
	const seconds = 3
	rawPath := filepath.Join(root, filepath.Base(source)+"-"+strconv.Itoa(inputRate)+".s16le")
	raw := make([]byte, inputRate*seconds*2)
	for sample := 0; sample < inputRate*seconds; sample++ {
		second := sample / inputRate
		frequency := []int{440, 880, 1760}[second]
		phase := 2 * math.Pi * float64(frequency) * float64(sample%inputRate) / float64(inputRate)
		value := int16(math.Round(12000 * math.Sin(phase)))
		binary.LittleEndian.PutUint16(raw[sample*2:], uint16(value))
	}
	if err := os.WriteFile(rawPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	encode := exec.Command("ffmpeg", "-y", "-v", "error", "-f", "s16le", "-ar", strconv.Itoa(inputRate),
		"-ac", "1", "-i", rawPath, "-c:a", "aac", "-b:a", "128k", "-ar", strconv.Itoa(inputRate), source)
	if output, err := encode.CombinedOutput(); err != nil {
		t.Fatalf("encode synthetic AAC fixture: %v: %s", err, output)
	}
}

func assertAudioSpectrumPeak(t *testing.T, result AudioSpectrumResult, frequency, sampleRate int) {
	t.Helper()
	encoded, err := base64.StdEncoding.DecodeString(result.Magnitudes)
	if err != nil {
		t.Fatalf("decode public spectrum magnitudes: %v", err)
	}
	wantBytes := result.Columns * result.Bins * 4
	if len(encoded) != wantBytes || result.Columns != 1 {
		t.Fatalf("public spectrum magnitude payload is %d bytes across %d columns, want %d bytes in one column",
			len(encoded), result.Columns, wantBytes)
	}
	peakBin := 1
	peakValue := math.Float32frombits(binary.LittleEndian.Uint32(encoded[4:8]))
	for bin := 2; bin < result.Bins; bin++ {
		value := math.Float32frombits(binary.LittleEndian.Uint32(encoded[bin*4 : bin*4+4]))
		if value > peakValue {
			peakBin, peakValue = bin, value
		}
	}
	wantBin := int(math.Round(float64(frequency*1024) / float64(sampleRate)))
	if peakBin < wantBin-1 || peakBin > wantBin+1 {
		t.Fatalf("public Aeg FFT peak = bin %d, want %d±1 for %d Hz", peakBin, wantBin, frequency)
	}
}

func TestDoubleS16SamplesMatchesAegisubLowSampleRateConversion(t *testing.T) {
	first := doubleS16Samples([]int16{-1000, 1000})
	wantFirst := []int16{-1000, 0, 1000, 1000}
	for index := range wantFirst {
		if first[index] != wantFirst[index] {
			t.Fatalf("第一次升采样的样本 %d = %d，期望 %d", index, first[index], wantFirst[index])
		}
	}
	second := doubleS16Samples(first) // 8 kHz → 16 kHz → 32 kHz
	if len(second) != 8 || second[0] != -1000 || second[4] != 1000 {
		t.Fatalf("两次升采样后应保留 32 kHz 等价样本，实际为 %#v", second)
	}
}

func TestWaveformColumnsMatchAegisubFixedPixelSampleWindows(t *testing.T) {
	samples := []int16{-10000, 5000, 15000, -20000, 0, 1000}
	columns := waveformColumns(samples, 0, len(samples), 3)
	if len(columns) != 3 {
		t.Fatalf("列数 = %d，期望 3", len(columns))
	}
	want := []WaveformColumn{
		{PeakMin: -10000, PeakMax: 5000, AverageMin: -5000, AverageMax: 2500},
		{PeakMin: -20000, PeakMax: 15000, AverageMin: -10000, AverageMax: 7500},
		{PeakMin: 0, PeakMax: 1000, AverageMin: 0, AverageMax: 500},
	}
	for index := range want {
		if columns[index] != want[index] {
			t.Fatalf("列 %d = %#v，期望 %#v", index, columns[index], want[index])
		}
	}
}

func TestWaveformColumnsUseAegisubTruncatedWindowsForNonIntegerZoom(t *testing.T) {
	// Aegisub 3.4.2 audio_renderer_waveform.cpp 将每像素样本数和起点分别
	// 截断：6 个样本映射到 4 像素时依次读取 [0:1)、[1:2)、[3:4)、[4:5)。
	// 这不能用“覆盖所有样本”的 ceil 窗口替代。
	samples := []int16{100, 200, 300, 400, 500, 600}
	got := waveformColumns(samples, 0, len(samples), 4)
	want := []WaveformColumn{
		{PeakMax: 100, AverageMax: 66},
		{PeakMax: 200, AverageMax: 133},
		{PeakMax: 400, AverageMax: 266},
		{PeakMax: 500, AverageMax: 333},
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("非整数缩放列 %d = %#v，期望 Aegisub 窗口 %#v", index, got[index], want[index])
		}
	}
}

func TestSpectrumMagnitudesRetainSignalStrengthWithoutColouring(t *testing.T) {
	const size = 32
	sine := make([]int16, size)
	impulse := make([]int16, size)
	for index := range sine {
		sine[index] = int16(math.Round(12000 * math.Sin(2*math.Pi*4*float64(index)/size)))
	}
	impulse[0] = 12000

	sineSpectrum := spectrumMagnitudes(sine, size)
	impulseSpectrum := spectrumMagnitudes(impulse, size)
	if sineSpectrum[4] <= sineSpectrum[3] || sineSpectrum[4] <= sineSpectrum[5] {
		t.Fatalf("正弦峰值 = %f；相邻频段 = %f、%f", sineSpectrum[4], sineSpectrum[3], sineSpectrum[5])
	}
	if math.Abs(float64(impulseSpectrum[2]-impulseSpectrum[11])) > 1e-6 {
		t.Fatalf("脉冲频谱应平坦，实际为 %f 和 %f", impulseSpectrum[2], impulseSpectrum[11])
	}
}
