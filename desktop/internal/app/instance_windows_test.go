//go:build windows

package app

import (
	"testing"
	"time"
)

func TestSecondLaunchSignalsTheRunningInstance(t *testing.T) {
	directory := t.TempDir()
	first, ok := claimInstance(directory)
	if !ok {
		t.Fatal("first launch was refused")
	}
	launched := make(chan struct{}, 1)
	first.listen(func() { launched <- struct{}{} })

	if _, ok := claimInstance(directory); ok {
		t.Fatal("second launch was not refused")
	}
	select {
	case <-launched:
	case <-time.After(5 * time.Second):
		t.Fatal("running instance was not signalled")
	}
	other, ok := claimInstance(t.TempDir())
	if !ok {
		t.Fatal("another data directory was refused")
	}
	other.release()

	first.release()
	first.release()
	next, ok := claimInstance(directory)
	if !ok {
		t.Fatal("launch after release was refused")
	}
	next.release()
}
