//go:build !production || noupdate

package selfupdate

// Development and noupdate test builds never self-update on their own; set
// NONOKA_UPDATE_MANIFEST to exercise the flow against a test manifest.
const productionBuild = false
