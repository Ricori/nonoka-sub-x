package library

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/Ricori/nonoka-x/desktop/internal/managedtools"
)

const (
	// 单次 PCM 解码硬上限。预览超过较小切片时按输出列分块，避免长音轨一次载入内存。
	maxAudioRenderDuration           = 2 * 60 * 60.0
	maxAudioRenderChunkDuration      = 60.0
	maxAudioRenderColumns            = 4096
	minSpectrumFFTSize               = 32
	maxSpectrumFFTSize               = 4096
	maxAudioStreamFormatCacheEntries = 32
)

// 表示一个屏幕像素覆盖区间的带符号音频摘要。它不携带颜色和增益，因而两个编辑
// 模式都能用各自当前的行状态重绘同一份 PCM 结果。
type WaveformColumn struct {
	PeakMin    int16 `json:"peakMin"`
	PeakMax    int16 `json:"peakMax"`
	AverageMin int16 `json:"averageMin"`
	AverageMax int16 `json:"averageMax"`
}

type AudioWaveformResult struct {
	Start      float64          `json:"start"`
	Duration   float64          `json:"duration"`
	SampleRate int              `json:"sampleRate"`
	Columns    []WaveformColumn `json:"columns"`
}

// 保存以 base64 编码的小端 Float32 幅值。数值是对数缩放后的 FFT 幅值而非调色板
// 颜色，因此更改增益、行高或活动行配色都不需要重新解码。
type AudioSpectrumResult struct {
	Start      float64 `json:"start"`
	Duration   float64 `json:"duration"`
	SampleRate int     `json:"sampleRate"`
	Columns    int     `json:"columns"`
	Bins       int     `json:"bins"`
	Magnitudes string  `json:"magnitudes"`
}

type audioPCMRange struct {
	start      float64
	duration   float64
	sampleRate int
	samples    []int16
}

type audioRenderChunk struct {
	start         float64
	duration      float64
	firstColumn   int
	columnCount   int
	partialColumn bool
}

type waveformSampleAccumulator struct {
	minPeak       int16
	maxPeak       int16
	negativeTotal int64
	positiveTotal int64
	sampleCount   int64
}

func (acc *waveformSampleAccumulator) add(samples []int16) {
	for _, sample := range samples {
		if sample < 0 {
			if sample < acc.minPeak {
				acc.minPeak = sample
			}
			acc.negativeTotal += int64(sample)
		}
		if sample > 0 {
			if sample > acc.maxPeak {
				acc.maxPeak = sample
			}
			acc.positiveTotal += int64(sample)
		}
	}
	acc.sampleCount += int64(len(samples))
}

func (acc waveformSampleAccumulator) result() WaveformColumn {
	if acc.sampleCount == 0 {
		return WaveformColumn{}
	}
	return WaveformColumn{
		PeakMin: acc.minPeak, PeakMax: acc.maxPeak,
		AverageMin: int16(acc.negativeTotal / acc.sampleCount),
		AverageMax: int16(acc.positiveTotal / acc.sampleCount),
	}
}

type audioStreamFormat struct {
	sampleRate int
	channels   int
}

type audioStreamFormatCacheEntry struct {
	fileInfo os.FileInfo
	format   audioStreamFormat
}

type audioStreamFormatCall struct {
	done   chan struct{}
	format audioStreamFormat
	err    error
}

// 从缓存的单声道 S16 PCM 派生出屏幕宽度的带符号峰值和平均值包络；频谱也使用同一份
// 数据。
func (s *Service) AudioWaveform(id string, start, duration float64, columns int) (AudioWaveformResult, error) {
	_, start, duration, err := s.normalizeAudioRange(id, start, duration, columns)
	if err != nil {
		return AudioWaveformResult{}, err
	}
	if duration <= maxAudioRenderChunkDuration {
		pcm, err := s.renderPCMWithCache(id, start, duration, columns, true)
		if err != nil {
			return AudioWaveformResult{}, err
		}
		return AudioWaveformResult{
			Start: pcm.start, Duration: pcm.duration, SampleRate: pcm.sampleRate,
			Columns: waveformColumns(pcm.samples, 0, len(pcm.samples), columns),
		}, nil
	}

	result := make([]WaveformColumn, columns)
	partial := make([]waveformSampleAccumulator, columns)
	partialColumns := make([]bool, columns)
	sampleRate := 0
	for _, chunk := range planAudioRenderChunks(start, duration, columns) {
		pcm, err := s.renderPCMWithCache(id, chunk.start, chunk.duration, chunk.columnCount, false)
		if err != nil {
			return AudioWaveformResult{}, err
		}
		sampleRate = pcm.sampleRate
		if chunk.partialColumn {
			column := chunk.firstColumn
			partial[column].add(pcm.samples)
			partialColumns[column] = true
			continue
		}
		columnsForChunk := waveformColumns(pcm.samples, 0, len(pcm.samples), chunk.columnCount)
		copy(result[chunk.firstColumn:chunk.firstColumn+chunk.columnCount], columnsForChunk)
	}
	for column, hasPartial := range partialColumns {
		if hasPartial {
			result[column] = partial[column].result()
		}
	}
	return AudioWaveformResult{
		Start: start, Duration: duration, SampleRate: sampleRate,
		Columns: result,
	}, nil
}

// 派生并缓存未着色的 Float32 幅值。前端仅在绘制时映射颜色，故增益或行状态变化后的
// 重绘确定且不依赖预着色图像。
func (s *Service) AudioSpectrum(id string, start, duration float64, columns, fftSize int) (AudioSpectrumResult, error) {
	if !validSpectrumFFTSize(fftSize) {
		return AudioSpectrumResult{}, errors.New("频谱 FFT 大小无效")
	}
	entry, start, duration, err := s.normalizeAudioRange(id, start, duration, columns)
	if err != nil {
		return AudioSpectrumResult{}, err
	}
	source := s.cachedPath(id)
	if source == "" {
		source = entry.SourcePath
	}
	sourceIdentity := audioSourceCacheIdentity(entry, source)
	key := audioSpectrumCacheKey(id, sourceIdentity, start, duration, columns, fftSize)
	s.cacheMu.Lock()
	if s.audioCacheIdentityMatchesLocked(id, sourceIdentity) {
		if cached, ok := s.spectrumMagnitudes[key]; ok {
			s.cacheMu.Unlock()
			return cached, nil
		}
	}
	s.cacheMu.Unlock()

	bins := fftSize / 2
	values := make([]float32, columns*bins)
	partialColumns := make([]bool, columns)
	sampleRate := 0
	for _, chunk := range planAudioRenderChunks(start, duration, columns) {
		if chunk.partialColumn {
			column := chunk.firstColumn
			if partialColumns[column] {
				continue
			}
			partialColumns[column] = true
			pixelStart := audioRenderColumnStart(start, duration, columns, column)
			contextSeconds := float64(fftSize)/(2*32000) + 0.01
			decodeStart, decodeEnd := spectrumContextRange(pixelStart, pixelStart, entry.Duration, contextSeconds)
			pcm, err := s.renderPCMWithCache(id, decodeStart, decodeEnd-decodeStart, 1, false)
			if err != nil {
				return AudioSpectrumResult{}, err
			}
			sampleRate = pcm.sampleRate
			copy(values[column*bins:(column+1)*bins], spectrumRangeColumnValues(
				pcm.samples, pcm.start, pcm.sampleRate, start, duration, columns, column, 1, fftSize,
			))
			continue
		}
		contextSeconds := float64(fftSize)/(2*32000) + 0.01
		decodeStart, decodeEnd := spectrumContextRange(
			chunk.start, chunk.start+chunk.duration, entry.Duration, contextSeconds,
		)
		pcm, err := s.renderPCMWithCache(id, decodeStart, decodeEnd-decodeStart, chunk.columnCount, duration <= maxAudioRenderChunkDuration)
		if err != nil {
			return AudioSpectrumResult{}, err
		}
		sampleRate = pcm.sampleRate
		chunkValues := spectrumRangeColumnValues(
			pcm.samples, pcm.start, pcm.sampleRate, start, duration, columns, chunk.firstColumn, chunk.columnCount, fftSize,
		)
		first := chunk.firstColumn * bins
		copy(values[first:first+len(chunkValues)], chunkValues)
	}
	result := AudioSpectrumResult{
		Start: start, Duration: duration, SampleRate: sampleRate,
		Columns: columns, Bins: bins, Magnitudes: encodeFloat32LE(values),
	}
	s.cacheMu.Lock()
	if s.audioCacheIdentityMatchesLocked(id, sourceIdentity) {
		if s.spectrumMagnitudes == nil {
			s.spectrumMagnitudes = make(map[string]AudioSpectrumResult)
		}
		if len(s.spectrumMagnitudes) >= 32 {
			for oldKey := range s.spectrumMagnitudes {
				delete(s.spectrumMagnitudes, oldKey)
				break
			}
		}
		s.spectrumMagnitudes[key] = result
	}
	s.cacheMu.Unlock()
	return result, nil
}

// VideoKeyframes 返回固定版 Aeg 音频区使用的关键帧 Marker 位置，供绘制和拖动吸附共用。
// 时间在完整帧时间表中按前帧与关键帧的中点量化；结果在本次服务生命周期内复用。
func (s *Service) VideoKeyframes(id string) ([]float64, error) {
	if !validID(id) {
		return nil, errors.New("媒体标识无效")
	}
	if _, err := s.VideoFrameTimes(id); err != nil {
		return nil, err
	}
	s.cacheMu.Lock()
	frames := append([]float64{}, s.keyframes[id]...)
	s.cacheMu.Unlock()
	return frames, nil
}

func (s *Service) renderPCM(id string, start, duration float64, columns int) (audioPCMRange, error) {
	return s.renderPCMWithCache(id, start, duration, columns, true)
}

func (s *Service) renderPCMWithCache(id string, start, duration float64, columns int, useCache bool) (audioPCMRange, error) {
	entry, start, duration, err := s.normalizeAudioRange(id, start, duration, columns)
	if err != nil || duration > maxAudioRenderDuration {
		return audioPCMRange{}, errors.New("音频渲染范围无效")
	}
	source := s.cachedPath(id)
	if source == "" {
		source = entry.SourcePath
	}
	if !fileExists(source) {
		return audioPCMRange{}, errors.New("音频渲染需要本地媒体")
	}
	if start >= entry.Duration {
		return audioPCMRange{}, errors.New("音频渲染范围超出媒体")
	}
	start = math.Round(start*1000) / 1000
	duration = math.Round(math.Min(duration, entry.Duration-start)*1000) / 1000
	if duration <= 0 {
		return audioPCMRange{}, errors.New("音频渲染范围为空")
	}
	var sourceIdentity, key string
	if useCache {
		sourceIdentity = audioSourceCacheIdentity(entry, source)
		key = audioPCMCacheKey(id, sourceIdentity, start, duration)
		s.cacheMu.Lock()
		if s.audioCacheIdentityMatchesLocked(id, sourceIdentity) {
			if cached, ok := s.audioPCM[key]; ok {
				s.cacheMu.Unlock()
				return cached, nil
			}
		}
		s.cacheMu.Unlock()
	}
	stream, err := s.audioStreamFormat(source)
	if err != nil {
		return audioPCMRange{}, err
	}

	ffmpeg, err := managedtools.Find(s.root, "ffmpeg")
	if err != nil {
		return audioPCMRange{}, errors.New("渲染音频需要 ffmpeg")
	}
	command := exec.Command(ffmpeg,
		"-v", "error", "-ss", formatFloat(start), "-i", source, "-t", formatFloat(duration),
		"-map", "0:a:0", "-ar", strconv.Itoa(stream.sampleRate), "-acodec", "pcm_s16le", "-f", "s16le", "-",
	)
	configureMediaCommand(command)
	output, err := command.Output()
	if err != nil {
		return audioPCMRange{}, fmt.Errorf("解码音频 PCM：%w", err)
	}
	pcm := audioPCMRange{start: start, duration: duration, sampleRate: stream.sampleRate, samples: downmixInterleavedS16(decodeS16LE(output), stream.channels)}
	for pcm.sampleRate < 32000 {
		pcm.samples = doubleS16Samples(pcm.samples)
		pcm.sampleRate *= 2
	}
	if useCache {
		s.cacheMu.Lock()
		if s.audioCacheIdentityMatchesLocked(id, sourceIdentity) {
			if s.audioPCM == nil {
				s.audioPCM = make(map[string]audioPCMRange)
			}
			if len(s.audioPCM) >= 16 {
				for oldKey := range s.audioPCM {
					delete(s.audioPCM, oldKey)
					break
				}
			}
			s.audioPCM[key] = pcm
		}
		s.cacheMu.Unlock()
	}
	return pcm, nil
}

func audioSourceCacheIdentity(entry Entry, source string) string {
	if source == "" {
		source = entry.SourcePath
	}
	absolute, err := filepath.Abs(source)
	if err == nil {
		source = filepath.Clean(absolute)
	}
	info, err := os.Stat(source)
	if err != nil {
		return fmt.Sprintf("%s|%d|%.3f", source, entry.Size, entry.Duration)
	}
	fingerprint, err := fileFingerprint(source, info.Size())
	if err != nil {
		return fmt.Sprintf("%s|%d|%d|%.3f", source, info.Size(), info.ModTime().UnixNano(), entry.Duration)
	}
	return fmt.Sprintf("%s|%s|%.3f", source, fingerprint, entry.Duration)
}

func (s *Service) audioCacheIdentityMatchesLocked(id, sourceIdentity string) bool {
	entry, err := s.entryByID(id)
	if err != nil {
		return false
	}
	source := s.cachedPathLocked(id)
	if source == "" {
		source = entry.SourcePath
	}
	return audioSourceCacheIdentity(entry, source) == sourceIdentity
}

func audioPCMCacheKey(id, sourceIdentity string, start, duration float64) string {
	return fmt.Sprintf("%s|%s|%.3f|%.3f", id, sourceIdentity, start, duration)
}

func audioSpectrumCacheKey(id, sourceIdentity string, start, duration float64, columns, fftSize int) string {
	return fmt.Sprintf("%s|%s|%.3f|%.3f|%d|%d", id, sourceIdentity, start, duration, columns, fftSize)
}

func (s *Service) normalizeAudioRange(id string, start, duration float64, columns int) (Entry, float64, float64, error) {
	if !validID(id) || !finite(start) || !finite(duration) || start < 0 || duration <= 0 || columns < 1 || columns > maxAudioRenderColumns {
		return Entry{}, 0, 0, errors.New("音频渲染范围无效")
	}
	entry, err := s.entryByID(id)
	if err != nil {
		return Entry{}, 0, 0, err
	}
	if start >= entry.Duration {
		return Entry{}, 0, 0, errors.New("音频渲染范围超出媒体")
	}
	start = math.Round(start*1000) / 1000
	duration = math.Round(math.Min(duration, entry.Duration-start)*1000) / 1000
	if duration <= 0 {
		return Entry{}, 0, 0, errors.New("音频渲染范围为空")
	}
	return entry, start, duration, nil
}

func planAudioRenderChunks(start, duration float64, columns int) []audioRenderChunk {
	chunks := make([]audioRenderChunk, 0)
	secondsPerColumn := duration / float64(columns)
	for firstColumn := 0; firstColumn < columns; {
		if secondsPerColumn > maxAudioRenderChunkDuration {
			columnStart := start + duration*float64(firstColumn)/float64(columns)
			columnEnd := start + duration*float64(firstColumn+1)/float64(columns)
			for segmentStart := columnStart; segmentStart < columnEnd; {
				segmentDuration := math.Min(maxAudioRenderChunkDuration, columnEnd-segmentStart)
				chunks = append(chunks, audioRenderChunk{
					start: segmentStart, duration: segmentDuration,
					firstColumn: firstColumn, columnCount: 1, partialColumn: true,
				})
				segmentStart += segmentDuration
			}
			firstColumn++
			continue
		}

		columnCount := int(math.Floor(maxAudioRenderChunkDuration / secondsPerColumn))
		if columnCount < 1 {
			columnCount = 1
		}
		endColumn := min(columns, firstColumn+columnCount)
		segmentStart := start + duration*float64(firstColumn)/float64(columns)
		segmentEnd := start + duration*float64(endColumn)/float64(columns)
		for endColumn > firstColumn+1 && segmentEnd-segmentStart > maxAudioRenderChunkDuration {
			endColumn--
			segmentEnd = start + duration*float64(endColumn)/float64(columns)
		}
		chunks = append(chunks, audioRenderChunk{
			start: segmentStart, duration: segmentEnd - segmentStart,
			firstColumn: firstColumn, columnCount: endColumn - firstColumn,
		})
		firstColumn = endColumn
	}
	return chunks
}

func audioRenderColumnStart(start, duration float64, columns, column int) float64 {
	return start + duration*float64(column)/float64(columns)
}

func spectrumContextRange(start, end, mediaDuration, contextSeconds float64) (float64, float64) {
	return math.Max(0, start-contextSeconds), math.Min(mediaDuration, end+contextSeconds)
}

// The official Windows Aegisub build includes FFTW3. At the default quality
// setting f437ba4 upgrades to profile 3, whose spectrum cache advances by 64
// source samples at 48 kHz. Aeg scales that hop once for every doubling above
// its 50 kHz reference rate.
func aegSpectrumHopSamples(sampleRate int) int {
	hop := 64
	rateRatio := float64(sampleRate) / 50000
	for rateRatio > 1 {
		hop <<= 1
		rateRatio *= 0.5
	}
	return hop
}

func aegSpectrumFrameCenterSample(pixelStart, pcmStart float64, sampleRate int) int {
	hop := int64(aegSpectrumHopSamples(sampleRate))
	absPixelSample := int64(math.Floor(pixelStart * float64(sampleRate)))
	blockSample := absPixelSample / hop * hop
	pcmStartSample := int64(math.Floor(pcmStart * float64(sampleRate)))
	return int(blockSample - pcmStartSample)
}

func spectrumFrameAt(samples []int16, center, fftSize int) []float32 {
	frame := make([]int16, fftSize)
	first := center - fftSize/2
	for index := range frame {
		source := first + index
		if source >= 0 && source < len(samples) {
			frame[index] = samples[source]
		}
	}
	return spectrumMagnitudes(frame, fftSize)
}

func spectrumRangeColumnValues(samples []int16, pcmStart float64, sampleRate int, viewStart, viewDuration float64, totalColumns, firstColumn, columnCount, fftSize int) []float32 {
	bins := fftSize / 2
	values := make([]float32, columnCount*bins)
	for column := 0; column < columnCount; column++ {
		globalColumn := firstColumn + column
		pixelStart := audioRenderColumnStart(viewStart, viewDuration, totalColumns, globalColumn)
		centerSample := aegSpectrumFrameCenterSample(pixelStart, pcmStart, sampleRate)
		copy(values[column*bins:(column+1)*bins], spectrumFrameAt(samples, centerSample, fftSize))
	}
	return values
}

func (s *Service) audioStreamFormat(source string) (audioStreamFormat, error) {
	return s.cachedAudioStreamFormat(source, func() (audioStreamFormat, error) {
		if s.audioFormatProbe != nil {
			return s.audioFormatProbe(source)
		}
		probe, err := managedtools.Find(s.root, "ffprobe")
		if err != nil {
			return audioStreamFormat{}, errors.New("渲染音频需要 ffprobe")
		}
		command := exec.Command(probe, "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate,channels", "-of", "csv=p=0", source)
		configureMediaCommand(command)
		output, err := command.Output()
		if err != nil {
			return audioStreamFormat{}, fmt.Errorf("探测音频格式：%w", err)
		}
		stream, ok := parseAudioStreamFormat(string(output))
		if !ok {
			return audioStreamFormat{}, errors.New("媒体的音频格式无效")
		}
		return stream, nil
	})
}

func (s *Service) cachedAudioStreamFormat(source string, probe func() (audioStreamFormat, error)) (audioStreamFormat, error) {
	absolutePath, err := filepath.Abs(source)
	if err != nil {
		return audioStreamFormat{}, fmt.Errorf("解析音频源路径：%w", err)
	}
	absolutePath = filepath.Clean(absolutePath)

	for {
		fileInfo, err := os.Stat(absolutePath)
		if err != nil {
			return audioStreamFormat{}, fmt.Errorf("读取音频源信息：%w", err)
		}

		s.cacheMu.Lock()
		if cached, ok := s.audioFormats[absolutePath]; ok {
			if sameAudioSourceIdentity(cached.fileInfo, fileInfo) {
				s.cacheMu.Unlock()
				return cached.format, nil
			}
			delete(s.audioFormats, absolutePath)
		}
		if call := s.audioFormatCalls[absolutePath]; call != nil {
			s.cacheMu.Unlock()
			<-call.done
			return call.format, call.err
		}
		if s.audioFormatCalls == nil {
			s.audioFormatCalls = make(map[string]*audioStreamFormatCall)
		}
		call := &audioStreamFormatCall{done: make(chan struct{})}
		s.audioFormatCalls[absolutePath] = call
		s.cacheMu.Unlock()

		format, probeErr := probe()
		currentInfo, statErr := os.Stat(absolutePath)
		if statErr != nil {
			probeErr = fmt.Errorf("读取探测后的音频源信息：%w", statErr)
		} else if !sameAudioSourceIdentity(fileInfo, currentInfo) {
			probeErr = errors.New("音频源在格式探测期间发生变化")
		}

		s.cacheMu.Lock()
		call.format = format
		call.err = probeErr
		if probeErr == nil {
			if s.audioFormats == nil {
				s.audioFormats = make(map[string]audioStreamFormatCacheEntry)
			}
			if len(s.audioFormats) >= maxAudioStreamFormatCacheEntries {
				for oldPath := range s.audioFormats {
					delete(s.audioFormats, oldPath)
					break
				}
			}
			s.audioFormats[absolutePath] = audioStreamFormatCacheEntry{fileInfo: currentInfo, format: format}
		}
		if s.audioFormatCalls[absolutePath] == call {
			delete(s.audioFormatCalls, absolutePath)
		}
		close(call.done)
		s.cacheMu.Unlock()
		return format, probeErr
	}
}

func sameAudioSourceIdentity(first, second os.FileInfo) bool {
	return first != nil && second != nil && os.SameFile(first, second) && first.Size() == second.Size() &&
		first.ModTime().Equal(second.ModTime()) && first.Mode() == second.Mode()
}

func parseAudioStreamFormat(output string) (audioStreamFormat, bool) {
	parts := strings.Split(strings.TrimSpace(output), ",")
	if len(parts) != 2 {
		return audioStreamFormat{}, false
	}
	rate, rateErr := strconv.Atoi(strings.TrimSpace(parts[0]))
	channels, channelErr := strconv.Atoi(strings.TrimSpace(parts[1]))
	if rateErr != nil || channelErr != nil || rate < 1 || rate > 384000 || channels < 1 || channels > 64 {
		return audioStreamFormat{}, false
	}
	return audioStreamFormat{sampleRate: rate, channels: channels}, true
}

func decodeS16LE(bytes []byte) []int16 {
	samples := make([]int16, len(bytes)/2)
	for index := range samples {
		samples[index] = int16(binary.LittleEndian.Uint16(bytes[index*2:]))
	}
	return samples
}

// FFmpeg 仅负责把源位深规范化为 S16；随后按 Aegisub DownmixAudioProvider 的
// 每帧算术平均规则混为单声道，避免声道布局或混音矩阵改变数值语义。
func downmixInterleavedS16(input []int16, channels int) []int16 {
	if channels < 1 {
		return nil
	}
	frames := len(input) / channels
	result := make([]int16, frames)
	for frame := range result {
		var total int64
		for channel := 0; channel < channels; channel++ {
			total += int64(input[frame*channels+channel])
		}
		result[frame] = int16(total / int64(channels))
	}
	return result
}

// 复刻 Aegisub 的逐次加倍逻辑：原样保留每个样本，并在相邻样本之间插入线性插值，供
// 低于 32 kHz 的音频逐次升采样。
func doubleS16Samples(samples []int16) []int16 {
	if len(samples) == 0 {
		return nil
	}
	result := make([]int16, len(samples)*2)
	for index, sample := range samples {
		next := sample
		if index+1 < len(samples) {
			next = samples[index+1]
		}
		result[index*2] = sample
		result[index*2+1] = int16((int32(sample) + int32(next)) / 2)
	}
	return result
}

// 这是供固定夹具测试使用的参考转换。生产环境由 FFmpeg 规范化为 S16，再由
// downmixInterleavedS16 使用相同的中置声道算术平均规则混音。
func convertInterleavedPCMToMonoS16(input []int32, channels, bitDepth int) []int16 {
	if channels < 1 || bitDepth < 2 || bitDepth > 32 {
		return nil
	}
	frames := len(input) / channels
	result := make([]int16, frames)
	minimum := -(int64(1) << (bitDepth - 1))
	maximum := (int64(1) << (bitDepth - 1)) - 1
	for frame := 0; frame < frames; frame++ {
		var total int64
		for channel := 0; channel < channels; channel++ {
			sample := int64(input[frame*channels+channel])
			if sample < minimum {
				sample = minimum
			}
			if sample > maximum {
				sample = maximum
			}
			total += sample
		}
		mixed := total / int64(channels)
		value := mixed
		if bitDepth > 16 {
			value >>= bitDepth - 16
		} else if bitDepth < 16 {
			value <<= 16 - bitDepth
		}
		if value < -32768 {
			value = -32768
		}
		if value > 32767 {
			value = 32767
		}
		result[frame] = int16(value)
	}
	return result
}

func waveformColumns(samples []int16, start, end, columns int) []WaveformColumn {
	result := make([]WaveformColumn, columns)
	if columns < 1 || start < 0 || end > len(samples) || end <= start {
		return result
	}
	// Aegisub 3.4.2 的 AudioWaveformRenderer 以浮点 pixel_samples 推进读
	// 指针，但向 GetAudio 和循环计数转换时截断为整数。不能把每列扩展为
	// ceil 的覆盖窗口，否则非整数缩放下的峰值和均值都会偏离上游。
	pixelSamples := float64(end-start) / float64(columns)
	if pixelSamples < 1 {
		return result
	}
	currentSample := float64(start)
	for column := range result {
		first := int(currentSample)
		count := int(pixelSamples)
		currentSample += pixelSamples
		last := first + count
		if first < start || first >= end || last > end {
			continue
		}
		var minPeak, maxPeak int16
		var negativeTotal, positiveTotal int64
		for _, sample := range samples[first:last] {
			if sample < 0 {
				if sample < minPeak {
					minPeak = sample
				}
				negativeTotal += int64(sample)
			}
			if sample > 0 {
				if sample > maxPeak {
					maxPeak = sample
				}
				positiveTotal += int64(sample)
			}
		}
		result[column] = WaveformColumn{
			PeakMin: minPeak, PeakMax: maxPeak,
			AverageMin: int16(float64(negativeTotal) / pixelSamples),
			AverageMax: int16(float64(positiveTotal) / pixelSamples),
		}
	}
	return result
}

func validSpectrumFFTSize(size int) bool {
	return size >= minSpectrumFFTSize && size <= maxSpectrumFFTSize && size&(size-1) == 0
}

func spectrumMagnitudes(samples []int16, size int) []float32 {
	if !validSpectrumFFTSize(size) {
		return nil
	}
	real := make([]float64, size)
	imaginary := make([]float64, size)
	for index := range real {
		if index < len(samples) {
			real[index] = float64(samples[index]) / 32768.0
		}
	}
	fftInPlace(real, imaginary)
	result := make([]float32, size/2)
	scale := 9 / math.Sqrt(2*float64(size))
	for index := range result {
		result[index] = float32(math.Log10(math.Hypot(real[index], imaginary[index])*scale + 1))
	}
	return result
}

func fftInPlace(real, imaginary []float64) {
	count := len(real)
	for index, reversed := 1, 0; index < count; index++ {
		bit := count >> 1
		for ; reversed&bit != 0; bit >>= 1 {
			reversed ^= bit
		}
		reversed ^= bit
		if index < reversed {
			real[index], real[reversed] = real[reversed], real[index]
			imaginary[index], imaginary[reversed] = imaginary[reversed], imaginary[index]
		}
	}
	for width := 2; width <= count; width <<= 1 {
		angle := -2 * math.Pi / float64(width)
		stepReal, stepImaginary := math.Cos(angle), math.Sin(angle)
		for offset := 0; offset < count; offset += width {
			currentReal, currentImaginary := 1.0, 0.0
			for index := 0; index < width/2; index++ {
				even, odd := offset+index, offset+index+width/2
				transformedReal := currentReal*real[odd] - currentImaginary*imaginary[odd]
				transformedImaginary := currentReal*imaginary[odd] + currentImaginary*real[odd]
				real[odd], imaginary[odd] = real[even]-transformedReal, imaginary[even]-transformedImaginary
				real[even], imaginary[even] = real[even]+transformedReal, imaginary[even]+transformedImaginary
				currentReal, currentImaginary = currentReal*stepReal-currentImaginary*stepImaginary, currentReal*stepImaginary+currentImaginary*stepReal
			}
		}
	}
}

func encodeFloat32LE(values []float32) string {
	bytes := make([]byte, len(values)*4)
	for index, value := range values {
		binary.LittleEndian.PutUint32(bytes[index*4:], math.Float32bits(value))
	}
	return base64.StdEncoding.EncodeToString(bytes)
}
