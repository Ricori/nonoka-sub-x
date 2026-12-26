//go:build windows

package app

import (
	"fmt"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

const (
	hcAction       = 0
	whKeyboardLL   = 13
	whMouseLL      = 14
	wmQuit         = 0x0012
	wmKeyDown      = 0x0100
	wmSysKeyDown   = 0x0104
	wmMouseMove    = 0x0200
	wmLeftButtonUp = 0x0202
	wmLeftButtonDn = 0x0201
	virtualKeyEsc  = 0x1B
	pmNoRemove     = 0x0000
	dibRGBColors   = 0
	biRGB          = 0
	srccopy        = 0x00CC0020
	captureBLT     = 0x40000000
)

var (
	user32               = syscall.NewLazyDLL("user32.dll")
	gdi32                = syscall.NewLazyDLL("gdi32.dll")
	setWindowsHookExW    = user32.NewProc("SetWindowsHookExW")
	unhookWindowsHookEx  = user32.NewProc("UnhookWindowsHookEx")
	callNextHookEx       = user32.NewProc("CallNextHookEx")
	getMessageW          = user32.NewProc("GetMessageW")
	peekMessageW         = user32.NewProc("PeekMessageW")
	postThreadMessageW   = user32.NewProc("PostThreadMessageW")
	postQuitMessage      = user32.NewProc("PostQuitMessage")
	getCurrentThreadID   = syscall.NewLazyDLL("kernel32.dll").NewProc("GetCurrentThreadId")
	getModuleHandleW     = syscall.NewLazyDLL("kernel32.dll").NewProc("GetModuleHandleW")
	getDC                = user32.NewProc("GetDC")
	releaseDC            = user32.NewProc("ReleaseDC")
	createCompatibleDC   = gdi32.NewProc("CreateCompatibleDC")
	deleteDC             = gdi32.NewProc("DeleteDC")
	createDIBSection     = gdi32.NewProc("CreateDIBSection")
	selectObject         = gdi32.NewProc("SelectObject")
	deleteObject         = gdi32.NewProc("DeleteObject")
	bitBlt               = gdi32.NewProc("BitBlt")
	activeWindowsPicker  atomic.Pointer[windowsScreenPickerRun]
	mouseHookCallback    = syscall.NewCallback(onWindowsScreenMouseHook)
	keyboardHookCallback = syscall.NewCallback(onWindowsScreenKeyboardHook)
)

type windowsScreenColorPickerDriver struct {
	mu     sync.Mutex
	active *windowsScreenPickerRun
}

type windowsScreenPickerRun struct {
	callbacks    screenColorPickerCallbacks
	ready        chan error
	done         chan struct{}
	dispatchDone chan struct{}
	events       chan windowsPickerQueuedEvent
	threadID     atomic.Uint32
	mouseHook    uintptr
	keyboardHook uintptr
	capture      *windowsScreenCapture
	finished     bool
	leftPressed  bool
	lastSample   time.Time
}

type windowsPickerQueuedEvent struct {
	kind   string
	x      int
	y      int
	pixels []byte
	err    error
}

type winPoint struct {
	x int32
	y int32
}

type winMessage struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      winPoint
	private uint32
}

type lowLevelMouseInfo struct {
	point     winPoint
	mouseData uint32
	flags     uint32
	time      uint32
	extraInfo uintptr
}

type lowLevelKeyboardInfo struct {
	virtualKey uint32
	scanCode   uint32
	flags      uint32
	time       uint32
	extraInfo  uintptr
}

type bitmapInfoHeader struct {
	size            uint32
	width           int32
	height          int32
	planes          uint16
	bitCount        uint16
	compression     uint32
	imageSize       uint32
	xPelsPerMeter   int32
	yPelsPerMeter   int32
	colorsUsed      uint32
	colorsImportant uint32
}

type bitmapInfo struct {
	header bitmapInfoHeader
	colors [1]uint32
}

type windowsScreenCapture struct {
	screenDC uintptr
	memoryDC uintptr
	bitmap   uintptr
	old      uintptr
	bits     uintptr
	width    int
	height   int
}

func newSystemScreenColorPickerDriver() screenColorPickerDriver {
	return &windowsScreenColorPickerDriver{}
}

func (d *windowsScreenColorPickerDriver) start(callbacks screenColorPickerCallbacks) error {
	if err := d.stop(); err != nil {
		return err
	}
	run := &windowsScreenPickerRun{
		callbacks: callbacks,
		ready:     make(chan error, 1), done: make(chan struct{}),
		dispatchDone: make(chan struct{}), events: make(chan windowsPickerQueuedEvent, 1),
	}
	d.mu.Lock()
	d.active = run
	d.mu.Unlock()
	go run.dispatch()
	go run.messageLoop(d)
	if err := <-run.ready; err != nil {
		<-run.done
		<-run.dispatchDone
		return err
	}
	return nil
}

func (d *windowsScreenColorPickerDriver) stop() error {
	d.mu.Lock()
	run := d.active
	d.mu.Unlock()
	if run == nil {
		return nil
	}
	select {
	case <-run.done:
		<-run.dispatchDone
		return nil
	default:
	}
	threadID := run.threadID.Load()
	if threadID != 0 {
		result, _, callErr := postThreadMessageW.Call(uintptr(threadID), wmQuit, 0, 0)
		if result == 0 {
			select {
			case <-run.done:
				<-run.dispatchDone
				return nil
			default:
				return fmt.Errorf("stop screen picker message loop: %w", callErr)
			}
		}
	}
	<-run.done
	<-run.dispatchDone
	return nil
}

func (r *windowsScreenPickerRun) dispatch() {
	defer close(r.dispatchDone)
	for event := range r.events {
		switch event.kind {
		case "move":
			r.callbacks.move(event.x, event.y, event.pixels)
		case "confirm":
			r.callbacks.confirm(event.x, event.y, event.pixels)
		case "cancel":
			r.callbacks.cancel()
		case "error":
			r.callbacks.fail(event.err)
		}
	}
}

func (r *windowsScreenPickerRun) messageLoop(driver *windowsScreenColorPickerDriver) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer func() {
		if r.keyboardHook != 0 {
			unhookWindowsHookEx.Call(r.keyboardHook)
		}
		if r.mouseHook != 0 {
			unhookWindowsHookEx.Call(r.mouseHook)
		}
		activeWindowsPicker.CompareAndSwap(r, nil)
		if r.capture != nil {
			r.capture.close()
		}
		close(r.events)
		close(r.done)
		driver.mu.Lock()
		if driver.active == r {
			driver.active = nil
		}
		driver.mu.Unlock()
	}()

	threadID, _, _ := getCurrentThreadID.Call()
	r.threadID.Store(uint32(threadID))
	var message winMessage
	peekMessageW.Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0, pmNoRemove)

	capture, err := newWindowsScreenCapture(screenColorSampleSize, screenColorSampleSize)
	if err != nil {
		r.ready <- err
		return
	}
	r.capture = capture
	module, _, moduleErr := getModuleHandleW.Call(0)
	if module == 0 {
		r.ready <- fmt.Errorf("get application module for screen picker: %w", moduleErr)
		return
	}
	if !activeWindowsPicker.CompareAndSwap(nil, r) {
		r.ready <- fmt.Errorf("another native screen picker is already active")
		return
	}

	r.mouseHook, _, err = setWindowsHookExW.Call(whMouseLL, mouseHookCallback, module, 0)
	if r.mouseHook == 0 {
		r.ready <- fmt.Errorf("install desktop mouse picker hook: %w", err)
		return
	}
	r.keyboardHook, _, err = setWindowsHookExW.Call(whKeyboardLL, keyboardHookCallback, module, 0)
	if r.keyboardHook == 0 {
		r.ready <- fmt.Errorf("install desktop keyboard picker hook: %w", err)
		return
	}
	r.ready <- nil

	for {
		result, _, getErr := getMessageW.Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0)
		if int32(result) == 0 {
			return
		}
		if int32(result) == -1 {
			r.finish(windowsPickerQueuedEvent{kind: "error", err: fmt.Errorf("desktop picker message loop: %w", getErr)})
			return
		}
	}
}

func onWindowsScreenMouseHook(code, message, data uintptr) uintptr {
	run := activeWindowsPicker.Load()
	if run == nil {
		result, _, _ := callNextHookEx.Call(0, code, message, data)
		return result
	}
	if int32(code) < hcAction || run.finished {
		return run.callNext(run.mouseHook, code, message, data)
	}
	switch message {
	case wmMouseMove:
		info := (*lowLevelMouseInfo)(unsafe.Pointer(data))
		if time.Since(run.lastSample) >= 30*time.Millisecond {
			run.lastSample = time.Now()
			if !run.sample("move", int(info.point.x), int(info.point.y)) {
				return 1
			}
		}
	case wmLeftButtonDn:
		run.leftPressed = true
		return 1
	case wmLeftButtonUp:
		if run.leftPressed {
			run.leftPressed = false
			info := (*lowLevelMouseInfo)(unsafe.Pointer(data))
			run.sample("confirm", int(info.point.x), int(info.point.y))
			return 1
		}
	}
	return run.callNext(run.mouseHook, code, message, data)
}

func onWindowsScreenKeyboardHook(code, message, data uintptr) uintptr {
	run := activeWindowsPicker.Load()
	if run == nil {
		result, _, _ := callNextHookEx.Call(0, code, message, data)
		return result
	}
	if int32(code) >= hcAction && !run.finished && (message == wmKeyDown || message == wmSysKeyDown) {
		info := (*lowLevelKeyboardInfo)(unsafe.Pointer(data))
		if info.virtualKey == virtualKeyEsc {
			run.finish(windowsPickerQueuedEvent{kind: "cancel"})
			return 1
		}
	}
	return run.callNext(run.keyboardHook, code, message, data)
}

func (r *windowsScreenPickerRun) callNext(hook uintptr, code uintptr, message uintptr, data uintptr) uintptr {
	result, _, _ := callNextHookEx.Call(hook, code, message, data)
	return result
}

func (r *windowsScreenPickerRun) sample(kind string, x, y int) bool {
	pixels, err := r.capture.read(x, y)
	if err != nil {
		r.finish(windowsPickerQueuedEvent{kind: "error", err: err})
		return false
	}
	event := windowsPickerQueuedEvent{kind: kind, x: x, y: y, pixels: pixels}
	if kind == "confirm" {
		r.finish(event)
	} else {
		r.enqueue(event)
	}
	return true
}

func (r *windowsScreenPickerRun) finish(event windowsPickerQueuedEvent) {
	if r.finished {
		return
	}
	r.finished = true
	r.enqueue(event)
	postQuitMessage.Call(0)
}

func (r *windowsScreenPickerRun) enqueue(event windowsPickerQueuedEvent) {
	select {
	case r.events <- event:
		return
	default:
	}
	select {
	case <-r.events:
	default:
	}
	select {
	case r.events <- event:
	default:
	}
}

func newWindowsScreenCapture(width, height int) (*windowsScreenCapture, error) {
	screen, _, screenErr := getDC.Call(0)
	if screen == 0 {
		return nil, fmt.Errorf("get desktop device context: %w", screenErr)
	}
	memory, _, memoryErr := createCompatibleDC.Call(screen)
	if memory == 0 {
		releaseDC.Call(0, screen)
		return nil, fmt.Errorf("create screen sample device context: %w", memoryErr)
	}
	info := bitmapInfo{header: bitmapInfoHeader{
		size: uint32(unsafe.Sizeof(bitmapInfoHeader{})), width: int32(width), height: -int32(height),
		planes: 1, bitCount: 32, compression: biRGB, imageSize: uint32(width * height * 4),
	}}
	var bits uintptr
	bitmap, _, bitmapErr := createDIBSection.Call(screen, uintptr(unsafe.Pointer(&info)), dibRGBColors, uintptr(unsafe.Pointer(&bits)), 0, 0)
	runtime.KeepAlive(&info)
	if bitmap == 0 || bits == 0 {
		if bitmap != 0 {
			deleteObject.Call(bitmap)
		}
		deleteDC.Call(memory)
		releaseDC.Call(0, screen)
		return nil, fmt.Errorf("create screen sample bitmap: %w", bitmapErr)
	}
	old, _, selectErr := selectObject.Call(memory, bitmap)
	if old == 0 || old == ^uintptr(0) {
		deleteObject.Call(bitmap)
		deleteDC.Call(memory)
		releaseDC.Call(0, screen)
		return nil, fmt.Errorf("select screen sample bitmap: %w", selectErr)
	}
	return &windowsScreenCapture{screenDC: screen, memoryDC: memory, bitmap: bitmap, old: old, bits: bits, width: width, height: height}, nil
}

func (c *windowsScreenCapture) read(x, y int) ([]byte, error) {
	left, top := screenSampleCropOrigin(x, y, c.width)
	if result, _, err := bitBlt.Call(c.memoryDC, 0, 0, uintptr(c.width), uintptr(c.height), c.screenDC,
		uintptr(int64(left)), uintptr(int64(top)), srccopy|captureBLT); result == 0 {
		return nil, fmt.Errorf("capture desktop pixels: %w", err)
	}
	length := c.width * c.height * 4
	bgrx := unsafe.Slice((*byte)(unsafe.Pointer(c.bits)), length)
	return screenBGRXToRGBA(bgrx), nil
}

func (c *windowsScreenCapture) close() {
	if c.memoryDC != 0 && c.old != 0 {
		selectObject.Call(c.memoryDC, c.old)
	}
	if c.bitmap != 0 {
		deleteObject.Call(c.bitmap)
	}
	if c.memoryDC != 0 {
		deleteDC.Call(c.memoryDC)
	}
	if c.screenDC != 0 {
		releaseDC.Call(0, c.screenDC)
	}
	*c = windowsScreenCapture{}
}

var _ screenColorPickerDriver = (*windowsScreenColorPickerDriver)(nil)
