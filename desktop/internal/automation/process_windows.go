//go:build windows

package automation

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"syscall"
)

const (
	automationCreateNewProcessGroup = 0x00000200
	automationCreateNoWindow        = 0x08000000
)

func configureAutomationProcess(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: automationCreateNewProcessGroup | automationCreateNoWindow,
		HideWindow:    true,
	}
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
	taskkill := exec.Command("taskkill", "/PID", strconv.Itoa(command.Process.Pid), "/T", "/F")
	taskkill.SysProcAttr = &syscall.SysProcAttr{CreationFlags: automationCreateNoWindow, HideWindow: true}
	if err := taskkill.Run(); err == nil || errors.Is(err, os.ErrProcessDone) {
		return
	}
	_ = command.Process.Kill()
}
