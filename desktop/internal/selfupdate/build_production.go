//go:build production && !noupdate

package selfupdate

// Release builds carry the production tag (see build/windows/Taskfile.yml), and
// only those check the update manifest on their own. Adding the noupdate tag
// keeps Wails in production mode while disabling self-update for test builds.
const productionBuild = true
