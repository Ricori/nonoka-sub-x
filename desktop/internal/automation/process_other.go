//go:build !windows

package automation

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"syscall"
)

func configureAutomationProcess(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func runAutomationProcess(ctx context.Context, command *exec.Cmd) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := command.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- command.Wait() }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		terminateAutomationTree(command)
		<-done
		return ctx.Err()
	}
}

func terminateAutomationTree(command *exec.Cmd) {
	if command == nil || command.Process == nil {
		return
	}
	err := syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
	if errors.Is(err, os.ErrProcessDone) || errors.Is(err, syscall.ESRCH) {
		return
	}
	_ = command.Process.Kill()
}
