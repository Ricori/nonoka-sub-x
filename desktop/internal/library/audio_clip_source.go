package library

import "errors"

// ResolveAudioClipSource returns the editor's cached-first media file and all
// source paths that an export must protect, without updating access metadata.
func ResolveAudioClipSource(service *Service, id string) (string, []string, error) {
	if service == nil {
		return "", nil, errors.New("media library is unavailable")
	}
	entry, err := service.entryByID(id)
	if err != nil {
		return "", nil, err
	}
	source := service.cachedPath(id)
	if source == "" {
		source = entry.SourcePath
	}
	if source == "" || !fileExists(source) {
		return "", nil, errors.New("local media is missing; relink it first")
	}
	protectedPaths := []string{source}
	if entry.SourcePath != "" && !samePath(source, entry.SourcePath) {
		protectedPaths = append(protectedPaths, entry.SourcePath)
	}
	return source, protectedPaths, nil
}
