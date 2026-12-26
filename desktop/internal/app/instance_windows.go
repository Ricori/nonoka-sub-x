//go:build windows

package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log"
	"strings"
	"sync/atomic"

	"github.com/Ricori/nonoka-x/desktop/internal/selfupdate"
	"golang.org/x/sys/windows"
)

var procAllowSetForegroundWindow = windows.NewLazySystemDLL("user32.dll").NewProc("AllowSetForegroundWindow")

const asfwAny = 0xFFFFFFFF

// instance is a named event held by the running app; a later launch sets it.
type instance struct {
	event  windows.Handle
	closed atomic.Bool
	done   chan struct{}
}

// claimInstance returns false if this executable already runs on dataDirectory,
// after asking that process to show its window.
func claimInstance(dataDirectory string) (*instance, bool) {
	executable, _ := selfupdate.ExecutablePath()
	sum := sha256.Sum256([]byte(strings.ToLower(executable + "|" + dataDirectory)))
	name, err := windows.UTF16PtrFromString(`Local\NonokaSubX-` + hex.EncodeToString(sum[:16]))
	if err != nil {
		return &instance{}, true
	}
	event, err := windows.CreateEvent(nil, 0, 0, name)
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		// Only the process the user just launched may hand over the foreground.
		_, _, _ = procAllowSetForegroundWindow.Call(asfwAny)
		_ = windows.SetEvent(event)
		_ = windows.CloseHandle(event)
		return nil, false
	}
	if err != nil {
		log.Printf("single instance: %v", err)
		return &instance{}, true
	}
	return &instance{event: event}, true
}

func (i *instance) listen(onLaunch func()) {
	if i.event == 0 {
		return
	}
	i.done = make(chan struct{})
	go func() {
		defer close(i.done)
		for {
			if result, err := windows.WaitForSingleObject(i.event, windows.INFINITE); err != nil || result != windows.WAIT_OBJECT_0 || i.closed.Load() {
				return
			}
			go onLaunch()
		}
	}()
}

// release lets the next launch start normally while this process shuts down.
func (i *instance) release() {
	if i.event == 0 || i.closed.Swap(true) {
		return
	}
	if i.done != nil {
		_ = windows.SetEvent(i.event)
		<-i.done
	}
	_ = windows.CloseHandle(i.event)
}
