//go:build windows && amd64

package aegsubtitles

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const representativeAegRendererASS = "" +
	"[Script Info]\nScriptType: v4.00+\nPlayResX: 640\nPlayResY: 360\nWrapStyle: 2\nScaledBorderAndShadow: yes\n" +
	"\n[V4+ Styles]\n" +
	"Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n" +
	"Style: Default,Arial,42,&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,24,24,20,1\n" +
	"\n[Events]\n" +
	"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
	"Dialogue: 0,0:00:00.00,0:00:04.00,Default,,0,0,0,,Ordinary subtitle\n" +
	"Dialogue: 1,0:00:00.00,0:00:04.00,Default,,0,0,0,,{\\an7\\pos(120,160)\\clip(100,140,520,260)\\c&H00A0FF&}Position and clip\n" +
	"Dialogue: 2,0:00:00.00,0:00:04.00,Default,,0,0,0,,{\\an8\\pos(320,310)\\k40\\k40\\k40\\k40}Karaoke sample\n"

func TestVSFilterModPublicPreviewAndBGRXCompositeUseSameFrame(t *testing.T) {
	dllPath := os.Getenv("AEG_VSFILTERMOD_TEST_DLL")
	if dllPath == "" {
		dllPath = filepath.Join("..", "app", "bundled", "nonoka_x", "subtitle-renderer", "windows-amd64", "VSFilterMod.dll")
		if _, err := os.Stat(dllPath); err != nil {
			dllPath = filepath.Join("..", "..", "build", "resources", "subtitle-renderer", "windows-amd64", "VSFilterMod.dll")
		}
	}
	if _, err := os.Stat(dllPath); err != nil {
		t.Fatalf("fixed VSFilterMod fixture is unavailable: %v", err)
	}
	t.Logf("using fixed renderer DLL: %s", dllPath)
	service := NewService()
	SetRendererResource(service, dllPath)
	sessionID, err := service.OpenRenderer(representativeAegRendererASS)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if closeErr := service.CloseRenderer(sessionID); closeErr != nil {
			t.Errorf("close fixed VSFilterMod renderer session: %v", closeErr)
		}
	})

	const width, height = 640, 360
	const at = 2.0
	const baseR, baseG, baseB = 37, 101, 211
	earlyOverlayURL, err := service.RenderOverlay(sessionID, width, height, 0.2)
	if err != nil {
		t.Fatal(err)
	}
	earlyOverlayBytes, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(earlyOverlayURL, "data:image/png;base64,"))
	if err != nil {
		t.Fatalf("decode early-time preview PNG URL: %v", err)
	}
	earlyOverlayImage, err := png.Decode(bytes.NewReader(earlyOverlayBytes))
	if err != nil {
		t.Fatalf("decode early-time rendered overlay: %v", err)
	}
	earlyOverlay, ok := earlyOverlayImage.(*image.NRGBA)
	if !ok {
		t.Fatalf("early-time overlay decoded as %T, want *image.NRGBA", earlyOverlayImage)
	}
	overlayURL, err := service.RenderOverlay(sessionID, width, height, at)
	if err != nil {
		t.Fatal(err)
	}
	t.Log("transparent overlay rendered")
	encoded, ok := strings.CutPrefix(overlayURL, "data:image/png;base64,")
	if !ok {
		t.Fatalf("preview did not return a PNG data URL: %q", overlayURL[:min(len(overlayURL), 48)])
	}
	pngBytes, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("decode preview PNG URL: %v", err)
	}
	overlayImage, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatalf("decode rendered overlay: %v", err)
	}
	overlay, ok := overlayImage.(*image.NRGBA)
	if !ok {
		t.Fatalf("overlay decoded as %T, want *image.NRGBA", overlayImage)
	}
	changedAtTime := 0
	for offset := range overlay.Pix {
		if earlyOverlay.Pix[offset] != overlay.Pix[offset] {
			changedAtTime++
		}
	}
	if changedAtTime == 0 {
		t.Fatal("changing the public render timestamp did not change any overlay pixels")
	}
	t.Logf("changing timestamp from 0.2s to %.1fs changed %d overlay bytes", at, changedAtTime)

	frame := make([]byte, width*height*4)
	for offset := 0; offset < len(frame); offset += 4 {
		frame[offset], frame[offset+1], frame[offset+2] = baseB, baseG, baseR
	}
	composited, err := service.CompositeBGRX(sessionID, width, height, at, frame)
	if err != nil {
		t.Fatal(err)
	}
	t.Log("direct BGRX composite rendered")
	if len(composited) != len(frame) {
		t.Fatalf("composite length = %d, want %d", len(composited), len(frame))
	}
	changedPixels := 0
	maxChannelError := 0
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			index := (y*width + x) * 4
			alpha := int(overlay.Pix[index+3])
			if alpha == 0 {
				continue
			}
			changedPixels++
			expected := [3]int{
				blendChannel(int(overlay.Pix[index+2]), baseB, alpha),
				blendChannel(int(overlay.Pix[index+1]), baseG, alpha),
				blendChannel(int(overlay.Pix[index]), baseR, alpha),
			}
			for channel := range expected {
				actual := int(composited[index+channel])
				difference := int(math.Abs(float64(actual - expected[channel])))
				if difference > maxChannelError {
					maxChannelError = difference
				}
			}
		}
	}
	if changedPixels < 100 {
		t.Fatalf("representative ASS rendered only %d nontransparent pixels", changedPixels)
	}
	if maxChannelError > 5 {
		t.Fatalf("overlay reconstruction differs from direct BGRX composite by %d/255", maxChannelError)
	}
	t.Logf("rendered %d nontransparent pixels; PNG overlay/direct BGRX composite max error %d/255", changedPixels, maxChannelError)
}

func TestOpenRendererReportsMissingFixedDLL(t *testing.T) {
	dllPath := filepath.Join(t.TempDir(), "missing", "VSFilterMod.dll")
	service := NewService()
	SetRendererResource(service, dllPath)
	_, err := service.OpenRenderer(representativeAegRendererASS)
	if err == nil {
		t.Fatal("OpenRenderer unexpectedly accepted a missing fixed DLL")
	}
	if !strings.Contains(err.Error(), dllPath) || !strings.Contains(err.Error(), "不可用") {
		t.Fatalf("OpenRenderer error %q does not identify the unavailable DLL path", err)
	}
	t.Logf("public renderer open reports missing fixed DLL: %v", err)
}

func blendChannel(foreground, background, alpha int) int {
	return (foreground*alpha + background*(255-alpha) + 127) / 255
}
