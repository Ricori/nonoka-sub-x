//go:build !windows

package aegaudio

import "os/exec"

func configureCommand(_ *exec.Cmd) {}
