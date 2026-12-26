package app

import (
	"errors"
	"reflect"
	"testing"
)

type fakeScreenColorPickerDriver struct {
	callbacks screenColorPickerCallbacks
	starts    int
	stops     int
	err       error
}

func (d *fakeScreenColorPickerDriver) start(callbacks screenColorPickerCallbacks) error {
	d.starts++
	d.callbacks = callbacks
	return d.err
}

func (d *fakeScreenColorPickerDriver) stop() error {
	d.stops++
	return nil
}

func TestScreenSampleCropOriginTracksPhysicalPointerAtDesktopEdges(t *testing.T) {
	tests := []struct {
		name  string
		x     int
		y     int
		wantX int
		wantY int
	}{
		{name: "primary upper-left edge", x: 0, y: 0, wantX: -7, wantY: -7},
		{name: "negative secondary monitor", x: -1920, y: 80, wantX: -1927, wantY: 73},
		{name: "far lower-right edge", x: 3840, y: 2160, wantX: 3833, wantY: 2153},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			left, top := screenSampleCropOrigin(test.x, test.y, screenColorSampleSize)
			if left != test.wantX || top != test.wantY {
				t.Fatalf("screen sample origin = (%d, %d), want (%d, %d)", left, top, test.wantX, test.wantY)
			}
			if left+screenColorSampleSize/2 != test.x || top+screenColorSampleSize/2 != test.y {
				t.Fatalf("sample center does not map to physical pointer (%d, %d)", test.x, test.y)
			}
		})
	}
}

func TestScreenDIBPixelsConvertFromBGRXToOpaqueRGBA(t *testing.T) {
	got := screenBGRXToRGBA([]byte{3, 2, 1, 99, 30, 20, 10, 0})
	want := []byte{1, 2, 3, 255, 10, 20, 30, 255}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("converted pixels = %v, want %v", got, want)
	}
	if result := screenBGRXToRGBA([]byte{1, 2, 3}); result != nil {
		t.Fatalf("misaligned DIB pixel bytes should be rejected, got %v", result)
	}
}

func TestScreenColorPickerSessionFiltersStaleCallbacksAndStops(t *testing.T) {
	driver := &fakeScreenColorPickerDriver{}
	picker := newScreenColorPickerControllerWithDriver(driver)
	var events []screenColorPickerEvent
	emit := func(event screenColorPickerEvent) { events = append(events, event) }

	if err := picker.start("old-session", emit); err != nil {
		t.Fatal(err)
	}
	oldCallbacks := driver.callbacks
	oldCallbacks.move(10, 20, []byte{1, 2, 3})
	if len(events) != 1 || events[0].Type != "move" || events[0].SessionID != "old-session" {
		t.Fatalf("first session event = %#v", events)
	}

	if err := picker.start("new-session", emit); err != nil {
		t.Fatal(err)
	}
	newCallbacks := driver.callbacks
	if driver.stops != 1 {
		t.Fatalf("starting a replacement session stopped %d times, want 1", driver.stops)
	}
	oldCallbacks.confirm(10, 20, []byte{4, 5, 6})
	newCallbacks.confirm(-40, 30, []byte{7, 8, 9})
	newCallbacks.move(-40, 30, []byte{10, 11, 12})
	if len(events) != 2 || events[1].Type != "confirm" || events[1].SessionID != "new-session" || events[1].X != -40 {
		t.Fatalf("replacement session events = %#v", events)
	}

	picker.stop("old-session")
	if driver.stops != 1 {
		t.Fatalf("stale stop changed driver stop count to %d", driver.stops)
	}
}

func TestScreenColorPickerExplicitStopAndStartFailure(t *testing.T) {
	driver := &fakeScreenColorPickerDriver{}
	picker := newScreenColorPickerControllerWithDriver(driver)
	if err := picker.start(" ", func(screenColorPickerEvent) {}); err == nil {
		t.Fatal("blank session ID should be rejected")
	}
	if err := picker.start("active", func(screenColorPickerEvent) {}); err != nil {
		t.Fatal(err)
	}
	picker.stop("stale")
	if driver.stops != 0 {
		t.Fatalf("stale stop called driver %d times", driver.stops)
	}
	picker.stop("active")
	if driver.stops != 1 {
		t.Fatalf("matching stop called driver %d times, want 1", driver.stops)
	}

	driver.err = errors.New("hook installation failed")
	if err := picker.start("failed", func(screenColorPickerEvent) {}); err == nil {
		t.Fatal("driver start failure should propagate")
	}
	driver.callbacks.move(1, 1, nil)
	if picker.sessionID != "" {
		t.Fatalf("failed start left active session %q", picker.sessionID)
	}
}
