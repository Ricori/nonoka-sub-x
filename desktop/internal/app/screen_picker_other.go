//go:build !windows

package app

import "errors"

type unavailableScreenColorPickerDriver struct{}

func newSystemScreenColorPickerDriver() screenColorPickerDriver {
	return unavailableScreenColorPickerDriver{}
}

func (unavailableScreenColorPickerDriver) start(screenColorPickerCallbacks) error {
	return errors.New("native desktop screen color picking is unavailable on this platform")
}

func (unavailableScreenColorPickerDriver) stop() error { return nil }
