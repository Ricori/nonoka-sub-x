package app

import (
	"errors"
	"fmt"
	"strings"
	"sync"
)

const screenColorSampleSize = 15

const screenColorPickerEventName = "aeg:screen-color-picker"

type screenColorPickerEvent struct {
	SessionID string `json:"sessionId"`
	Type      string `json:"type"`
	X         int    `json:"x,omitempty"`
	Y         int    `json:"y,omitempty"`
	Width     int    `json:"width,omitempty"`
	Height    int    `json:"height,omitempty"`
	Pixels    []byte `json:"pixels,omitempty"`
	Error     string `json:"error,omitempty"`
}

type screenColorPickerCallbacks struct {
	move    func(x, y int, pixels []byte)
	confirm func(x, y int, pixels []byte)
	cancel  func()
	fail    func(error)
}

type screenColorPickerDriver interface {
	start(callbacks screenColorPickerCallbacks) error
	stop() error
}

// screenColorPickerController scopes native desktop sampling to one explicit UI session.
// Driver callbacks carry their originating session ID so a delayed event cannot affect a
// color dialog opened after the original one was closed.
type screenColorPickerController struct {
	operation sync.Mutex
	mu        sync.Mutex
	driver    screenColorPickerDriver
	sessionID string
	emit      func(screenColorPickerEvent)
}

func newScreenColorPickerController() *screenColorPickerController {
	return newScreenColorPickerControllerWithDriver(newSystemScreenColorPickerDriver())
}

func newScreenColorPickerControllerWithDriver(driver screenColorPickerDriver) *screenColorPickerController {
	return &screenColorPickerController{driver: driver}
}

func (p *screenColorPickerController) start(sessionID string, emit func(screenColorPickerEvent)) error {
	if strings.TrimSpace(sessionID) == "" {
		return errors.New("screen color picker session ID is required")
	}
	if emit == nil {
		return errors.New("screen color picker event handler is required")
	}
	if p == nil || p.driver == nil {
		return errors.New("screen color picker is unavailable")
	}

	p.operation.Lock()
	defer p.operation.Unlock()

	p.mu.Lock()
	wasActive := p.sessionID != ""
	p.sessionID = ""
	p.emit = nil
	p.mu.Unlock()
	if wasActive {
		if err := p.driver.stop(); err != nil {
			return fmt.Errorf("stop previous screen color picker: %w", err)
		}
	}

	p.mu.Lock()
	p.sessionID = sessionID
	p.emit = emit
	p.mu.Unlock()

	callbacks := screenColorPickerCallbacks{
		move: func(x, y int, pixels []byte) {
			p.publish(sessionID, screenColorPickerEvent{Type: "move", X: x, Y: y, Width: screenColorSampleSize, Height: screenColorSampleSize, Pixels: pixels}, false)
		},
		confirm: func(x, y int, pixels []byte) {
			p.publish(sessionID, screenColorPickerEvent{Type: "confirm", X: x, Y: y, Width: screenColorSampleSize, Height: screenColorSampleSize, Pixels: pixels}, true)
		},
		cancel: func() {
			p.publish(sessionID, screenColorPickerEvent{Type: "cancel"}, true)
		},
		fail: func(err error) {
			message := "desktop screen sampling failed"
			if err != nil {
				message = err.Error()
			}
			p.publish(sessionID, screenColorPickerEvent{Type: "error", Error: message}, true)
		},
	}
	if err := p.driver.start(callbacks); err != nil {
		p.mu.Lock()
		if p.sessionID == sessionID {
			p.sessionID = ""
			p.emit = nil
		}
		p.mu.Unlock()
		return err
	}
	return nil
}

func (p *screenColorPickerController) stop(sessionID string) {
	if p == nil || p.driver == nil {
		return
	}
	p.operation.Lock()
	defer p.operation.Unlock()

	p.mu.Lock()
	if p.sessionID == "" || (sessionID != "" && p.sessionID != sessionID) {
		p.mu.Unlock()
		return
	}
	p.sessionID = ""
	p.emit = nil
	p.mu.Unlock()
	_ = p.driver.stop()
}

func (p *screenColorPickerController) publish(sessionID string, event screenColorPickerEvent, terminal bool) {
	p.mu.Lock()
	if p.sessionID != sessionID || p.emit == nil {
		p.mu.Unlock()
		return
	}
	emit := p.emit
	event.SessionID = sessionID
	if terminal {
		p.sessionID = ""
		p.emit = nil
	}
	p.mu.Unlock()
	emit(event)
}

func screenSampleCropOrigin(x, y, size int) (int, int) {
	center := size / 2
	return x - center, y - center
}

// Windows DIB sections use B,G,R,X byte order; Wails sends the preview as RGBA.
func screenBGRXToRGBA(source []byte) []byte {
	if len(source)%4 != 0 {
		return nil
	}
	result := make([]byte, len(source))
	for i := 0; i < len(source); i += 4 {
		result[i] = source[i+2]
		result[i+1] = source[i+1]
		result[i+2] = source[i]
		result[i+3] = 255
	}
	return result
}
