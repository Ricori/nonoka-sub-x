//go:build windows

package app

import (
	"errors"
	"fmt"
	"runtime"
	"sync"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

var (
	modGdi32                   = windows.NewLazySystemDLL("gdi32.dll")
	procBitBlt                 = modGdi32.NewProc("BitBlt")
	procStretchBlt             = modGdi32.NewProc("StretchBlt")
	procGetPixel               = modGdi32.NewProc("GetPixel")
	procCreateCompatibleBitmap = modGdi32.NewProc("CreateCompatibleBitmap")
)

const (
	loupeCells   = 15 // screen pixels across the loupe; odd, so one sits in the centre
	loupeCell    = 6  // size of one magnified pixel at 96 DPI
	invalidColor = 0xFFFFFFFF
)

// screenPicker covers every monitor with a snapshot of the screen and a loupe.
type screenPicker struct {
	hwnd          w32.HWND
	previous      w32.HWND // gets the focus back
	snapshot      w32.HDC
	width, height int
	cell          int
	x, y          int
	done          bool
	color         string
}

var (
	pickerMu     sync.Mutex
	activePicker *screenPicker // only touched by the thread holding pickerMu
	pickerClass  = windows.StringToUTF16Ptr("NonokaScreenColorPicker")

	registerPickerClass = sync.OnceValue(func() bool {
		class := w32.WNDCLASSEX{
			WndProc:   windows.NewCallback(pickerWndProc),
			Instance:  w32.GetModuleHandle(""),
			ClassName: pickerClass,
		}
		class.Size = uint32(unsafe.Sizeof(class))
		return w32.RegisterClassEx(&class) != 0
	})
)

// pickScreenColor blocks until the user clicks a pixel ("#rrggbb") or cancels ("").
func pickScreenColor() (string, error) {
	if !pickerMu.TryLock() {
		return "", nil
	}
	defer pickerMu.Unlock()
	// The window and its message loop must stay on one thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if !registerPickerClass() {
		return "", errors.New("register colour picker window class")
	}
	left, top := w32.GetSystemMetrics(w32.SM_XVIRTUALSCREEN), w32.GetSystemMetrics(w32.SM_YVIRTUALSCREEN)
	p := &screenPicker{
		previous: w32.GetForegroundWindow(),
		width:    w32.GetSystemMetrics(w32.SM_CXVIRTUALSCREEN),
		height:   w32.GetSystemMetrics(w32.SM_CYVIRTUALSCREEN),
		cell:     loupeCell,
	}

	screen := w32.GetDC(0)
	snapshot, release, ok := memoryDC(screen, p.width, p.height)
	if ok {
		defer release()
		ok = blit(snapshot, 0, 0, p.width, p.height, screen, left, top)
	}
	w32.ReleaseDC(0, screen)
	if !ok {
		return "", errors.New("capture the screen")
	}
	p.snapshot = snapshot
	if x, y, ok := w32.GetCursorPos(); ok {
		p.x, p.y = x-left, y-top
	}

	activePicker = p
	defer func() { activePicker = nil }()
	p.hwnd = w32.CreateWindowEx(w32.WS_EX_TOPMOST|w32.WS_EX_TOOLWINDOW, pickerClass, nil, w32.WS_POPUP,
		left, top, p.width, p.height, 0, 0, w32.GetModuleHandle(""), nil)
	if p.hwnd == 0 {
		return "", errors.New("create colour picker window")
	}
	if dpi := int(w32.GetDpiForWindow(p.hwnd)); dpi > 0 {
		p.cell = loupeCell * dpi / 96
	}
	w32.ShowWindow(p.hwnd, w32.SW_SHOW)
	w32.SetForegroundWindow(p.hwnd)

	var msg w32.MSG
	for w32.GetMessage(&msg, 0, 0, 0) > 0 {
		w32.TranslateMessage(&msg)
		w32.DispatchMessage(&msg)
	}
	return p.color, nil
}

func pickerWndProc(hwnd w32.HWND, msg uint32, wParam, lParam uintptr) uintptr {
	p := activePicker
	if p == nil || p.hwnd != hwnd { // messages sent from inside CreateWindowEx
		return w32.DefWindowProc(hwnd, msg, wParam, lParam)
	}
	switch msg {
	case w32.WM_PAINT:
		p.paint()
		return 0
	case w32.WM_ERASEBKGND:
		return 1
	case w32.WM_SETCURSOR:
		w32.SetCursor(0) // the loupe is the cursor
		return 1
	case w32.WM_MOUSEMOVE:
		p.moveTo(lParam)
		return 0
	case w32.WM_LBUTTONUP: // not DOWN, or the window below would get the UP
		p.moveTo(lParam)
		p.color = pixelHex(p.snapshot, p.x, p.y)
		p.finish(true)
		return 0
	case w32.WM_RBUTTONUP:
		p.finish(true)
		return 0
	case w32.WM_KEYDOWN:
		if wParam == w32.VK_ESCAPE {
			p.finish(true)
		}
		return 0
	case w32.WM_KILLFOCUS, w32.WM_DISPLAYCHANGE:
		p.finish(false)
		return 0
	case w32.WM_CLOSE:
		p.finish(true)
		return 0
	case w32.WM_DESTROY:
		w32.PostQuitMessage(0)
		return 0
	}
	return w32.DefWindowProc(hwnd, msg, wParam, lParam)
}

func (p *screenPicker) finish(restoreFocus bool) {
	if p.done {
		return
	}
	p.done = true
	if restoreFocus && p.previous != 0 {
		w32.SetForegroundWindow(p.previous)
	}
	w32.DestroyWindow(p.hwnd)
}

func (p *screenPicker) moveTo(lParam uintptr) {
	before := p.loupe()
	p.x, p.y = int(int16(lParam)), int(int16(lParam>>16))
	after := p.loupe()
	w32.InvalidateRect(p.hwnd, &before, false)
	w32.InvalidateRect(p.hwnd, &after, false)
}

// loupe is centred on the cursor and includes its two-pixel frame.
func (p *screenPicker) loupe() w32.RECT {
	size := loupeCells*p.cell + 4
	return rectAt(p.x-size/2, p.y-size/2, size)
}

// paint composes off screen first, so moving the loupe does not flicker.
func (p *screenPicker) paint() {
	var ps w32.PAINTSTRUCT
	hdc := w32.BeginPaint(p.hwnd, &ps)
	defer w32.EndPaint(p.hwnd, &ps)
	left, top := int(ps.RcPaint.Left), int(ps.RcPaint.Top)
	width, height := int(ps.RcPaint.Right)-left, int(ps.RcPaint.Bottom)-top
	if width <= 0 || height <= 0 {
		return
	}
	buffer, release, ok := memoryDC(hdc, width, height)
	if !ok {
		return
	}
	defer release()
	blit(buffer, 0, 0, width, height, p.snapshot, left, top)

	frame := p.loupe()
	x, y, size := int(frame.Left)-left, int(frame.Top)-top, int(frame.Right-frame.Left)
	fill(buffer, rectAt(x, y, size), 0x000000)
	fill(buffer, rectAt(x+1, y+1, size-2), 0xFFFFFF)
	fill(buffer, rectAt(x+2, y+2, size-4), 0x000000) // what lies beyond the screen edge
	for row := range loupeCells {
		for col := range loupeCells {
			sx, sy := p.x-loupeCells/2+col, p.y-loupeCells/2+row
			if sx < 0 || sy < 0 || sx >= p.width || sy >= p.height {
				continue
			}
			procStretchBlt.Call(buffer, uintptr(x+2+col*p.cell), uintptr(y+2+row*p.cell), uintptr(p.cell), uintptr(p.cell),
				p.snapshot, uintptr(sx), uintptr(sy), 1, 1, w32.SRCCOPY)
		}
	}
	// White inside black, both around the picked pixel so its colour stays whole
	centre := loupeCells / 2 * p.cell
	outline(buffer, rectAt(x+centre, y+centre, p.cell+4), 0x000000)
	outline(buffer, rectAt(x+1+centre, y+1+centre, p.cell+2), 0xFFFFFF)

	blit(hdc, left, top, width, height, buffer, 0, 0)
}

func rectAt(x, y, size int) w32.RECT {
	return w32.RECT{Left: int32(x), Top: int32(y), Right: int32(x + size), Bottom: int32(y + size)}
}

func fill(hdc w32.HDC, rect w32.RECT, color uint32) {
	brush := w32.CreateSolidBrush(w32.COLORREF(color))
	w32.FillRect(hdc, &rect, brush)
	w32.DeleteObject(w32.HGDIOBJ(brush))
}

func outline(hdc w32.HDC, rect w32.RECT, color uint32) {
	brush := w32.CreateSolidBrush(w32.COLORREF(color))
	w32.FrameRect(hdc, &rect, brush)
	w32.DeleteObject(w32.HGDIOBJ(brush))
}

// blit reports failure; the w32 wrapper panics instead.
func blit(dst w32.HDC, x, y, width, height int, src w32.HDC, srcX, srcY int) bool {
	ok, _, _ := procBitBlt.Call(dst, uintptr(x), uintptr(y), uintptr(width), uintptr(height),
		src, uintptr(srcX), uintptr(srcY), w32.SRCCOPY)
	return ok != 0
}

func memoryDC(like w32.HDC, width, height int) (w32.HDC, func(), bool) {
	bitmap, _, _ := procCreateCompatibleBitmap.Call(like, uintptr(width), uintptr(height))
	if bitmap == 0 {
		return 0, nil, false
	}
	dc := w32.CreateCompatibleDC(like)
	old := w32.SelectObject(dc, bitmap)
	return dc, func() {
		w32.SelectObject(dc, old)
		w32.DeleteDC(dc)
		w32.DeleteObject(bitmap)
	}, true
}

// pixelHex turns a COLORREF (0x00BBGGRR) into "#rrggbb".
func pixelHex(hdc w32.HDC, x, y int) string {
	color, _, _ := procGetPixel.Call(hdc, uintptr(x), uintptr(y))
	if uint32(color) == invalidColor {
		return ""
	}
	return fmt.Sprintf("#%02x%02x%02x", color&0xFF, color>>8&0xFF, color>>16&0xFF)
}
