package hotpatch

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	manifestTimeout = 30 * time.Second
	// Far above any real patch; only guards against a runaway archive.
	maxUnpackedSize = 1 << 30
)

// Manifest is hot.json.
type Manifest struct {
	Schema    int        `json:"schema"`
	Base      string     `json:"base"`
	Patch     int        `json:"patch"`
	Artifacts []Artifact `json:"artifacts"`
}

type Artifact struct {
	Platform string `json:"platform"`
	URL      string `json:"url"`
	SHA256   string `json:"sha256"`
	Size     int64  `json:"size"`
}

// Check fetches the manifest and stages a newer patch for the next launch.
// running is the patch this process runs on (nil for the embedded copy). A nil
// error means there is nothing left to do until the next periodic check.
func (s *Store) Check(ctx context.Context, client *http.Client, manifestURL string, running *Active) error {
	manifest, err := fetchManifest(ctx, client, manifestURL)
	if err != nil {
		return err
	}
	artifact, wanted := s.wanted(manifest, running)
	if !wanted {
		return nil
	}
	source, err := resolveURL(manifestURL, artifact.URL)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(s.root, downloadsDir), 0o755); err != nil {
		return err
	}
	part := filepath.Join(s.root, downloadsDir, artifact.SHA256+".part")
	if err := download(ctx, client, source, part, artifact.Size); err != nil {
		return fmt.Errorf("download patch %d: %w", manifest.Patch, err)
	}
	if err := verifyDigest(part, artifact.SHA256); err != nil {
		_ = os.Remove(part)
		s.update(func(st *state) {
			if st.Failures == nil {
				st.Failures = map[string]int{}
			}
			st.Failures[artifact.SHA256]++
		})
		return fmt.Errorf("patch %d: %w", manifest.Patch, err)
	}
	if err := s.install(part, manifest.Patch, running); err != nil {
		return fmt.Errorf("install patch %d: %w", manifest.Patch, err)
	}
	_ = os.Remove(part)
	log.Printf("hotpatch: patch %d staged for the next launch", manifest.Patch)
	return nil
}

// wanted reports whether the manifest names a patch this build should fetch.
func (s *Store) wanted(manifest *Manifest, running *Active) (Artifact, bool) {
	if manifest.Schema != 1 || manifest.Base != s.base || manifest.Patch <= 0 {
		return Artifact{}, false
	}
	index := slices.IndexFunc(manifest.Artifacts, func(a Artifact) bool { return a.Platform == runtime.GOOS })
	if index < 0 {
		return Artifact{}, false
	}
	artifact := manifest.Artifacts[index]
	if len(artifact.SHA256) != sha256.Size*2 || artifact.Size <= 0 || artifact.URL == "" {
		return Artifact{}, false
	}
	artifact.SHA256 = strings.ToLower(artifact.SHA256)
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.loadForBase()
	if err != nil {
		return Artifact{}, false
	}
	known := 0
	if st.Current != nil {
		known = st.Current.Patch
	}
	if running != nil && running.Patch > known {
		known = running.Patch
	}
	switch {
	case manifest.Patch <= known,
		slices.Contains(st.Bad, manifest.Patch),
		st.Redownloads[strconv.Itoa(manifest.Patch)] > maxRedownloads,
		st.Failures[artifact.SHA256] >= maxDigestFailures:
		return Artifact{}, false
	}
	return artifact, true
}

func (s *Store) update(mutate func(*state)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.loadForBase()
	if err != nil {
		return
	}
	mutate(st)
	s.save(st)
}

// loadForBase reads the state, starting afresh when it belongs to another build.
func (s *Store) loadForBase() (*state, error) {
	st, err := s.load()
	if err != nil {
		return nil, err
	}
	if st.Base != s.base {
		return &state{Base: s.base}, nil
	}
	return st, nil
}

func fetchManifest(ctx context.Context, client *http.Client, manifestURL string) (*Manifest, error) {
	ctx, cancel := context.WithTimeout(ctx, manifestTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, manifestURL, nil)
	if err != nil {
		return nil, err
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNotFound {
		// No patch published for any build yet.
		return &Manifest{}, nil
	}
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("hot manifest: HTTP %d", response.StatusCode)
	}
	var manifest Manifest
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&manifest); err != nil {
		return nil, fmt.Errorf("hot manifest: %w", err)
	}
	return &manifest, nil
}

func resolveURL(manifestURL, artifactURL string) (string, error) {
	base, err := url.Parse(manifestURL)
	if err != nil {
		return "", err
	}
	reference, err := url.Parse(artifactURL)
	if err != nil {
		return "", err
	}
	return base.ResolveReference(reference).String(), nil
}

// download fills part up to size, resuming from whatever an earlier attempt
// (this launch or a previous one) left behind.
func download(ctx context.Context, client *http.Client, source, part string, size int64) error {
	offset := int64(0)
	if info, err := os.Stat(part); err == nil {
		offset = info.Size()
	}
	if offset > size {
		if err := removeAllWithRetry(part); err != nil {
			return err
		}
		offset = 0
	}
	if offset == size {
		return nil
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, source, nil)
	if err != nil {
		return err
	}
	if offset > 0 {
		request.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	flag := os.O_CREATE | os.O_WRONLY
	switch {
	case response.StatusCode == http.StatusPartialContent && offset > 0 && rangeStart(response) == offset:
		flag |= os.O_APPEND
	case response.StatusCode == http.StatusPartialContent:
		// A range other than the one asked for: the partial file cannot be trusted.
		_ = os.Remove(part)
		return errors.New("unexpected range, partial download discarded")
	case response.StatusCode == http.StatusOK:
		// No resume on offer: start over.
		flag |= os.O_TRUNC
		offset = 0
	case response.StatusCode == http.StatusRequestedRangeNotSatisfiable:
		_ = os.Remove(part)
		return errors.New("stale partial download discarded")
	default:
		return fmt.Errorf("HTTP %d", response.StatusCode)
	}
	file, err := openFileWithRetry(part, flag)
	if err != nil {
		return err
	}
	remaining := size - offset
	written, copyErr := io.Copy(file, io.LimitReader(response.Body, remaining+1))
	closeErr := file.Close()
	if written > remaining {
		_ = os.Remove(part)
		return errors.New("download is larger than the manifest says")
	}
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	if written < remaining {
		return io.ErrUnexpectedEOF
	}
	return nil
}

func rangeStart(response *http.Response) int64 {
	// Content-Range: bytes <start>-<end>/<total>
	value := strings.TrimPrefix(response.Header.Get("Content-Range"), "bytes ")
	start, _, ok := strings.Cut(value, "-")
	if !ok {
		return -1
	}
	parsed, err := strconv.ParseInt(start, 10, 64)
	if err != nil {
		return -1
	}
	return parsed
}

func verifyDigest(path, expected string) error {
	file, err := openWithRetry(path)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return err
	}
	if actual := hex.EncodeToString(hash.Sum(nil)); actual != expected {
		return fmt.Errorf("sha256 mismatch: got %s", actual)
	}
	return nil
}

// install unpacks the archive beside the live patches and commits it with a
// rename, then records it as pending for the next launch.
func (s *Store) install(archive string, patch int, running *Active) error {
	staging, err := os.MkdirTemp(s.root, strconv.Itoa(patch)+stagingMark+"*")
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = removeAllWithRetry(staging)
		}
	}()
	if err := unpack(archive, staging); err != nil {
		return err
	}
	if !filesPresent(staging) {
		return errors.New("unpacked files do not match " + filesName)
	}
	destination := s.patchDir(patch)
	if err := removeAllWithRetry(destination); err != nil {
		return err
	}
	if err := renameWithRetry(staging, destination); err != nil {
		return err
	}
	committed = true
	s.mu.Lock()
	st, err := s.loadForBase()
	if err == nil {
		st.Current = &installed{Patch: patch, Status: statusPending}
		err = s.save(st)
	}
	s.mu.Unlock()
	if err != nil {
		return err
	}
	keep := []int{patch}
	if running != nil {
		keep = append(keep, running.Patch)
	}
	s.prune(keep...)
	return nil
}

func unpack(archive, destination string) error {
	var reader *zip.ReadCloser
	err := retryFile(func() error {
		var openErr error
		reader, openErr = zip.OpenReader(archive)
		return openErr
	})
	if err != nil {
		return err
	}
	defer reader.Close()
	var total uint64
	for _, file := range reader.File {
		total += file.UncompressedSize64
		if total > maxUnpackedSize {
			return errors.New("archive is too large")
		}
		if strings.HasSuffix(file.Name, "/") {
			continue
		}
		name := filepath.FromSlash(file.Name)
		if !filepath.IsLocal(name) {
			return fmt.Errorf("invalid path %q", file.Name)
		}
		if err := unpackFile(file, filepath.Join(destination, name)); err != nil {
			return fmt.Errorf("%s: %w", file.Name, err)
		}
	}
	return nil
}

func unpackFile(file *zip.File, destination string) error {
	input, err := file.Open()
	if err != nil {
		return err
	}
	defer input.Close()
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		return err
	}
	output, err := openFileWithRetry(destination, os.O_CREATE|os.O_WRONLY|os.O_TRUNC)
	if err != nil {
		return err
	}
	if _, err := io.Copy(output, io.LimitReader(input, int64(file.UncompressedSize64))); err != nil {
		output.Close()
		return err
	}
	return output.Close()
}
