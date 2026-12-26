package library

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/managedtools"
)

const videoFrameIndexSchema = 1

var errVideoFrameSourceChanged = errors.New("视频来源在读取过程中发生变化")

type videoFrameSourceIdentity struct {
	path       string
	size       int64
	modifiedAt int64
	key        string
}

type persistedVideoFrameTimings struct {
	Schema               int       `json:"schema"`
	SourcePath           string    `json:"sourcePath"`
	Size                 int64     `json:"size"`
	ModifiedAt           int64     `json:"modifiedAt"`
	FrameTimes           []float64 `json:"frameTimes"`
	AudioKeyframeMarkers []float64 `json:"audioKeyframeMarkers"`
	KeyframeFrameTimes   []float64 `json:"keyframeFrameTimes"`
}

type videoFrameIndexer interface {
	Index(context.Context, string, func(phase string, done int64)) (videoFrameTimings, error)
}

type commandVideoFrameIndexer struct {
	dataDirectory string
}

type videoFrameIndexStream struct {
	CodecName  string `json:"codec_name"`
	FrameCount string `json:"nb_frames"`
}

type videoFrameIndexProbe struct {
	Streams []videoFrameIndexStream `json:"streams"`
	Format  struct {
		Name string `json:"format_name"`
	} `json:"format"`
}

type videoPacketTimestamp struct {
	time     float64
	keyframe bool
}

type videoFrameTimestamp struct {
	time     float64
	keyframe bool
}

func identifyVideoFrameSource(path string) (videoFrameSourceIdentity, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return videoFrameSourceIdentity{}, err
	}
	absolute = filepath.Clean(absolute)
	info, err := os.Stat(absolute)
	if err != nil || !info.Mode().IsRegular() {
		return videoFrameSourceIdentity{}, errors.New("视频来源不可用")
	}
	identityPath := absolute
	if runtime.GOOS == "windows" {
		identityPath = strings.ToLower(identityPath)
	}
	version := fmt.Sprintf("%s\n%d\n%d", identityPath, info.Size(), info.ModTime().UnixNano())
	digest := sha256.Sum256([]byte(version))
	return videoFrameSourceIdentity{
		path: absolute, size: info.Size(), modifiedAt: info.ModTime().UnixNano(),
		key: hex.EncodeToString(digest[:]),
	}, nil
}

func (s *Service) videoFrameSource(id string) (videoFrameSourceIdentity, error) {
	entry, err := s.entryByID(id)
	if err != nil {
		return videoFrameSourceIdentity{}, err
	}
	source := s.cachedPath(id)
	if source == "" {
		source = entry.SourcePath
	}
	return identifyVideoFrameSource(source)
}

func (s *Service) frameIndexDirectory() string {
	return filepath.Join(s.cacheDirectory(), "frame-index")
}

func (s *Service) frameIndexPath(id string, identity videoFrameSourceIdentity) string {
	return filepath.Join(s.frameIndexDirectory(), id, identity.key+".json")
}

func (s *Service) readVideoFrameCache(id string, identity videoFrameSourceIdentity) (videoFrameTimings, bool) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	path := s.frameIndexPath(id, identity)
	data, err := os.ReadFile(path)
	if err != nil {
		return videoFrameTimings{}, false
	}
	var cached persistedVideoFrameTimings
	if json.Unmarshal(data, &cached) != nil || cached.Schema != videoFrameIndexSchema ||
		filepath.Clean(cached.SourcePath) != identity.path || cached.Size != identity.size ||
		cached.ModifiedAt != identity.modifiedAt || validateVideoFrameTimings(cached.timings()) != nil {
		_ = os.Remove(path)
		return videoFrameTimings{}, false
	}
	now := time.Now()
	_ = os.Chtimes(path, now, now)
	return cached.timings(), true
}

func (s *Service) writeVideoFrameCache(id string, identity videoFrameSourceIdentity, timings videoFrameTimings) error {
	if err := validateVideoFrameTimings(timings); err != nil {
		return err
	}
	data, err := json.Marshal(persistedVideoFrameTimings{
		Schema: videoFrameIndexSchema, SourcePath: identity.path, Size: identity.size,
		ModifiedAt: identity.modifiedAt, FrameTimes: timings.frameTimes,
		AudioKeyframeMarkers: timings.audioKeyframeMarkers, KeyframeFrameTimes: timings.keyframeFrameTimes,
	})
	if err != nil {
		return err
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	directory := filepath.Dir(s.frameIndexPath(id, identity))
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return err
	}
	currentSource, err := s.videoFrameSource(id)
	if err != nil || currentSource.key != identity.key {
		return errVideoFrameSourceChanged
	}
	temporary, err := os.CreateTemp(directory, ".frame-index-*.part")
	if err != nil {
		return err
	}
	name := temporary.Name()
	defer os.Remove(name)
	if err := temporary.Chmod(0o600); err != nil {
		_ = temporary.Close()
		return err
	}
	if _, err := temporary.Write(append(data, '\n')); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	path := s.frameIndexPath(id, identity)
	// Windows does not replace an existing destination with os.Rename. A valid
	// cache is returned before this point; an invalid one has already been
	// removed, so removing a concurrent stale copy is safe for this source key.
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return os.Rename(name, path)
}

func (cached persistedVideoFrameTimings) timings() videoFrameTimings {
	return cloneVideoFrameTimings(videoFrameTimings{
		frameTimes: cached.FrameTimes, audioKeyframeMarkers: cached.AudioKeyframeMarkers,
		keyframeFrameTimes: cached.KeyframeFrameTimes,
	})
}

func validateVideoFrameTimings(timings videoFrameTimings) error {
	if len(timings.frameTimes) == 0 {
		return errors.New("视频帧时间表为空")
	}
	validateOrdered := func(values []float64, minimum, maximum float64) error {
		previous := math.Inf(-1)
		for _, value := range values {
			if !finite(value) || value < previous || value < minimum || value > maximum {
				return errors.New("视频帧时间表无效")
			}
			previous = value
		}
		return nil
	}
	if err := validateOrdered(timings.frameTimes, 0, math.MaxFloat64); err != nil {
		return err
	}
	last := timings.frameTimes[len(timings.frameTimes)-1]
	if err := validateOrdered(timings.keyframeFrameTimes, 0, last); err != nil {
		return err
	}
	if err := validateOrdered(timings.audioKeyframeMarkers, 0, last); err != nil {
		return err
	}
	return nil
}

func (indexer commandVideoFrameIndexer) Index(ctx context.Context, source string, reportProgress func(phase string, done int64)) (videoFrameTimings, error) {
	probe, err := managedtools.Find(indexer.dataDirectory, "ffprobe")
	if err != nil {
		return videoFrameTimings{}, errors.New("读取视频帧时间需要 ffprobe")
	}
	stream, probeErr := inspectVideoFrameIndex(ctx, probe, source)
	if ctx.Err() != nil {
		return videoFrameTimings{}, errors.New("视频帧索引已取消")
	}
	if probeErr == nil && stream.supportsPacketIndex() {
		packets, err := scanVideoPacketTimestamps(ctx, probe, source, reportProgress)
		if err == nil {
			if timings, ok := videoFrameTimingsFromPackets(packets, stream.videoStream().FrameCount); ok {
				return timings, nil
			}
		}
		if ctx.Err() != nil {
			return videoFrameTimings{}, errors.New("视频帧索引已取消")
		}
	}
	return scanDecodedVideoFrameTimestamps(ctx, probe, source, reportProgress)
}

func inspectVideoFrameIndex(ctx context.Context, probe, source string) (videoFrameIndexProbe, error) {
	command := exec.CommandContext(ctx, probe, "-v", "error", "-select_streams", "v:0", "-show_streams", "-show_format",
		"-show_entries", "stream=codec_name,nb_frames:format=format_name", "-of", "json", source)
	configureMediaCommand(command)
	output, err := command.Output()
	if err != nil {
		return videoFrameIndexProbe{}, err
	}
	var result videoFrameIndexProbe
	if err := json.Unmarshal(output, &result); err != nil {
		return videoFrameIndexProbe{}, err
	}
	return result, nil
}

func (probe videoFrameIndexProbe) supportsPacketIndex() bool {
	frameCount, err := strconv.ParseInt(strings.TrimSpace(probe.videoStream().FrameCount), 10, 64)
	if err != nil || frameCount < 1 || probe.videoStream().CodecName != "h264" {
		return false
	}
	for _, format := range strings.Split(probe.Format.Name, ",") {
		switch strings.TrimSpace(format) {
		case "mov", "mp4", "m4a", "3gp", "3g2", "mj2":
			return true
		}
	}
	return false
}

func (probe videoFrameIndexProbe) videoStream() videoFrameIndexStream {
	if len(probe.Streams) == 0 {
		return videoFrameIndexStream{}
	}
	return probe.Streams[0]
}

func scanVideoPacketTimestamps(ctx context.Context, probe, source string, reportProgress func(string, int64)) ([]videoPacketTimestamp, error) {
	packets := make([]videoPacketTimestamp, 0)
	err := scanFFprobeCompact(ctx, probe, source,
		[]string{"-v", "error", "-select_streams", "v:0", "-show_packets", "-show_entries", "packet=pts_time,flags", "-of", "compact=p=0:nk=0"},
		"packets", reportProgress, func(line string) error {
			fields := parseFFprobeCompactFields(line)
			rawTime, ok := fields["pts_time"]
			if !ok || strings.TrimSpace(rawTime) == "" || strings.TrimSpace(rawTime) == "N/A" {
				return errors.New("视频数据包缺少 PTS")
			}
			timestamp, err := strconv.ParseFloat(strings.TrimSpace(rawTime), 64)
			flags, hasFlags := fields["flags"]
			if err != nil || !finite(timestamp) || !hasFlags || flags == "" {
				return errors.New("视频数据包时间或关键帧标志无效")
			}
			packets = append(packets, videoPacketTimestamp{time: timestamp, keyframe: strings.Contains(flags, "K")})
			return nil
		})
	if err != nil {
		return nil, err
	}
	return packets, nil
}

func videoFrameTimingsFromPackets(packets []videoPacketTimestamp, expectedCount string) (videoFrameTimings, bool) {
	frameCount, err := strconv.ParseInt(strings.TrimSpace(expectedCount), 10, 64)
	if err != nil || frameCount < 1 || int64(len(packets)) != frameCount {
		return videoFrameTimings{}, false
	}
	sort.Slice(packets, func(left, right int) bool { return packets[left].time < packets[right].time })
	frames := make([]videoFrameTimestamp, len(packets))
	for index, packet := range packets {
		if index > 0 && packet.time <= packets[index-1].time {
			return videoFrameTimings{}, false
		}
		frames[index] = videoFrameTimestamp{time: packet.time, keyframe: packet.keyframe}
	}
	return buildVideoFrameTimings(frames), true
}

func scanDecodedVideoFrameTimestamps(ctx context.Context, probe, source string, reportProgress func(string, int64)) (videoFrameTimings, error) {
	frames := make([]videoFrameTimestamp, 0)
	err := scanFFprobeCompact(ctx, probe, source,
		[]string{"-v", "error", "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=best_effort_timestamp_time,pkt_pts_time,key_frame", "-of", "compact=p=0:nk=0"},
		"frames", reportProgress, func(line string) error {
			fields := parseFFprobeCompactFields(line)
			rawTime, ok := fields["best_effort_timestamp_time"]
			if !ok || strings.TrimSpace(rawTime) == "" || strings.TrimSpace(rawTime) == "N/A" {
				rawTime, ok = fields["pkt_pts_time"]
			}
			if !ok || strings.TrimSpace(rawTime) == "" || strings.TrimSpace(rawTime) == "N/A" {
				return fmt.Errorf("视频第 %d 帧缺少时间戳", len(frames))
			}
			timestamp, err := strconv.ParseFloat(strings.TrimSpace(rawTime), 64)
			if err != nil || !finite(timestamp) {
				return fmt.Errorf("视频第 %d 帧时间戳无效", len(frames))
			}
			keyframe, _ := strconv.Atoi(strings.TrimSpace(fields["key_frame"]))
			frames = append(frames, videoFrameTimestamp{time: timestamp, keyframe: keyframe != 0})
			return nil
		})
	if err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return videoFrameTimings{}, errors.New("视频帧索引已取消")
		}
		return videoFrameTimings{}, fmt.Errorf("读取视频帧时间：%w", err)
	}
	for index := 1; index < len(frames); index++ {
		if frames[index].time < frames[index-1].time {
			return videoFrameTimings{}, fmt.Errorf("视频第 %d 帧时间戳早于前一帧", index)
		}
	}
	return buildVideoFrameTimings(frames), nil
}

func scanFFprobeCompact(ctx context.Context, probe, source string, args []string, phase string,
	reportProgress func(string, int64), consume func(string) error) error {
	command := exec.CommandContext(ctx, probe, append(args, source)...)
	configureMediaCommand(command)
	stdout, err := command.StdoutPipe()
	if err != nil {
		return err
	}
	var stderr bytes.Buffer
	command.Stderr = &stderr
	if err := command.Start(); err != nil {
		return err
	}
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 4096), 64*1024)
	var count int64
	lastReport := time.Now()
	var consumeErr error
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if consumeErr = consume(line); consumeErr != nil {
			_ = command.Process.Kill()
			break
		}
		count++
		if reportProgress != nil && (count%100 == 0 || time.Since(lastReport) >= 250*time.Millisecond) {
			reportProgress(phase, count)
			lastReport = time.Now()
		}
	}
	scanErr := scanner.Err()
	waitErr := command.Wait()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if consumeErr != nil {
		return consumeErr
	}
	if scanErr != nil {
		return scanErr
	}
	if waitErr != nil {
		message := strings.TrimSpace(stderr.String())
		if message != "" {
			return fmt.Errorf("ffprobe: %s", message)
		}
		return waitErr
	}
	if reportProgress != nil && count > 0 {
		reportProgress(phase, count)
	}
	return nil
}

func parseFFprobeCompactFields(line string) map[string]string {
	fields := make(map[string]string)
	for _, part := range strings.Split(line, "|") {
		key, value, found := strings.Cut(part, "=")
		if found {
			fields[key] = value
		}
	}
	return fields
}
