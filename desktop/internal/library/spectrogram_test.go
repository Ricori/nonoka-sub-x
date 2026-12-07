package library

import (
	"bytes"
	"encoding/binary"
	"image"
	"math"
	"testing"
)

func pcmOf(samples int, at func(i int) float64) *bytes.Buffer {
	var buffer bytes.Buffer
	for i := range samples {
		_ = binary.Write(&buffer, binary.LittleEndian, int16(at(i)*32767))
	}
	return &buffer
}

func brightestRow(picture *image.Gray, x int) int {
	best := 0
	for y := range spectrogramHeight {
		if picture.GrayAt(x, y).Y > picture.GrayAt(x, best).Y {
			best = y
		}
	}
	return best
}

func TestDrawSpectrogramPlacesFrequenciesLinearly(t *testing.T) {
	for _, hz := range []float64{1000, 5000, 10000, 15000} {
		pcm := pcmOf(spectrogramRate, func(i int) float64 { return .05 * math.Sin(2*math.Pi*hz*float64(i)/spectrogramRate) })
		picture, err := drawSpectrogram(pcm, 0, spectrogramRate, 100)
		if err != nil {
			t.Fatal(err)
		}
		want := spectrogramHeight * (1 - hz/spectrogramMaxFreq)
		if got := brightestRow(picture, 50); math.Abs(float64(got)-want) > 3 {
			t.Errorf("%v Hz is at row %d; want about %.0f", hz, got, want)
		}
	}
}

func TestDrawSpectrogramPlacesSoundInTime(t *testing.T) {
	const offset = spectrogramRate / 10
	// A click 0.5 s into the picture; the stream ends before the picture does.
	pcm := pcmOf(offset+spectrogramRate*3/4, func(i int) float64 {
		if i == offset+spectrogramRate/2 {
			return 1
		}
		return 0
	})
	picture, err := drawSpectrogram(pcm, offset, spectrogramRate, 400)
	if err != nil {
		t.Fatal(err)
	}
	first, last := -1, -1
	for x := range 400 {
		if picture.GrayAt(x, 128).Y > 0 {
			if first < 0 {
				first = x
			}
			last = x
		}
	}
	// One 21 ms window wide at 2.5 ms a column, centred on the click.
	if center := float64(first+last) / 2; first < 0 || math.Abs(center-199.5) > 1 || last-first > 9 {
		t.Fatalf("click covers columns %d-%d; want up to 9 around 200", first, last)
	}
}

func TestDrawSpectrogramAveragesWideColumns(t *testing.T) {
	tone := func(i int) float64 { return .05 * math.Sin(2*math.Pi*3000*float64(i)/spectrogramRate) }
	levels := map[int]uint8{}
	for _, width := range []int{4, 400} {
		picture, err := drawSpectrogram(pcmOf(spectrogramRate*2, tone), 0, spectrogramRate*2, width)
		if err != nil {
			t.Fatal(err)
		}
		levels[width] = picture.GrayAt(width/2, brightestRow(picture, width/2)).Y
	}
	if diff := int(levels[4]) - int(levels[400]); diff < -3 || diff > 3 {
		t.Fatalf("brightness depends on zoom: %v", levels)
	}
}
