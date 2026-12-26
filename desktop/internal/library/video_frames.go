package library

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
)

// VideoFrameTimes returns normalized presentation timestamps in display order.
// The result is cached for the current source file so the editor can map a
// presented browser frame to its adjacent frame without probing during edits.
func (s *Service) VideoFrameTimes(id string) ([]float64, error) {
	timings, err := s.videoFrameTimings(id)
	if err != nil {
		return nil, err
	}
	return append([]float64(nil), timings.frameTimes...), nil
}

// VideoFrameIndex returns all timing data from one source-version snapshot.
// Aeg uses this single result for its video and audio views so they cannot mix
// frame timestamps from one file version with keyframes from another.
func (s *Service) VideoFrameIndex(id string) (VideoFrameIndexData, error) {
	timings, err := s.videoFrameTimings(id)
	if err != nil {
		return VideoFrameIndexData{}, err
	}
	return timings.publicData(), nil
}

type VideoFrameIndexData struct {
	FrameTimes           []float64 `json:"frameTimes"`
	AudioKeyframeMarkers []float64 `json:"audioKeyframeMarkers"`
	KeyframeFrameTimes   []float64 `json:"keyframeFrameTimes"`
}

func (s *Service) videoFrameTimings(id string) (videoFrameTimings, error) {
	if !validID(id) {
		return videoFrameTimings{}, errors.New("媒体标识无效")
	}
	entry, err := s.entryByID(id)
	if err != nil {
		return videoFrameTimings{}, err
	}
	if entry.AudioOnly {
		return videoFrameTimings{}, errors.New("纯音频素材没有视频帧")
	}
	source := s.cachedPath(id)
	if source == "" {
		source = entry.SourcePath
	}
	identity, err := identifyVideoFrameSource(source)
	if err != nil {
		return videoFrameTimings{}, errors.New("读取视频帧时间需要本地媒体")
	}
	cacheKey := identity.key
	return s.videoFrameData(id, cacheKey, func(ctx context.Context, reportProgress func(phase string, done int64)) (videoFrameTimings, error) {
		if cached, ok := s.readVideoFrameCache(id, identity); ok {
			currentSource, err := s.videoFrameSource(id)
			if err != nil || currentSource.key != identity.key {
				return videoFrameTimings{}, errVideoFrameSourceChanged
			}
			return cached, nil
		}
		indexer := s.frameIndexer
		if indexer == nil {
			indexer = commandVideoFrameIndexer{dataDirectory: s.root}
		}
		timings, err := indexer.Index(ctx, identity.path, reportProgress)
		if err != nil {
			if errors.Is(ctx.Err(), context.Canceled) {
				return videoFrameTimings{}, errors.New("视频帧索引已取消")
			}
			return videoFrameTimings{}, err
		}
		if err := ctx.Err(); err != nil {
			return videoFrameTimings{}, errors.New("视频帧索引已取消")
		}
		currentSource, err := s.videoFrameSource(id)
		if err != nil || currentSource.key != identity.key {
			return videoFrameTimings{}, errVideoFrameSourceChanged
		}
		if err := validateVideoFrameTimings(timings); err != nil {
			return videoFrameTimings{}, err
		}
		if err := s.writeVideoFrameCache(id, identity, timings); errors.Is(err, errVideoFrameSourceChanged) {
			return videoFrameTimings{}, err
		}
		return timings, nil
	})
}

// CancelVideoFrameIndex stops the current indexing request for this media ID.
// A completed cache entry is only installed after the full scan succeeds.
func (s *Service) CancelVideoFrameIndex(id string) error {
	if !validID(id) {
		return errors.New("媒体标识无效")
	}
	s.cacheMu.Lock()
	for _, call := range s.frameTimeCalls {
		if call.id == id {
			call.cancel()
		}
	}
	s.cacheMu.Unlock()
	return nil
}

// VideoKeyframeFrameTimes returns the presentation times of actual keyframes,
// including the first frame. It shares VideoFrameTimes' versioned ffprobe cache.
func (s *Service) VideoKeyframeFrameTimes(id string) ([]float64, error) {
	if _, err := s.VideoFrameTimes(id); err != nil {
		return nil, err
	}
	s.cacheMu.Lock()
	keyframes := append([]float64{}, s.keyframeFrameTimes[id]...)
	s.cacheMu.Unlock()
	return keyframes, nil
}

type videoFrameTimings struct {
	frameTimes           []float64 `json:"frameTimes"`
	audioKeyframeMarkers []float64 `json:"audioKeyframeMarkers"`
	keyframeFrameTimes   []float64 `json:"keyframeFrameTimes"`
}

func (timings videoFrameTimings) publicData() VideoFrameIndexData {
	return VideoFrameIndexData{
		FrameTimes:           append([]float64{}, timings.frameTimes...),
		AudioKeyframeMarkers: append([]float64{}, timings.audioKeyframeMarkers...),
		KeyframeFrameTimes:   append([]float64{}, timings.keyframeFrameTimes...),
	}
}

type videoFrameTimeCall struct {
	done    chan struct{}
	timings videoFrameTimings
	err     error
	id      string
	cancel  context.CancelFunc
}

// videoFrameData shares both completed results and an in-progress ffprobe scan
// for the same source version. The caller's media ID is still populated on a
// cache hit so VideoKeyframes works for multiple library entries for one file.
func cloneVideoFrameTimings(timings videoFrameTimings) videoFrameTimings {
	return videoFrameTimings{
		frameTimes:           append([]float64(nil), timings.frameTimes...),
		audioKeyframeMarkers: append([]float64(nil), timings.audioKeyframeMarkers...),
		keyframeFrameTimes:   append([]float64(nil), timings.keyframeFrameTimes...),
	}
}

// publishVideoTimingsForIDLocked gives each library entry its own copies of
// the timing data shared by source-version cache entries.
func (s *Service) publishVideoTimingsForIDLocked(id string, timings videoFrameTimings) {
	if s.keyframes == nil {
		s.keyframes = make(map[string][]float64)
	}
	if s.keyframeFrameTimes == nil {
		s.keyframeFrameTimes = make(map[string][]float64)
	}
	s.keyframes[id] = append([]float64(nil), timings.audioKeyframeMarkers...)
	s.keyframeFrameTimes[id] = append([]float64(nil), timings.keyframeFrameTimes...)
}

func (s *Service) cacheVideoTimingsLocked(cacheKey string, timings videoFrameTimings) {
	if s.frameTimes == nil {
		s.frameTimes = make(map[string][]float64)
	}
	if s.frameKeyframes == nil {
		s.frameKeyframes = make(map[string][]float64)
	}
	if s.frameKeyframeFrames == nil {
		s.frameKeyframeFrames = make(map[string][]float64)
	}
	s.frameTimes[cacheKey] = append([]float64(nil), timings.frameTimes...)
	s.frameKeyframes[cacheKey] = append([]float64(nil), timings.audioKeyframeMarkers...)
	s.frameKeyframeFrames[cacheKey] = append([]float64(nil), timings.keyframeFrameTimes...)
}

func (s *Service) videoFrameData(id, cacheKey string, load func(context.Context, func(string, int64)) (videoFrameTimings, error)) (videoFrameTimings, error) {
	s.cacheMu.Lock()
	if cached, ok := s.frameTimes[cacheKey]; ok {
		if markers, found := s.frameKeyframes[cacheKey]; found {
			timings := videoFrameTimings{
				frameTimes: cached, audioKeyframeMarkers: markers,
				keyframeFrameTimes: s.frameKeyframeFrames[cacheKey],
			}
			s.publishVideoTimingsForIDLocked(id, timings)
			result := cloneVideoFrameTimings(timings)
			s.cacheMu.Unlock()
			return result, nil
		}
	}
	if s.frameTimeCalls == nil {
		s.frameTimeCalls = make(map[string]*videoFrameTimeCall)
	}
	if call, found := s.frameTimeCalls[cacheKey]; found {
		s.cacheMu.Unlock()
		<-call.done
		if call.err != nil {
			return videoFrameTimings{}, call.err
		}
		s.cacheMu.Lock()
		s.publishVideoTimingsForIDLocked(id, call.timings)
		timings := cloneVideoFrameTimings(call.timings)
		s.cacheMu.Unlock()
		return timings, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	call := &videoFrameTimeCall{done: make(chan struct{}), id: id, cancel: cancel}
	s.frameTimeCalls[cacheKey] = call
	s.cacheMu.Unlock()

	timings, err := load(ctx, func(phase string, done int64) {
		s.emitMediaProgress(MediaProgress{ID: id, Stage: "frame-index", Phase: phase, Done: float64(done)})
	})
	cancel()
	s.cacheMu.Lock()
	if err == nil {
		s.cacheVideoTimingsLocked(cacheKey, timings)
		s.publishVideoTimingsForIDLocked(id, timings)
	}
	call.timings = cloneVideoFrameTimings(timings)
	call.err = err
	if s.frameTimeCalls[cacheKey] == call {
		delete(s.frameTimeCalls, cacheKey)
	}
	close(call.done)
	s.cacheMu.Unlock()
	if err != nil {
		return videoFrameTimings{}, err
	}
	return cloneVideoFrameTimings(timings), nil
}

func parseVideoFrameTimestamps(output []byte) ([]float64, error) {
	timings, err := parseVideoFrameInfo(output)
	return timings.frameTimes, err
}

func parseVideoFrameInfo(output []byte) (videoFrameTimings, error) {
	var result struct {
		Frames []struct {
			BestEffortTimestamp *string `json:"best_effort_timestamp_time"`
			PacketTimestamp     *string `json:"pkt_pts_time"`
			KeyFrame            *int    `json:"key_frame"`
		} `json:"frames"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		return videoFrameTimings{}, fmt.Errorf("解析视频帧时间：%w", err)
	}
	rawFrames := make([]float64, len(result.Frames))
	keyframes := make([]bool, len(result.Frames))
	for index, frame := range result.Frames {
		value := frame.BestEffortTimestamp
		if value == nil || strings.TrimSpace(*value) == "" {
			value = frame.PacketTimestamp
		}
		if value == nil || strings.TrimSpace(*value) == "" {
			return videoFrameTimings{}, fmt.Errorf("视频第 %d 帧缺少时间戳", index)
		}
		timestamp, err := strconv.ParseFloat(strings.TrimSpace(*value), 64)
		if err != nil || !finite(timestamp) {
			return videoFrameTimings{}, fmt.Errorf("视频第 %d 帧时间戳无效", index)
		}
		if index > 0 && timestamp < rawFrames[index-1] {
			return videoFrameTimings{}, fmt.Errorf("视频第 %d 帧时间戳早于前一帧", index)
		}
		rawFrames[index] = timestamp
		keyframes[index] = frame.KeyFrame != nil && *frame.KeyFrame != 0
	}
	return buildVideoFrameTimingsFromSlices(rawFrames, keyframes), nil
}

func buildVideoFrameTimings(frames []videoFrameTimestamp) videoFrameTimings {
	raw := make([]float64, len(frames))
	keyframes := make([]bool, len(frames))
	for index, frame := range frames {
		raw[index] = frame.time
		keyframes[index] = frame.keyframe
	}
	return buildVideoFrameTimingsFromSlices(raw, keyframes)
}

func buildVideoFrameTimingsFromSlices(rawFrames []float64, sourceKeyframes []bool) videoFrameTimings {
	frames := make([]float64, len(rawFrames))
	frameMilliseconds := make([]int64, len(rawFrames))
	audioKeyframeMarkers := make([]float64, 0)
	keyframeFrames := make([]float64, 0)
	if len(rawFrames) > 0 {
		firstMS := int64(math.Trunc(rawFrames[0] * 1000))
		for index, timestamp := range rawFrames {
			frameMS := int64(math.Trunc(timestamp*1000)) - firstMS
			if frameMS < 0 {
				frameMS = 0
			}
			frameMilliseconds[index] = frameMS
			frames[index] = float64(frameMS) / 1000
			if index < len(sourceKeyframes) && sourceKeyframes[index] {
				keyframeFrames = append(keyframeFrames, frames[index])
			}
			if index == 0 || index >= len(sourceKeyframes) || !sourceKeyframes[index] {
				continue
			}
			previousMS := frameMilliseconds[index-1]
			currentMS := frameMS
			// Aeg's vfr::TimeAtFrame(frame, START) chooses the midpoint between
			// this keyframe and the preceding frame, rounded up to milliseconds.
			markerMS := previousMS + (currentMS-previousMS+1)/2
			audioKeyframeMarkers = append(audioKeyframeMarkers, float64(markerMS)/1000)
		}
	}
	return videoFrameTimings{
		frameTimes: frames, audioKeyframeMarkers: audioKeyframeMarkers,
		keyframeFrameTimes: keyframeFrames,
	}
}
