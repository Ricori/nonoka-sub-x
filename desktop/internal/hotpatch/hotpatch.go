// Package hotpatch swaps the renderer and the Python sidecar sources for a
// newer copy downloaded in the background, without a new desktop build. A
// patch only ever applies to the exact Go build it was made for, takes effect
// on the next launch, and falls back to the embedded copy whenever it is
// missing, damaged or fails to come up healthy.
package hotpatch

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

const (
	stateName    = "state.json"
	filesName    = "FILES.json"
	downloadsDir = "downloads"
	stagingMark  = ".staging-"

	// A patch gets this many launches to report healthy before it is dropped.
	maxTrialLaunches = 2
	// Give up on a patch whose files keep disappearing (antivirus quarantine).
	maxRedownloads = 3
	// Give up on an archive whose digest keeps coming out wrong.
	maxDigestFailures = 3
)

const (
	statusPending = "pending"
	statusTrial   = "trial"
	statusGood    = "good"
)

// Files every patch must carry, checked against FILES.json.
var requiredFiles = []string{"frontend/index.html", "nonoka_x/STAGED.json", "nonoka_x/resources.zip"}

type installed struct {
	Patch    int    `json:"patch"`
	Status   string `json:"status"`
	Attempts int    `json:"attempts"`
}

type state struct {
	Base        string         `json:"base"`
	Current     *installed     `json:"current,omitempty"`
	Bad         []int          `json:"bad,omitempty"`
	Failures    map[string]int `json:"failures,omitempty"`
	Redownloads map[string]int `json:"redownloads,omitempty"`
}

type fileEntry struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
}

// Store owns the hotpatch directory under the data directory.
type Store struct {
	mu   sync.Mutex
	root string
	base string
}

// Active is the patch this process runs on.
type Active struct {
	Patch  int
	dir    string
	failed atomic.Bool
}

// Open returns the store for the build whose version is base.
func Open(dataDirectory, base string) *Store {
	return &Store{root: filepath.Join(dataDirectory, "hotpatch"), base: base}
}

// Frontend serves the patched renderer.
func (a *Active) Frontend() fs.FS { return os.DirFS(filepath.Join(a.dir, "frontend")) }

// Resources holds nonoka_x/STAGED.json and nonoka_x/resources.zip.
func (a *Active) Resources() fs.FS { return os.DirFS(a.dir) }

// Fail keeps this launch from vouching for the patch.
func (a *Active) Fail() { a.failed.Store(true) }

// Select picks the patch for this launch, counting it as one trial. It must run
// once per process, after the single-instance claim. Any error means the
// embedded copy: a launch is never refused over a patch.
func (s *Store) Select() *Active {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.load()
	if err != nil {
		log.Printf("hotpatch: %v", err)
		return nil
	}
	if st.Base != s.base {
		// A different build installed: its own embedded copy supersedes every patch.
		if st.Base != "" {
			s.clear()
		}
		s.save(&state{Base: s.base})
		return nil
	}
	current := st.Current
	if current == nil {
		return nil
	}
	dir := s.patchDir(current.Patch)
	if !filesPresent(dir) {
		// Files went missing after install, most likely quarantined: fetch again.
		log.Printf("hotpatch: patch %d is incomplete, downloading it again", current.Patch)
		st.Current = nil
		st.bumpRedownloads(current.Patch)
		_ = removeAllWithRetry(dir)
		s.save(st)
		return nil
	}
	switch current.Status {
	case statusPending:
		current.Status = statusTrial
		current.Attempts = 1
	case statusTrial:
		current.Attempts++
		if current.Attempts > maxTrialLaunches {
			log.Printf("hotpatch: patch %d never came up healthy, dropping it", current.Patch)
			st.markBad(current.Patch)
			st.Current = nil
			_ = removeAllWithRetry(dir)
			s.save(st)
			return nil
		}
	case statusGood:
	default:
		st.Current = nil
		s.save(st)
		return nil
	}
	// Without a recorded attempt a crashing patch would loop forever.
	if err := s.save(st); err != nil {
		return nil
	}
	return &Active{Patch: current.Patch, dir: dir}
}

// MarkHealthy records that the running patch came up. A no-op once a newer
// patch has been staged over it, or when something failed this launch.
func (s *Store) MarkHealthy(active *Active) {
	if active == nil || active.failed.Load() {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.load()
	if err != nil || st.Current == nil || st.Current.Patch != active.Patch || st.Current.Status != statusTrial {
		return
	}
	st.Current.Status = statusGood
	st.Current.Attempts = 0
	s.save(st)
}

func (s *Store) patchDir(patch int) string { return filepath.Join(s.root, strconv.Itoa(patch)) }

func (s *Store) load() (*state, error) {
	data, err := os.ReadFile(filepath.Join(s.root, stateName))
	if errors.Is(err, fs.ErrNotExist) {
		return &state{}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read state: %w", err)
	}
	var st state
	if err := json.Unmarshal(data, &st); err != nil {
		// A torn or hand-edited file: start over rather than run a patch blind.
		return &state{}, nil
	}
	return &st, nil
}

func (s *Store) save(st *state) error {
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.root, 0o755); err != nil {
		log.Printf("hotpatch: save state: %v", err)
		return err
	}
	path := filepath.Join(s.root, stateName)
	temporary := path + ".tmp"
	if err := os.WriteFile(temporary, append(data, '\n'), 0o644); err != nil {
		log.Printf("hotpatch: save state: %v", err)
		return err
	}
	if err := renameWithRetry(temporary, path); err != nil {
		_ = os.Remove(temporary)
		log.Printf("hotpatch: save state: %v", err)
		return err
	}
	return nil
}

// clear removes everything but the state file, which the caller rewrites.
func (s *Store) clear() {
	entries, err := os.ReadDir(s.root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.Name() != stateName {
			_ = removeAllWithRetry(filepath.Join(s.root, entry.Name()))
		}
	}
}

// prune drops patch and staging directories other than keep. Best effort: a
// directory still locked by a scanner goes on a later pass.
func (s *Store) prune(keep ...int) {
	entries, err := os.ReadDir(s.root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || name == downloadsDir {
			continue
		}
		if patch, err := strconv.Atoi(name); err == nil && slices.Contains(keep, patch) {
			continue
		}
		if _, err := strconv.Atoi(name); err != nil && !strings.Contains(name, stagingMark) {
			continue
		}
		_ = removeAllWithRetry(filepath.Join(s.root, name))
	}
}

func (st *state) markBad(patch int) {
	if !slices.Contains(st.Bad, patch) {
		st.Bad = append(st.Bad, patch)
	}
}

func (st *state) bumpRedownloads(patch int) {
	if st.Redownloads == nil {
		st.Redownloads = map[string]int{}
	}
	st.Redownloads[strconv.Itoa(patch)]++
}

// filesPresent checks every file FILES.json lists by size, one stat each.
func filesPresent(dir string) bool {
	files, err := readFileList(dir)
	if err != nil {
		return false
	}
	for _, entry := range files {
		info, err := os.Stat(filepath.Join(dir, filepath.FromSlash(entry.Path)))
		if err != nil || info.IsDir() || info.Size() != entry.Size {
			return false
		}
	}
	return true
}

func readFileList(dir string) ([]fileEntry, error) {
	data, err := os.ReadFile(filepath.Join(dir, filesName))
	if err != nil {
		return nil, err
	}
	var decoded struct {
		Files []fileEntry `json:"files"`
	}
	if err := json.Unmarshal(data, &decoded); err != nil {
		return nil, err
	}
	listed := make(map[string]bool, len(decoded.Files))
	for _, entry := range decoded.Files {
		if !filepath.IsLocal(filepath.FromSlash(entry.Path)) {
			return nil, fmt.Errorf("invalid path %q", entry.Path)
		}
		listed[entry.Path] = true
	}
	for _, required := range requiredFiles {
		if !listed[required] {
			return nil, fmt.Errorf("%s is missing %s", filesName, required)
		}
	}
	return decoded.Files, nil
}
