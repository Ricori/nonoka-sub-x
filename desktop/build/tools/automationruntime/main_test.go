package main

import (
	"path/filepath"
	"testing"
)

func TestWindowsPrebuilt(t *testing.T) {
	root := filepath.Join("..", "..", "..", "third_party")
	lock, err := readLock(filepath.Join(root, "luajit.lock.json"))
	if err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(root, "luajit", "windows-amd64.zip")
	if err := stagePrebuilt(archive, t.TempDir(), lock); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"checksum", "revision", "profile"} {
		t.Run(field, func(t *testing.T) {
			bad := lock
			switch field {
			case "checksum":
				bad.WindowsAMD64SHA256 = ""
			case "revision":
				bad.Revision += "-other"
			case "profile":
				bad.CompatibilityDefine = ""
			}
			if err := stagePrebuilt(archive, t.TempDir(), bad); err == nil {
				t.Fatal("accepted mismatched " + field)
			}
		})
	}
}
