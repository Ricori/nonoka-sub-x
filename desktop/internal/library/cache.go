package library

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

const (
	defaultCacheLimitGB = 20.0
	bytesPerGB          = int64(1024 * 1024 * 1024)
)

type CacheConfig struct {
	Schema  int     `json:"schema"`
	LimitGB float64 `json:"limitGB"`
}

type CacheStatus struct {
	Directory  string  `json:"directory"`
	LimitGB    float64 `json:"limitGB"`
	LimitBytes int64   `json:"limitBytes"`
	Bytes      int64   `json:"bytes"`
	Files      int     `json:"files"`
}

type cacheCandidate struct {
	path       string
	size       int64
	lastAccess int64
	active     bool
}

type quarantinedFile struct {
	originalPath string
	parkedPath   string
}

func defaultCacheConfig() CacheConfig {
	return CacheConfig{Schema: 1, LimitGB: defaultCacheLimitGB}
}

func (s *Service) CacheStatus() CacheStatus {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	return s.cacheStatusLocked()
}

func (s *Service) SetCacheLimitGB(limit float64) (CacheStatus, error) {
	if math.IsNaN(limit) || math.IsInf(limit, 0) || limit < 1 || limit > 1024 {
		return s.CacheStatus(), errors.New("cache limit must be between 1 and 1024 GB")
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	previous := s.cacheConfig
	s.cacheConfig = CacheConfig{Schema: 1, LimitGB: limit}
	if err := s.writeCacheConfigLocked(); err != nil {
		s.cacheConfig = previous
		return s.cacheStatusLocked(), err
	}
	if err := s.convergeCacheLocked(); err != nil {
		return s.cacheStatusLocked(), err
	}
	return s.cacheStatusLocked(), nil
}

// CacheMedia creates a disposable working copy for task execution. Importing a
// video remains fast and does not duplicate it until the media is actually used.
func (s *Service) CacheMedia(id string) (string, error) {
	if !validID(id) {
		return "", errors.New("invalid media id")
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	// Relink uses the same cacheMu -> mu lock order. Read the source only after
	// acquiring cacheMu so a caller that waited through a relink cannot cache the
	// path that was current before the relink completed.
	entry, err := s.entryByID(id)
	if err != nil {
		return "", err
	}
	if cached := s.cachedPathLocked(id); cached != "" {
		s.touchEntry(id)
		return cached, nil
	}
	// An erased copy already lives in the cache; a second copy would only double it.
	if entry.ErasedFrom != "" && fileExists(entry.SourcePath) {
		s.touchEntry(id)
		return entry.SourcePath, nil
	}
	if !fileExists(entry.SourcePath) {
		return "", errors.New("local media is missing; relink it first")
	}
	extension := strings.ToLower(filepath.Ext(entry.SourcePath))
	if _, ok := supportedExtensions[extension]; !ok {
		return "", errors.New("unsupported media format")
	}
	destination := filepath.Join(s.cacheDirectory(), id+extension)
	if samePath(entry.SourcePath, destination) {
		return destination, nil
	}
	part := destination + ".part"
	_ = os.Remove(part)
	input, err := os.Open(entry.SourcePath)
	if err != nil {
		return "", err
	}
	output, err := os.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		_ = input.Close()
		return "", err
	}
	_, copyErr := io.Copy(output, input)
	inputErr := input.Close()
	closeErr := output.Close()
	if copyErr != nil || inputErr != nil || closeErr != nil {
		_ = os.Remove(part)
		return "", errors.Join(copyErr, inputErr, closeErr)
	}
	if err := os.Rename(part, destination); err != nil {
		_ = os.Remove(part)
		return "", err
	}
	s.touchEntry(id)
	if err := s.convergeCacheLocked(); err != nil {
		return destination, err
	}
	if !fileExists(destination) {
		return entry.SourcePath, nil
	}
	return destination, nil
}

func (s *Service) ClearVideoCache() (CacheStatus, error) {
	s.cacheMu.Lock()
	s.mu.RLock()
	active := s.activeMedia
	transcoding := make(map[string]struct{}, len(s.transcodeCancels))
	for id := range s.transcodeCancels {
		transcoding[id] = struct{}{}
	}
	s.mu.RUnlock()
	entries, err := os.ReadDir(s.cacheDirectory())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		status := s.cacheStatusLocked()
		s.cacheMu.Unlock()
		return status, err
	}
	var removeErr error
	for _, entry := range entries {
		if entry.IsDir() {
			if entry.Name() == "frame-index" {
				indexDirectories, _ := os.ReadDir(s.frameIndexDirectory())
				for _, indexDirectory := range indexDirectories {
					if !indexDirectory.IsDir() || !validID(indexDirectory.Name()) ||
						(active != "" && indexDirectory.Name() == active) {
						continue
					}
					removeErr = errors.Join(removeErr, os.RemoveAll(filepath.Join(s.frameIndexDirectory(), indexDirectory.Name())))
				}
			}
			continue
		}
		fileID := cacheFileID(entry.Name())
		if active != "" && fileID == active {
			continue
		}
		if strings.HasSuffix(strings.ToLower(entry.Name()), ".part") {
			if _, busy := transcoding[fileID]; busy {
				continue
			}
		}
		if isCacheFile(entry.Name()) || strings.HasSuffix(strings.ToLower(entry.Name()), ".part") {
			removeErr = errors.Join(removeErr, os.Remove(filepath.Join(s.cacheDirectory(), entry.Name())))
		}
	}
	for _, path := range s.proxyFiles() {
		id := proxyFileID(filepath.Base(path))
		if active != "" && id == active {
			continue
		}
		removeErr = errors.Join(removeErr, os.Remove(path))
	}
	s.mu.RLock()
	var builds []string
	for id := range s.proxyCancels {
		if active == "" || id != active {
			builds = append(builds, id)
		}
	}
	s.mu.RUnlock()
	for _, id := range builds {
		s.cancelProxy(id)
	}
	status := s.cacheStatusLocked()
	s.cacheMu.Unlock()
	s.emitChanged()
	return status, removeErr
}

func (s *Service) SetActiveMedia(id string) error {
	if id != "" && !validID(id) {
		return errors.New("invalid media id")
	}
	s.mu.Lock()
	s.activeMedia = id
	s.mu.Unlock()
	return nil
}

func (s *Service) removeCachedMedia(id string) error {
	if !validID(id) {
		return errors.New("invalid media id")
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	return s.removeCachedMediaLocked(id)
}

func (s *Service) removeCachedMediaLocked(id string) error {
	entries, err := os.ReadDir(s.cacheDirectory())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var result error
	for _, entry := range entries {
		if !entry.IsDir() && cacheFileID(entry.Name()) == id {
			if err := os.Remove(filepath.Join(s.cacheDirectory(), entry.Name())); err != nil && !errors.Is(err, os.ErrNotExist) {
				result = errors.Join(result, err)
			}
		}
	}
	return errors.Join(result, s.dropPreviewDerivativesLocked(id))
}

// dropPreviewDerivatives removes source-specific preview data, including its
// proxy, filmstrips, and the Aeg frame-index sidecar.
func (s *Service) dropPreviewDerivatives(id string) error {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	return s.dropPreviewDerivativesLocked(id)
}

func (s *Service) dropPreviewDerivativesLocked(id string) error {
	s.cancelProxy(id)
	var result error
	if err := os.Remove(s.proxyPath(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
		result = err
	}
	if err := os.RemoveAll(filepath.Join(s.root, "temporary", "filmstrip", id)); err != nil {
		result = errors.Join(result, err)
	}
	if err := os.RemoveAll(filepath.Join(s.frameIndexDirectory(), id)); err != nil {
		result = errors.Join(result, err)
	}
	return result
}

func (s *Service) quarantineCachedMediaLocked(id string) ([]quarantinedFile, error) {
	entries, err := os.ReadDir(s.cacheDirectory())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var quarantined []quarantinedFile
	for _, entry := range entries {
		if entry.IsDir() || cacheFileID(entry.Name()) != id || !isCacheFile(entry.Name()) {
			continue
		}
		parked, err := quarantineFile(filepath.Join(s.cacheDirectory(), entry.Name()), s.cacheDirectory(), "."+id+"-relink-*.part")
		if err != nil {
			return quarantined, errors.Join(err, restoreQuarantinedFiles(quarantined))
		}
		if parked.parkedPath != "" {
			quarantined = append(quarantined, parked)
		}
	}
	return quarantined, nil
}

func quarantineFile(path, directory, pattern string) (quarantinedFile, error) {
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return quarantinedFile{}, nil
	} else if err != nil {
		return quarantinedFile{}, err
	}
	placeholder, err := os.CreateTemp(directory, pattern)
	if err != nil {
		return quarantinedFile{}, err
	}
	parkedPath := placeholder.Name()
	if err := placeholder.Close(); err != nil {
		return quarantinedFile{}, errors.Join(err, os.Remove(parkedPath))
	}
	if err := os.Remove(parkedPath); err != nil {
		return quarantinedFile{}, errors.Join(err, os.Remove(parkedPath))
	}
	if err := os.Rename(path, parkedPath); err != nil {
		return quarantinedFile{}, errors.Join(err, os.Remove(parkedPath))
	}
	return quarantinedFile{originalPath: path, parkedPath: parkedPath}, nil
}

func restoreQuarantinedFiles(files []quarantinedFile) error {
	var result error
	for index := len(files) - 1; index >= 0; index-- {
		file := files[index]
		if file.parkedPath == "" {
			continue
		}
		if err := os.Rename(file.parkedPath, file.originalPath); err != nil {
			result = errors.Join(result, err)
		}
	}
	return result
}

func removeQuarantinedFiles(files []quarantinedFile) error {
	var result error
	for _, file := range files {
		if file.parkedPath == "" {
			continue
		}
		if err := os.Remove(file.parkedPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			result = errors.Join(result, err)
		}
	}
	return result
}

func (s *Service) invalidateMediaDerivedCachesLocked(id string) {
	prefix := id + "|"
	for key := range s.audioPCM {
		if strings.HasPrefix(key, prefix) {
			delete(s.audioPCM, key)
		}
	}
	for key := range s.spectrumMagnitudes {
		if strings.HasPrefix(key, prefix) {
			delete(s.spectrumMagnitudes, key)
		}
	}
	delete(s.keyframes, id)
	delete(s.keyframeFrameTimes, id)
}

func (s *Service) cachedPath(id string) string {
	// The media server calls this for every byte-range request. Cache writes
	// install by rename, so path lookup must not wait behind a long source copy.
	return s.cachedPathLocked(id)
}

func (s *Service) cachedPathLocked(id string) string {
	if !validID(id) {
		return ""
	}
	entries, err := os.ReadDir(s.cacheDirectory())
	if err != nil {
		return ""
	}
	for _, entry := range entries {
		if !entry.IsDir() && cacheFileID(entry.Name()) == id && isCacheFile(entry.Name()) {
			return filepath.Join(s.cacheDirectory(), entry.Name())
		}
	}
	return ""
}

func (s *Service) entryByID(id string) (Entry, error) {
	if !validID(id) {
		return Entry{}, errors.New("invalid media id")
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, entry := range s.entries {
		if entry.ID == id {
			return entry, nil
		}
	}
	return Entry{}, errors.New("media entry not found")
}

func (s *Service) touchEntry(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for index := range s.entries {
		if s.entries[index].ID == id {
			s.entries[index].LastAccess = time.Now().UnixMilli()
			_ = s.saveLocked()
			return
		}
	}
}

func (s *Service) cacheStatusLocked() CacheStatus {
	status := CacheStatus{
		Directory:  s.cacheDirectory(),
		LimitGB:    s.cacheConfig.LimitGB,
		LimitBytes: cacheLimitBytes(s.cacheConfig.LimitGB),
	}
	entries, _ := os.ReadDir(s.cacheDirectory())
	for _, entry := range entries {
		if entry.IsDir() || !isCacheFile(entry.Name()) {
			continue
		}
		if info, err := entry.Info(); err == nil {
			status.Bytes += info.Size()
			status.Files++
		}
	}
	for _, path := range s.proxyFiles() {
		if info, err := os.Stat(path); err == nil {
			status.Bytes += info.Size()
			status.Files++
		}
	}
	// Erased copies take room in the cache too, though nothing evicts them.
	erased, _ := os.ReadDir(filepath.Join(s.cacheDirectory(), erasedDirName))
	for _, entry := range erased {
		if entry.IsDir() || erasedFileID(entry.Name()) == "" {
			continue
		}
		if info, err := entry.Info(); err == nil {
			status.Bytes += info.Size()
			status.Files++
		}
	}
	return status
}

func (s *Service) loadCacheConfig() error {
	data, err := os.ReadFile(s.cachePath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var config CacheConfig
	if err := json.Unmarshal(data, &config); err != nil {
		return fmt.Errorf("read cache settings: %w", err)
	}
	if config.LimitGB < 1 || config.LimitGB > 1024 || math.IsNaN(config.LimitGB) || math.IsInf(config.LimitGB, 0) {
		config.LimitGB = defaultCacheLimitGB
	}
	config.Schema = 1
	s.cacheConfig = config
	return nil
}

func (s *Service) writeCacheConfigLocked() error {
	data, err := json.MarshalIndent(s.cacheConfig, "", "  ")
	if err != nil {
		return err
	}
	temporary, err := os.CreateTemp(s.root, ".cache-*.tmp")
	if err != nil {
		return err
	}
	name := temporary.Name()
	defer os.Remove(name)
	if err := temporary.Chmod(0o600); err == nil {
		_, err = temporary.Write(append(data, '\n'))
	}
	closeErr := temporary.Close()
	if err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(name, s.cachePath)
	}
	return err
}

func (s *Service) convergeCache() error {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	return s.convergeCacheLocked()
}

func (s *Service) convergeCacheLocked() error {
	entries, err := os.ReadDir(s.cacheDirectory())
	if err != nil {
		return err
	}
	s.mu.RLock()
	lastAccess := make(map[string]int64, len(s.entries))
	for _, entry := range s.entries {
		lastAccess[entry.ID] = entry.LastAccess
	}
	active := s.activeMedia
	transcoding := make(map[string]struct{}, len(s.transcodeCancels))
	for id := range s.transcodeCancels {
		transcoding[id] = struct{}{}
	}
	s.mu.RUnlock()
	var candidates []cacheCandidate
	var total int64
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		path := filepath.Join(s.cacheDirectory(), entry.Name())
		if strings.HasSuffix(strings.ToLower(entry.Name()), ".part") {
			if _, busy := transcoding[cacheFileID(entry.Name())]; busy {
				continue
			}
			_ = os.Remove(path)
			continue
		}
		if !isCacheFile(entry.Name()) {
			continue
		}
		info, statErr := entry.Info()
		if statErr != nil {
			continue
		}
		id := cacheFileID(entry.Name())
		access := lastAccess[id]
		if access == 0 {
			access = info.ModTime().UnixMilli()
		}
		candidate := cacheCandidate{path: path, size: info.Size(), lastAccess: access, active: id == active}
		candidates = append(candidates, candidate)
		total += candidate.size
	}
	// Proxies share the media cache budget and access time, so an idle video's
	// proxy is evicted along with its cached source.
	for _, path := range s.proxyFiles() {
		info, statErr := os.Stat(path)
		if statErr != nil {
			continue
		}
		id := proxyFileID(filepath.Base(path))
		access := lastAccess[id]
		if access == 0 {
			access = info.ModTime().UnixMilli()
		}
		candidates = append(candidates, cacheCandidate{path: path, size: info.Size(), lastAccess: access, active: id == active})
		total += info.Size()
	}
	limit := cacheLimitBytes(s.cacheConfig.LimitGB)
	sort.SliceStable(candidates, func(i, j int) bool { return candidates[i].lastAccess < candidates[j].lastAccess })
	for _, candidate := range candidates {
		if total <= limit {
			break
		}
		if candidate.active {
			continue
		}
		if err := os.Remove(candidate.path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		total -= candidate.size
	}
	return nil
}

func cacheLimitBytes(limitGB float64) int64 {
	return int64(limitGB * float64(bytesPerGB))
}

func cacheFileID(name string) string {
	if dot := strings.IndexByte(name, '.'); dot >= 0 {
		return name[:dot]
	}
	return name
}

func isCacheFile(name string) bool {
	if strings.HasSuffix(strings.ToLower(name), ".part") {
		return false
	}
	_, ok := supportedExtensions[strings.ToLower(filepath.Ext(name))]
	return ok
}

func samePath(left, right string) bool {
	left, leftErr := filepath.Abs(left)
	right, rightErr := filepath.Abs(right)
	if leftErr != nil || rightErr != nil {
		return false
	}
	cleanLeft, cleanRight := filepath.Clean(left), filepath.Clean(right)
	if runtime.GOOS == "windows" {
		if strings.EqualFold(cleanLeft, cleanRight) {
			return true
		}
	} else if cleanLeft == cleanRight {
		return true
	}
	leftInfo, leftStatErr := os.Stat(cleanLeft)
	rightInfo, rightStatErr := os.Stat(cleanRight)
	return leftStatErr == nil && rightStatErr == nil && os.SameFile(leftInfo, rightInfo)
}

// proxyFiles lists completed proxies; a build's .part file is not ready.
func (s *Service) proxyFiles() []string {
	entries, err := os.ReadDir(s.proxyDirectory())
	if err != nil {
		return nil
	}
	var paths []string
	for _, entry := range entries {
		if !entry.IsDir() && strings.EqualFold(filepath.Ext(entry.Name()), ".mp4") && validID(proxyFileID(entry.Name())) {
			paths = append(paths, filepath.Join(s.proxyDirectory(), entry.Name()))
		}
	}
	return paths
}

func proxyFileID(name string) string { return strings.TrimSuffix(name, filepath.Ext(name)) }
