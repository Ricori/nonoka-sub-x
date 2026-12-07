package library

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"math"
	"math/bits"
	"math/cmplx"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/Ricori/nonoka-x/desktop/internal/managedtools"
)

// The analysis follows Aegisub's default spectrum display: 1024-point FFT and
// a linear frequency axis up to 20 kHz. The editor adds gain and colour.
const (
	spectrogramWidth   = 4096
	spectrogramHeight  = 256
	spectrogramRate    = 48000
	spectrogramFFT     = 1024
	spectrogramBins    = spectrogramFFT / 2
	spectrogramMaxFreq = 20000
	// spectrogramLead is decoded before the tile so its first windows are full.
	spectrogramLead = 0.1
	// spectrogramMaxFFTs caps the windows averaged into one column of a wide tile.
	spectrogramMaxFFTs = 8
)

type SpectrogramTileResult struct {
	URL      string  `json:"url"`
	Start    float64 `json:"start"`
	Duration float64 `json:"duration"`
	Width    int     `json:"width"`
	Height   int     `json:"height"`
}

func (s *Service) SpectrogramTile(id string, start, duration float64) (SpectrogramTileResult, error) {
	if !validID(id) || !finite(start) || !finite(duration) || start < 0 || duration < .25 || duration > 6000 {
		return SpectrogramTileResult{}, errors.New("invalid spectrogram range")
	}
	entry, err := s.entryByID(id)
	if err != nil {
		return SpectrogramTileResult{}, err
	}
	source := s.cachedPath(id)
	if source == "" {
		source = entry.SourcePath
	}
	if !fileExists(source) {
		return SpectrogramTileResult{}, errors.New("spectrogram requires local media")
	}
	if start >= entry.Duration {
		return SpectrogramTileResult{}, errors.New("spectrogram range is outside media")
	}
	// A tile cut short by the end of the media gets fewer columns, not finer ones.
	columnsPerSecond := spectrogramWidth / duration
	duration = math.Min(duration, entry.Duration-start)
	start = math.Round(start*1000) / 1000
	duration = math.Max(.001, math.Round(duration*1000)/1000)
	width := min(spectrogramWidth, max(1, int(math.Round(duration*columnsPerSecond))))

	ffmpeg, err := managedtools.Find(s.root, "ffmpeg")
	if err != nil {
		return SpectrogramTileResult{}, errors.New("ffmpeg is required to generate spectrograms")
	}
	directory := filepath.Join(s.root, "temporary", "spectrogram", id)
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return SpectrogramTileResult{}, err
	}
	output := filepath.Join(directory, fmt.Sprintf("v2-%d-%d-%d.png", int64(math.Round(start*1000)), int64(math.Round(duration*1000)), width))
	data, err := s.renderTile(output, func(part string) error {
		return renderSpectrogram(ffmpeg, source, part, start, duration, width)
	})
	if err != nil {
		return SpectrogramTileResult{}, err
	}
	return SpectrogramTileResult{
		URL:   "data:image/png;base64," + base64.StdEncoding.EncodeToString(data),
		Start: start, Duration: duration, Width: width, Height: spectrogramHeight,
	}, nil
}

func renderSpectrogram(ffmpeg, source, output string, start, duration float64, width int) error {
	from := math.Max(0, start-spectrogramLead)
	command := exec.Command(ffmpeg,
		"-v", "error", "-ss", formatFloat(from), "-t", formatFloat(start+duration+spectrogramLead-from), "-i", source,
		"-map", "0:a:0", "-vn", "-sn", "-dn",
		// first_pts keeps the picture in sync when the audio starts after the video.
		"-af", fmt.Sprintf("aresample=%d:async=1:first_pts=0", spectrogramRate),
		"-ac", "1", "-f", "s16le", "pipe:1",
	)
	configureBackgroundCommand(command)
	var stderr bytes.Buffer
	command.Stderr = &stderr
	stdout, err := command.StdoutPipe()
	if err != nil {
		return err
	}
	if err := command.Start(); err != nil {
		return err
	}
	picture, drawErr := drawSpectrogram(stdout, (start-from)*spectrogramRate, duration*spectrogramRate, width)
	_, _ = io.Copy(io.Discard, stdout)
	if err := command.Wait(); err != nil {
		message := strings.TrimSpace(stderr.String())
		if message == "" {
			message = err.Error()
		}
		return fmt.Errorf("generate spectrogram: %s", message)
	}
	if drawErr != nil {
		return fmt.Errorf("generate spectrogram: %w", drawErr)
	}
	var encoded bytes.Buffer
	if err := (&png.Encoder{CompressionLevel: png.BestSpeed}).Encode(&encoded, picture); err != nil {
		return err
	}
	return os.WriteFile(output, encoded.Bytes(), 0o600)
}

// drawSpectrogram turns mono s16le PCM into a picture of span samples from
// offset. Pixels hold the square root of the level, which keeps quiet detail.
func drawSpectrogram(pcm io.Reader, offset, span float64, width int) (*image.Gray, error) {
	picture := image.NewGray(image.Rect(0, 0, width, spectrogramHeight))
	rows := spectrogramRows()
	windows := pcmWindows{reader: bufio.NewReaderSize(pcm, 1<<16)}
	step := span / float64(width)
	count := min(spectrogramMaxFFTs, max(1, int(math.Round(step/spectrogramFFT))))
	// Aegisub's scale, with the energy the Hann window takes away put back.
	scale := 9 / math.Sqrt(2*spectrogramFFT) / math.Sqrt(3./8)
	frame := make([]complex128, spectrogramFFT)
	power := make([]float64, spectrogramBins)
	for x := range width {
		clear(power)
		for n := range count {
			center := offset + step*(float64(x)+(float64(n)+.5)/float64(count))
			if err := windows.read(int(math.Round(center))-spectrogramFFT/2, frame); err != nil {
				return nil, err
			}
			for i := range frame {
				frame[i] *= complex(hannWindow[i], 0)
			}
			fft(frame)
			for bin := range power {
				power[bin] += math.Log10(cmplx.Abs(frame[bin])*scale+1) / float64(count)
			}
		}
		for y, row := range rows {
			value := 0.0
			for _, p := range power[row[0]:row[1]] {
				value = max(value, p)
			}
			picture.Pix[(spectrogramHeight-1-y)*picture.Stride+x] = uint8(math.Sqrt(min(value, 1))*255 + .5)
		}
	}
	return picture, nil
}

// spectrogramRows lists the half-open bin range behind each row, lowest
// frequency first. The DC bin is left out.
func spectrogramRows() [spectrogramHeight][2]int {
	const top = spectrogramBins * spectrogramMaxFreq * 2 / spectrogramRate
	var rows [spectrogramHeight][2]int
	for y := range rows {
		low := 1 + y*(top-1)/spectrogramHeight
		rows[y] = [2]int{low, max(low+1, 1+(y+1)*(top-1)/spectrogramHeight)}
	}
	return rows
}

// pcmWindows hands out windows at increasing positions of a PCM stream while
// holding only one window of it in memory.
type pcmWindows struct {
	reader  *bufio.Reader
	samples [spectrogramFFT]float64
	// next is the stream position after the last sample held.
	next int
	done bool
}

func (w *pcmWindows) read(start int, into []complex128) error {
	for w.next < start+spectrogramFFT {
		var raw [2]byte
		if !w.done {
			if _, err := io.ReadFull(w.reader, raw[:]); errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				w.done, raw = true, [2]byte{}
			} else if err != nil {
				return err
			}
		}
		w.samples[w.next%spectrogramFFT] = float64(int16(binary.LittleEndian.Uint16(raw[:]))) / 32768
		w.next++
	}
	for i := range into {
		into[i] = 0
		if at := start + i; at >= 0 {
			into[i] = complex(w.samples[at%spectrogramFFT], 0)
		}
	}
	return nil
}

var hannWindow = func() (table [spectrogramFFT]float64) {
	for i := range table {
		table[i] = .5 - .5*math.Cos(2*math.Pi*float64(i)/spectrogramFFT)
	}
	return table
}()

var fftTwiddles = func() (table [spectrogramFFT / 2]complex128) {
	for i := range table {
		table[i] = cmplx.Rect(1, -2*math.Pi*float64(i)/spectrogramFFT)
	}
	return table
}()

// fft is an in-place radix-2 transform of exactly spectrogramFFT points.
func fft(a []complex128) {
	shift := 64 - bits.TrailingZeros(spectrogramFFT)
	for i := range a {
		if j := int(bits.Reverse64(uint64(i)) >> shift); j > i {
			a[i], a[j] = a[j], a[i]
		}
	}
	for size := 2; size <= len(a); size *= 2 {
		half, stride := size/2, len(a)/size
		for base := 0; base < len(a); base += size {
			for k := range half {
				odd := a[base+k+half] * fftTwiddles[k*stride]
				a[base+k+half] = a[base+k] - odd
				a[base+k] += odd
			}
		}
	}
}
