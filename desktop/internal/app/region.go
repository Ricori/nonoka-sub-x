package app

import (
	"os"
	"strings"
)

// bootstrapMirrorEnvironment forces the mainland mirror rung on ("1") or off
// ("0"), whatever the clock says: for a user abroad on a mainland clock, or in
// the mainland on another.
const bootstrapMirrorEnvironment = "NONOKA_DOWNLOAD_MIRROR"

// mainlandTimeZones are the clock settings that place a machine in mainland
// China: the Windows time zone key and the IANA names, old aliases included.
// Windows has one key for Beijing and Hong Kong alike, which only costs a Hong
// Kong user a fast mirror tried first.
var mainlandTimeZones = map[string]bool{
	"china standard time": true,
	"asia/shanghai":       true,
	"asia/chongqing":      true,
	"asia/chungking":      true,
	"asia/harbin":         true,
	"asia/urumqi":         true,
	"asia/kashgar":        true,
	"prc":                 true,
}

// inMainlandChina reports whether the launcher downloads should try the
// mainland mirrors first. It reads the machine's clock setting, not its
// address: nothing is sent anywhere to find out. A variable so tests can pin it.
var inMainlandChina = func() bool {
	return mainlandByClock(os.Getenv(bootstrapMirrorEnvironment), localTimeZone())
}

func mainlandByClock(override, zone string) bool {
	switch strings.ToLower(strings.TrimSpace(override)) {
	case "1", "on", "true":
		return true
	case "0", "off", "false":
		return false
	}
	return mainlandTimeZones[strings.ToLower(strings.TrimSpace(zone))]
}
