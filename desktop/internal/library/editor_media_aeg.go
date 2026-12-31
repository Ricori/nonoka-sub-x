package library

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/Ricori/nonoka-x/desktop/internal/managedtools"
)

// FrameCompositor burns an editor's already output-time-mapped ASS into one
// decoded presentation frame. Aeg supplies the pinned VSFilterMod renderer.
type FrameCompositor func(width, height int, seconds float64, frame []byte) ([]byte, error)
type AegRendererFactory func() (FrameCompositor, func(), error)

type aegFrameSample struct {
	frameIndex int
	seconds    float64
	duration   float64
}

// ExportAegVideoPieces renders and encodes the current Aeg ASS snapshot. The
// package function keeps the callback out of Wails' service binding surface.
func ExportAegVideoPieces(
	service *Service,
	id, defaultName string,
	pieces []Range,
	crf int,
	preset string,
	scaleH int,
	abr, container string,
	gpu bool,
	prepareRenderer AegRendererFactory,
) (ExportResult, error) {
	if service == nil || prepareRenderer == nil {
		return ExportResult{}, errors.New("Aeg video compositor is unavailable")
	}
	return service.exportAegVideoPieces(id, defaultName, pieces, crf, preset, scaleH, abr, container, gpu, prepareRenderer)
}

func (s *Service) exportAegVideoPieces(
	id, defaultName string,
	pieces []Range,
	crf int,
	preset string,
	scaleH int,
	abr, container string,
	gpu bool,
	prepareRenderer AegRendererFactory,
) (ExportResult, error) {
	if !validID(id) || len(pieces) == 0 || prepareRenderer == nil {
		return ExportResult{}, errors.New("invalid Aeg video export request")
	}
	entry, err := s.entryByID(id)
	if err != nil {
		return ExportResult{}, err
	}
	if entry.AudioOnly {
		return ExportResult{}, errAudioOnlyExport
	}
	videoSource := s.cachedPath(id)
	if videoSource == "" {
		videoSource = entry.SourcePath
	}
	if !fileExists(videoSource) {
		return ExportResult{}, errors.New("local media is unavailable")
	}
	pieces = joinPieces(normalizePieces(pieces, entry.Duration))
	if len(pieces) == 0 {
		return ExportResult{}, errors.New("video export range is empty")
	}
	if crf < 0 || crf > 51 {
		crf = 21
	}
	if !editorExportPresets[preset] {
		preset = "medium"
	}
	if scaleH != 0 && (scaleH < 240 || scaleH > 4320) {
		scaleH = 0
	}
	format := exportContainerFor(container)
	audioSource := exportAudioSource(entry, videoSource)
	audioArgs := editorExportAudioArgs(abr, format, len(pieces) > 1)

	ctx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	if s.exportCancels == nil {
		s.exportCancels = make(map[string]context.CancelFunc)
	}
	if _, running := s.exportCancels[id]; running {
		s.mu.Unlock()
		cancel()
		return ExportResult{}, errors.New("video export is already running")
	}
	s.exportCancels[id] = cancel
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.exportCancels, id)
		s.mu.Unlock()
		cancel()
	}()
	composite, closeRenderer, err := prepareRenderer()
	if err != nil {
		return ExportResult{}, err
	}
	if closeRenderer != nil {
		defer closeRenderer()
	}
	if composite == nil {
		return ExportResult{}, errors.New("Aeg video compositor is unavailable")
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return ExportResult{}, errors.New("已取消")
	}

	app, window := s.exportDialogWindow()
	if app == nil || window == nil {
		return ExportResult{}, errors.New("application window is not ready")
	}
	name := strings.TrimSpace(filepath.Base(defaultName))
	if name == "" || name == "." {
		name = strings.TrimSuffix(entry.Title, filepath.Ext(entry.Title)) + " - 字幕"
	}
	name = exportFileName(name, format)
	output, err := app.Dialog.SaveFile().SetFilename(name).AddFilter(format.label, "*"+format.ext).AttachToWindow(window).PromptForSingleSelection()
	if dialogCancelled(err) {
		err = nil
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return ExportResult{}, errors.New("已取消")
	}
	if err != nil || output == "" {
		return ExportResult{}, err
	}
	if !strings.EqualFold(filepath.Ext(output), format.ext) {
		output += format.ext
	}
	if samePath(videoSource, output) || samePath(audioSource, output) {
		return ExportResult{}, errors.New("export destination must not overwrite source video")
	}

	ffmpeg, err := managedtools.Find(s.root, "ffmpeg")
	if err != nil {
		return ExportResult{}, errors.New("ffmpeg is required to export embedded subtitles")
	}
	work, err := os.MkdirTemp(filepath.Join(s.root, "temporary"), "aeg-export-")
	if err != nil {
		if mkErr := os.MkdirAll(filepath.Join(s.root, "temporary"), 0o700); mkErr != nil {
			return ExportResult{}, mkErr
		}
		work, err = os.MkdirTemp(filepath.Join(s.root, "temporary"), "aeg-export-")
	}
	if err != nil {
		return ExportResult{}, err
	}
	defer os.RemoveAll(work)

	frameTimes, err := s.VideoFrameTimes(id)
	if err != nil {
		return ExportResult{}, err
	}
	info := ProbeExportSource(s, id)
	if info.Width <= 0 || info.Height <= 0 {
		return ExportResult{}, errors.New("video dimensions are unavailable")
	}
	samples, err := planAegFrameSamples(frameTimes, pieces)
	if err != nil {
		return ExportResult{}, err
	}
	framesDirectory := filepath.Join(work, "frames")
	if err := os.MkdirAll(framesDirectory, 0o700); err != nil {
		return ExportResult{}, err
	}
	manifest := filepath.Join(work, "frames.ffconcat")
	if err := s.renderAegFrames(ctx, ffmpeg, work, videoSource, framesDirectory, manifest,
		info.Width, info.Height, frameTimes, samples, pieces, composite, "exp_"+id); err != nil {
		return ExportResult{}, err
	}

	hasAudio := false
	if s.prober != nil {
		if metadata, probeErr := s.prober.Probe(ctx, audioSource); probeErr == nil {
			hasAudio = metadata.HasAudio
		}
	}
	if !hasAudio {
		if source, _, ok := s.probeExportSource(audioSource); ok {
			hasAudio = source.HasAudio
		}
	}
	if err := writeAegAudioGraph(work, pieces, hasAudio); err != nil {
		return ExportResult{}, err
	}

	partial := output + ".part" + format.ext
	jobID := "exp_" + id
	duration := piecesDuration(pieces)
	var used exportEncoder
	var failures []string
	for _, encoder := range s.exportEncoders(gpu) {
		if err := ctx.Err(); err != nil {
			return ExportResult{}, errors.New("已取消")
		}
		_ = os.Remove(partial)
		s.emitMediaProgress(MediaProgress{ID: jobID, Stage: "export", Phase: "encode", Total: duration, Encoder: encoder.label, Output: output})
		args := buildAegEditorExportArgs(aegEditorExportJob{
			manifest: "frames.ffconcat", audio: audioSource, pieces: pieces, hasAudio: hasAudio,
			scaleH: scaleH, crf: crf, preset: preset, encoder: encoder, audioArgs: audioArgs,
			container: format, output: partial, duration: duration,
		})
		runErr := s.runEditorExport(ctx, ffmpeg, work, args, duration, jobID, encoder.label)
		if runErr == nil {
			used = encoder
			break
		}
		_ = os.Remove(partial)
		if errors.Is(ctx.Err(), context.Canceled) {
			return ExportResult{}, errors.New("已取消")
		}
		message := runErr.Error()
		if format.name == "mp4" && abr == "copy" && strings.Contains(message, "not currently supported in container") {
			return ExportResult{}, errors.New("源音轨的编码放不进 MP4，请改用 MKV 容器，或改为重新编码音频")
		}
		failures = append(failures, encoder.label+": "+message)
	}
	if used.args == nil {
		return ExportResult{}, fmt.Errorf("export video: %s", strings.TrimPrefix(failures[len(failures)-1], softwareExportEncoder.label+": "))
	}
	s.rememberExportEncoder(used)
	s.emitMediaProgress(MediaProgress{ID: jobID, Stage: "export", Phase: "encode", Done: duration, Total: duration, Encoder: used.label})
	if err := os.Rename(partial, output); err != nil {
		_ = os.Remove(partial)
		return ExportResult{}, err
	}
	stat, err := os.Stat(output)
	if err != nil {
		return ExportResult{}, err
	}
	return ExportResult{Path: output, Size: stat.Size(), Encoder: used.label}, nil
}

func planAegFrameSamples(frameTimes []float64, pieces []Range) ([]aegFrameSample, error) {
	if len(frameTimes) == 0 || len(pieces) == 0 {
		return nil, errors.New("video frame index is empty")
	}
	samples := make([]aegFrameSample, 0)
	outputOffset := 0.0
	for _, piece := range pieces {
		if !finite(piece.T0) || !finite(piece.T1) || piece.T0 < 0 || piece.T1 <= piece.T0 {
			return nil, errors.New("invalid Aeg video export range")
		}
		first := sort.SearchFloat64s(frameTimes, piece.T0)
		if first == len(frameTimes) {
			first = len(frameTimes) - 1
		} else if frameTimes[first] > piece.T0 && first > 0 {
			first--
		}
		added := false
		for index := first; index < len(frameTimes) && frameTimes[index] < piece.T1; index++ {
			start := math.Max(piece.T0, frameTimes[index])
			end := piece.T1
			if index+1 < len(frameTimes) {
				end = math.Min(end, frameTimes[index+1])
			}
			if end <= start {
				continue
			}
			samples = append(samples, aegFrameSample{
				frameIndex: index,
				seconds:    outputOffset + start - piece.T0,
				duration:   end - start,
			})
			added = true
		}
		if !added {
			return nil, errors.New("video export range contains no decoded frames")
		}
		outputOffset += piece.T1 - piece.T0
	}
	return samples, nil
}

// Each PNG otherwise opens at 25 fps, rounding distinct presentation times
// onto the same tick before the encoder sees them. Match the millisecond
// precision of VideoFrameTimes, including the repeated end marker.
func writeAegFrameFile(out io.Writer, path string) error {
	_, err := fmt.Fprintf(out, "file 'frames/%s'\noption framerate 1000\n", filepath.Base(path))
	return err
}

func (s *Service) renderAegFrames(
	ctx context.Context,
	ffmpeg, work, source, framesDirectory, manifest string,
	width, height int,
	frameTimes []float64,
	samples []aegFrameSample,
	pieces []Range,
	composite FrameCompositor,
	jobID string,
) error {
	frameBytes64 := int64(width) * int64(height) * 4
	if width <= 0 || height <= 0 || frameBytes64 <= 0 || frameBytes64 > int64(int(^uint(0)>>1)) {
		return errors.New("invalid video frame dimensions")
	}
	frameBytes := int(frameBytes64)
	frameIndex := 0
	framePath := func(index int) string { return filepath.Join(framesDirectory, fmt.Sprintf("frame-%08d.png", index)) }
	manifestFile, err := os.Create(manifest)
	if err != nil {
		return err
	}
	defer manifestFile.Close()
	output := bufio.NewWriterSize(manifestFile, 64<<10)
	if _, err := output.WriteString("ffconcat version 1.0\n"); err != nil {
		return err
	}

	decodeCtx, decodeCancel := context.WithCancel(ctx)
	defer decodeCancel()
	command := exec.CommandContext(decodeCtx, ffmpeg,
		"-v", "error", "-i", source,
		"-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "bgr0", "-f", "rawvideo", "pipe:1",
	)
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
	defer stdout.Close()
	commandWaited := false
	defer func() {
		if !commandWaited {
			decodeCancel()
			_ = command.Wait()
		}
	}()
	frame := make([]byte, frameBytes)
	sampleIndex, rendered := 0, 0
	lastOutputPath := ""
	totalDuration := piecesDuration(pieces)
	for {
		_, readErr := io.ReadFull(stdout, frame)
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			if errors.Is(ctx.Err(), context.Canceled) {
				return errors.New("已取消")
			}
			return fmt.Errorf("decode source video frame: %w", readErr)
		}
		if frameIndex >= len(frameTimes) {
			return errors.New("decoded video frame count differs from the indexed source")
		}
		for sampleIndex < len(samples) && samples[sampleIndex].frameIndex == frameIndex {
			if err := ctx.Err(); err != nil {
				return errors.New("已取消")
			}
			composited, renderErr := composite(width, height, samples[sampleIndex].seconds, frame)
			if renderErr != nil {
				return fmt.Errorf("VSFilterMod frame composition: %w", renderErr)
			}
			if len(composited) != frameBytes {
				return errors.New("VSFilterMod returned an invalid video frame")
			}
			lastOutputPath = framePath(rendered)
			if err := writeBGRXPNG(lastOutputPath, width, height, composited); err != nil {
				return err
			}
			if err := writeAegFrameFile(output, lastOutputPath); err != nil {
				return err
			}
			if _, err := fmt.Fprintf(output, "duration %s\n", formatConcatDuration(samples[sampleIndex].duration)); err != nil {
				return err
			}
			rendered++
			sampleIndex++
			done := min(totalDuration, samples[sampleIndex-1].seconds+samples[sampleIndex-1].duration)
			s.emitMediaProgress(MediaProgress{ID: jobID, Stage: "export", Phase: "render", Done: done, Total: totalDuration})
		}
		if sampleIndex < len(samples) && samples[sampleIndex].frameIndex < frameIndex {
			return errors.New("video frame index is not in presentation order")
		}
		frameIndex++
	}
	commandErr := command.Wait()
	commandWaited = true
	if commandErr != nil {
		return fmt.Errorf("decode source video: %s", strings.TrimSpace(stderr.String()))
	}
	if frameIndex != len(frameTimes) || sampleIndex != len(samples) || rendered == 0 {
		return errors.New("decoded video frame count differs from the indexed source")
	}
	if lastOutputPath == "" {
		return errors.New("video export range contains no decoded frames")
	}
	if err := writeAegFrameFile(output, lastOutputPath); err != nil {
		return err
	}
	if err := output.Flush(); err != nil {
		return err
	}
	return manifestFile.Close()
}

func writeBGRXPNG(path string, width, height int, bgrx []byte) error {
	frame := image.NewRGBA(image.Rect(0, 0, width, height))
	for source, destination := 0, 0; source < len(bgrx); source, destination = source+4, destination+4 {
		frame.Pix[destination] = bgrx[source+2]
		frame.Pix[destination+1] = bgrx[source+1]
		frame.Pix[destination+2] = bgrx[source]
		frame.Pix[destination+3] = 0xff
	}
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	if err := png.Encode(file, frame); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

func formatConcatDuration(seconds float64) string {
	return strconv.FormatFloat(seconds, 'f', 6, 64)
}

type aegEditorExportJob struct {
	manifest  string
	audio     string
	pieces    []Range
	hasAudio  bool
	scaleH    int
	crf       int
	preset    string
	encoder   exportEncoder
	audioArgs []string
	container exportContainer
	output    string
	duration  float64
}

func writeAegAudioGraph(work string, pieces []Range, hasAudio bool) error {
	if !hasAudio || len(pieces) == 1 {
		return nil
	}
	var graph strings.Builder
	inputs := strings.Builder{}
	for index, piece := range pieces {
		length := piece.T1 - piece.T0
		fade := math.Min(joinFadeSeconds, length/4)
		fmt.Fprintf(&graph,
			"[1:a]atrim=start=%s:end=%s,asetpts=PTS-STARTPTS,apad=whole_dur=%s,afade=t=in:d=%s,afade=t=out:st=%s:d=%s[a%d];",
			formatFloat(piece.T0), formatFloat(piece.T1), formatFloat(length), formatFloat(fade), formatFloat(length-fade), formatFloat(fade), index)
		fmt.Fprintf(&inputs, "[a%d]", index)
	}
	fmt.Fprintf(&graph, "%sconcat=n=%d:v=0:a=1[ac]", inputs.String(), len(pieces))
	return os.WriteFile(filepath.Join(work, "audio_graph.txt"), []byte(graph.String()), 0o600)
}

func buildAegEditorExportArgs(job aegEditorExportJob) []string {
	args := []string{"-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", job.manifest}
	if job.audio != "" && job.hasAudio {
		if len(job.pieces) == 1 {
			args = append(args, "-ss", formatFloat(job.pieces[0].T0), "-t", formatFloat(job.pieces[0].T1-job.pieces[0].T0), "-i", job.audio)
		} else {
			args = append(args, "-i", job.audio, "-/filter_complex", "audio_graph.txt")
		}
	}
	if job.scaleH > 0 {
		args = append(args, "-vf", fmt.Sprintf("scale=-2:%d,setsar=1", job.scaleH))
	}
	args = append(args, "-fps_mode", "vfr", "-map", "0:v:0")
	if job.audio != "" && job.hasAudio {
		if len(job.pieces) > 1 {
			args = append(args, "-map", "[ac]")
		} else {
			audioMap := "1:a:0?"
			if job.container.allAudio {
				audioMap = "1:a?"
			}
			args = append(args, "-map", audioMap)
		}
	}
	encoder := job.encoder
	if encoder.args == nil {
		encoder = softwareExportEncoder
	}
	// Preserve reordered PTS/DTS. The repeated end marker is excluded by -t,
	// so the last packet must fill the remaining decode timeline explicitly.
	end := "round(" + formatConcatDuration(job.duration) + "/TB)+STARTDTS"
	durations := `if(gt(NEXT_DTS\,DTS)\,NEXT_DTS-DTS\,` + end + "-DTS)"
	args = append(args, "-bsf:v", "setts=pts=PTS:dts=DTS:duration="+durations)
	args = append(args, "-sn", "-dn")
	args = append(args, encoder.args(job.crf, job.preset)...)
	args = append(args, job.audioArgs...)
	args = append(args, "-t", formatConcatDuration(job.duration), "-f", job.container.muxer,
		"-progress", "pipe:1", "-nostats", job.output)
	return args
}
