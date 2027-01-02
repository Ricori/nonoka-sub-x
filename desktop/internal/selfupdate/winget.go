package selfupdate

import (
	"os"
	"path/filepath"
	"strings"
)

const (
	wingetPackagePrefix = "ricori.nonokasubx_"
	wingetPackageID     = "ricori.nonokasubx"
	wingetCommandBinary = "nonoka-sub-x.exe"
)

var isWinGetManaged = detectWinGetManaged

func detectWinGetManaged() bool {
	raw, err := os.Executable()
	if err != nil {
		return false
	}
	resolved := resolveSymlinkPath(raw)
	return isWinGetExecutablePath(raw) || isWinGetExecutablePath(resolved) || hasWinGetInstallLocation(resolved)
}

func isWinGetExecutablePath(exePath string) bool {
	if strings.TrimSpace(exePath) == "" {
		return false
	}
	clean := filepath.ToSlash(strings.ToLower(filepath.Clean(exePath)))
	parts := strings.Split(clean, "/")
	for index := 0; index+2 < len(parts); index++ {
		if parts[index] != "winget" {
			continue
		}
		if parts[index+1] == "packages" && (strings.HasPrefix(parts[index+2], wingetPackagePrefix) || parts[index+2] == wingetPackageID) {
			return true
		}
		if parts[index+1] == "links" && parts[index+2] == wingetCommandBinary {
			return true
		}
	}
	return false
}
