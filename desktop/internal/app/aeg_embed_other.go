//go:build !windows || !amd64

package app

func platformAegPack(string) *aegPack { return nil }
