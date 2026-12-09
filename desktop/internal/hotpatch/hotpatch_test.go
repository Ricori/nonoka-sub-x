package hotpatch

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const testBase = "0.9.2"

func init() { retryBackoff = time.Millisecond }

func buildPatch(t *testing.T, extra map[string]string) []byte {
	t.Helper()
	files := map[string]string{
		"frontend/index.html":    "<html>patched</html>",
		"frontend/assets/app.js": "console.log(1)",
		"nonoka_x/STAGED.json":   `{"files":[]}`,
		"nonoka_x/resources.zip": "zip-bytes",
	}
	var list []fileEntry
	for name, body := range files {
		list = append(list, fileEntry{Path: name, Size: int64(len(body))})
	}
	listing, _ := json.Marshal(map[string]any{"files": list})
	files[filesName] = string(listing)
	for name, body := range extra {
		files[name] = body
	}
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	for name, body := range files {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		entry.Write([]byte(body))
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

type patchServer struct {
	*httptest.Server
	archive []byte
	patch   int
	digest  string
	hits    atomic.Int32
	ranges  []string
	handler func(w http.ResponseWriter, r *http.Request) bool
}

func newPatchServer(t *testing.T, archive []byte, patch int) *patchServer {
	t.Helper()
	sum := sha256.Sum256(archive)
	server := &patchServer{archive: archive, patch: patch, digest: hex.EncodeToString(sum[:])}
	server.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/hot.json":
			json.NewEncoder(w).Encode(Manifest{Schema: 1, Base: testBase, Patch: server.patch, Artifacts: []Artifact{
				{Platform: runtime.GOOS, URL: "patch.zip", SHA256: server.digest, Size: int64(len(server.archive))},
			}})
		case "/patch.zip":
			server.hits.Add(1)
			server.ranges = append(server.ranges, r.Header.Get("Range"))
			if server.handler != nil && server.handler(w, r) {
				return
			}
			http.ServeContent(w, r, "patch.zip", time.Time{}, bytes.NewReader(server.archive))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	return server
}

func (p *patchServer) manifest() string { return p.URL + "/hot.json" }

func check(t *testing.T, store *Store, server *patchServer, running *Active) error {
	t.Helper()
	return store.Check(context.Background(), server.Client(), server.manifest(), running)
}

func readState(t *testing.T, store *Store) *state {
	t.Helper()
	st, err := store.load()
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func TestPatchLifecycle(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	if store.Select() != nil {
		t.Fatal("fresh store selected a patch")
	}
	server := newPatchServer(t, buildPatch(t, nil), 1)
	if err := check(t, store, server, nil); err != nil {
		t.Fatal(err)
	}
	if st := readState(t, store); st.Current == nil || st.Current.Status != statusPending {
		t.Fatalf("state after install = %+v", st.Current)
	}
	active := store.Select()
	if active == nil || active.Patch != 1 {
		t.Fatalf("Select = %+v", active)
	}
	data, err := fs.ReadFile(active.Frontend(), "index.html")
	if err != nil || string(data) != "<html>patched</html>" {
		t.Fatalf("frontend = %q, %v", data, err)
	}
	store.MarkHealthy(active)
	if st := readState(t, store); st.Current.Status != statusGood {
		t.Fatalf("status = %s", st.Current.Status)
	}
	if store.Select() == nil {
		t.Fatal("healthy patch not selected again")
	}
	// Same patch number again: nothing to fetch.
	if err := check(t, store, server, active); err != nil || server.hits.Load() != 1 {
		t.Fatalf("recheck: err=%v hits=%d", err, server.hits.Load())
	}
}

func TestUnhealthyPatchIsDropped(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	server := newPatchServer(t, buildPatch(t, nil), 1)
	if err := check(t, store, server, nil); err != nil {
		t.Fatal(err)
	}
	for launch := 1; launch <= maxTrialLaunches; launch++ {
		active := store.Select()
		if active == nil {
			t.Fatalf("launch %d: patch not selected", launch)
		}
		active.Fail()
		store.MarkHealthy(active)
	}
	if store.Select() != nil {
		t.Fatal("patch kept after failing every trial")
	}
	st := readState(t, store)
	if st.Current != nil || len(st.Bad) != 1 || st.Bad[0] != 1 {
		t.Fatalf("state = %+v", st)
	}
	if _, err := os.Stat(store.patchDir(1)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("bad patch directory left behind: %v", err)
	}
	if err := check(t, store, server, nil); err != nil || server.hits.Load() != 1 {
		t.Fatalf("bad patch fetched again: err=%v hits=%d", err, server.hits.Load())
	}
}

func TestNewBuildClearsPatches(t *testing.T) {
	data := t.TempDir()
	old := Open(data, "0.9.1")
	server := newPatchServer(t, buildPatch(t, nil), 1)
	old.base = testBase
	if err := check(t, old, server, nil); err != nil {
		t.Fatal(err)
	}
	store := Open(data, "0.9.3")
	if store.Select() != nil {
		t.Fatal("patch for another build selected")
	}
	if _, err := os.Stat(store.patchDir(1)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("old patch left behind: %v", err)
	}
	if st := readState(t, store); st.Base != "0.9.3" || st.Current != nil {
		t.Fatalf("state = %+v", st)
	}
}

func TestQuarantinedPatchIsFetchedAgain(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	server := newPatchServer(t, buildPatch(t, nil), 1)
	if err := check(t, store, server, nil); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(store.patchDir(1), "frontend", "assets", "app.js")); err != nil {
		t.Fatal(err)
	}
	if store.Select() != nil {
		t.Fatal("incomplete patch selected")
	}
	st := readState(t, store)
	if st.Current != nil || len(st.Bad) != 0 || st.Redownloads["1"] != 1 {
		t.Fatalf("state = %+v", st)
	}
	if err := check(t, store, server, nil); err != nil || server.hits.Load() != 2 {
		t.Fatalf("refetch: err=%v hits=%d", err, server.hits.Load())
	}
	if store.Select() == nil {
		t.Fatal("refetched patch not selected")
	}
}

func TestDigestMismatchGivesUp(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	server := newPatchServer(t, buildPatch(t, nil), 1)
	server.digest = strings.Repeat("0", 64)
	for attempt := 1; attempt <= maxDigestFailures; attempt++ {
		if err := check(t, store, server, nil); err == nil {
			t.Fatalf("attempt %d accepted a bad digest", attempt)
		}
	}
	if err := check(t, store, server, nil); err != nil || server.hits.Load() != maxDigestFailures {
		t.Fatalf("kept fetching: err=%v hits=%d", err, server.hits.Load())
	}
	if store.Select() != nil {
		t.Fatal("unverified patch selected")
	}
}

func TestDownloadResumesAfterDrop(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	archive := buildPatch(t, map[string]string{"frontend/big.bin": strings.Repeat("x", 64<<10)})
	server := newPatchServer(t, archive, 1)
	var dropped atomic.Bool
	server.handler = func(w http.ResponseWriter, r *http.Request) bool {
		if dropped.Swap(true) {
			return false
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(archive)))
		w.WriteHeader(http.StatusOK)
		w.Write(archive[:len(archive)/2])
		// Flush first: a connection dropped before any byte is retried by the transport.
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	}
	if err := check(t, store, server, nil); err == nil {
		t.Fatal("dropped download reported success")
	}
	if err := check(t, store, server, nil); err != nil {
		t.Fatal(err)
	}
	if len(server.ranges) != 2 || server.ranges[1] != "bytes="+strconv.Itoa(len(archive)/2)+"-" {
		t.Fatalf("ranges = %q", server.ranges)
	}
	if store.Select() == nil {
		t.Fatal("resumed patch not selected")
	}
}

func TestDownloadRestartsWithoutRangeSupport(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	archive := buildPatch(t, nil)
	server := newPatchServer(t, archive, 1)
	server.handler = func(w http.ResponseWriter, r *http.Request) bool {
		w.WriteHeader(http.StatusOK)
		w.Write(archive)
		return true
	}
	part := filepath.Join(store.root, downloadsDir, server.digest+".part")
	os.MkdirAll(filepath.Dir(part), 0o755)
	os.WriteFile(part, []byte("garbage"), 0o644)
	if err := check(t, store, server, nil); err != nil {
		t.Fatal(err)
	}
	if store.Select() == nil {
		t.Fatal("patch not selected")
	}
}

func TestOversizedPartialIsDiscarded(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	archive := buildPatch(t, nil)
	server := newPatchServer(t, archive, 1)
	part := filepath.Join(store.root, downloadsDir, server.digest+".part")
	os.MkdirAll(filepath.Dir(part), 0o755)
	os.WriteFile(part, bytes.Repeat([]byte("x"), len(archive)+10), 0o644)
	if err := check(t, store, server, nil); err != nil {
		t.Fatal(err)
	}
	if server.ranges[0] != "" {
		t.Fatalf("resumed from an oversized file: %q", server.ranges[0])
	}
}

func TestPathTraversalRejected(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	server := newPatchServer(t, buildPatch(t, map[string]string{"../evil.txt": "x"}), 1)
	if err := check(t, store, server, nil); err == nil {
		t.Fatal("archive escaping its directory accepted")
	}
	if _, err := os.Stat(filepath.Join(store.root, "evil.txt")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("file written outside the staging directory")
	}
	if store.Select() != nil {
		t.Fatal("rejected patch selected")
	}
}

func TestScannerLocksAreRetried(t *testing.T) {
	var failures atomic.Int32
	rename = func(source, destination string) error {
		if strings.Contains(source, stagingMark) && failures.Add(1) <= 3 {
			return &os.LinkError{Op: "rename", Old: source, New: destination, Err: fs.ErrPermission}
		}
		return os.Rename(source, destination)
	}
	t.Cleanup(func() { rename = os.Rename })
	store := Open(t.TempDir(), testBase)
	server := newPatchServer(t, buildPatch(t, nil), 1)
	if err := check(t, store, server, nil); err != nil {
		t.Fatal(err)
	}
	if failures.Load() < 4 || store.Select() == nil {
		t.Fatalf("locked rename not retried: failures=%d", failures.Load())
	}
}

func TestLockedStagingDoesNotBlockInstall(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	locked := filepath.Join(store.root, "1"+stagingMark+"old")
	os.MkdirAll(locked, 0o755)
	removeAll = func(path string) error {
		if path == locked {
			return fs.ErrPermission
		}
		return os.RemoveAll(path)
	}
	t.Cleanup(func() { removeAll = os.RemoveAll })
	server := newPatchServer(t, buildPatch(t, nil), 1)
	if err := check(t, store, server, nil); err != nil {
		t.Fatal(err)
	}
	if store.Select() == nil {
		t.Fatal("patch not selected")
	}
}

func TestNewerPatchKeepsRunningOne(t *testing.T) {
	store := Open(t.TempDir(), testBase)
	first := newPatchServer(t, buildPatch(t, nil), 1)
	if err := check(t, store, first, nil); err != nil {
		t.Fatal(err)
	}
	running := store.Select()
	second := newPatchServer(t, buildPatch(t, map[string]string{"frontend/new.txt": "2"}), 2)
	if err := check(t, store, second, running); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(store.patchDir(1)); err != nil {
		t.Fatalf("running patch removed: %v", err)
	}
	// The old patch's health no longer matters once a newer one is staged.
	store.MarkHealthy(running)
	if st := readState(t, store); st.Current.Patch != 2 || st.Current.Status != statusPending {
		t.Fatalf("state = %+v", st.Current)
	}
	if next := store.Select(); next == nil || next.Patch != 2 {
		t.Fatalf("next launch = %+v", next)
	}
}
