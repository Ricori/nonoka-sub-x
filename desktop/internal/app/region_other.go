//go:build !windows

package app

import (
	"os"
	"strings"
)

// localTimeZone is the IANA name of the clock setting, such as
// "Asia/Shanghai": TZ when set, else where /etc/localtime points.
func localTimeZone() string {
	if zone := strings.TrimPrefix(strings.TrimSpace(os.Getenv("TZ")), ":"); zone != "" {
		return zoneNameFromPath(zone)
	}
	target, err := os.Readlink("/etc/localtime")
	if err != nil {
		return ""
	}
	return zoneNameFromPath(target)
}

// zoneNameFromPath keeps what follows "zoneinfo/" in a path to a zone file.
func zoneNameFromPath(value string) string {
	if _, name, found := strings.Cut(value, "zoneinfo/"); found {
		return name
	}
	return value
}
