//go:build windows

package app

import winregistry "golang.org/x/sys/windows/registry"

// localTimeZone is the Windows time zone key, such as "China Standard Time".
// The key is never translated, unlike the display names beside it.
func localTimeZone() string {
	key, err := winregistry.OpenKey(winregistry.LOCAL_MACHINE,
		`SYSTEM\CurrentControlSet\Control\TimeZoneInformation`, winregistry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer key.Close()
	name, _, err := key.GetStringValue("TimeZoneKeyName")
	if err != nil {
		return ""
	}
	return name
}
