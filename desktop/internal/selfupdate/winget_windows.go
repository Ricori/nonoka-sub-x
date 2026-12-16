//go:build windows

package selfupdate

import (
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/registry"
)

const uninstallRegistryPath = `Software\Microsoft\Windows\CurrentVersion\Uninstall`

func hasWinGetInstallLocation(executable string) bool {
	if strings.TrimSpace(executable) == "" {
		return false
	}
	exeDir := strings.ToLower(filepath.Clean(filepath.Dir(executable)))
	for _, root := range []registry.Key{registry.CURRENT_USER, registry.LOCAL_MACHINE} {
		if matchWinGetUninstallRoot(root, exeDir) {
			return true
		}
	}
	return false
}

func matchWinGetUninstallRoot(root registry.Key, exeDir string) bool {
	uninstall, err := registry.OpenKey(root, uninstallRegistryPath, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return false
	}
	defer uninstall.Close()

	names, err := uninstall.ReadSubKeyNames(-1)
	if err != nil {
		return false
	}
	for _, name := range names {
		lower := strings.ToLower(name)
		if !strings.HasPrefix(lower, wingetPackagePrefix) && lower != wingetPackageID {
			continue
		}
		subkey, err := registry.OpenKey(uninstall, name, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		location, _, err := subkey.GetStringValue("InstallLocation")
		_ = subkey.Close()
		if err == nil && strings.TrimSpace(location) != "" && strings.ToLower(filepath.Clean(location)) == exeDir {
			return true
		}
	}
	return false
}
