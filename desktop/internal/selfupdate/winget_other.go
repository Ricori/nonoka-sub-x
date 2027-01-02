//go:build !windows

package selfupdate

func hasWinGetInstallLocation(string) bool {
	return false
}
