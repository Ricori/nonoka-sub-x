//go:build !windows

package app

import (
	"os"
	"os/exec"
)

func configureBootstrapProcess(_ *exec.Cmd) {}

// attachBootstrapProcess and stopStaleBootstrapProcesses exist for Windows,
// where a uv left running locks the files the next install replaces. Elsewhere
// a file in use can still be removed and replaced.
func attachBootstrapProcess(_ *os.Process) {}

func stopStaleBootstrapProcesses(_ ...string) {}
