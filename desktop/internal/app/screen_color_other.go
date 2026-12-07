//go:build !windows

package app

import "errors"

func pickScreenColor() (string, error) {
	return "", errors.New("screen colour picking is not supported on this platform")
}
