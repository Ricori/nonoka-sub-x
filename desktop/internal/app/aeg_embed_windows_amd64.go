package app

import _ "embed"

//go:embed aeg-windows-amd64.zip
var aegWindowsArchive []byte

//go:embed aeg-windows-amd64.sha256
var aegWindowsDigest string

func platformAegPack(dataDir string) *aegPack {
	return newAegPack(dataDir, aegWindowsDigest, aegWindowsArchive)
}
