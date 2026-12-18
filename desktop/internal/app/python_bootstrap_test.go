package app

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/managedtools"
	"github.com/Ricori/nonoka-x/desktop/internal/sidecar"
)

func TestPythonBootstrapDetectsUsableInstalledLauncher(t *testing.T) {
	data := t.TempDir()
	python := managedtools.BootstrapPython(data)
	if err := os.MkdirAll(filepath.Dir(python), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(python, []byte("fixture"), 0o700); err != nil {
		t.Fatal(err)
	}
	bootstrap := newPythonBootstrap(data, sidecar.New(sidecar.Config{}), func(candidate string) bool {
		return candidate == python
	})
	status := bootstrap.Status()
	if status["state"] != "ready" || status["python"] != python {
		t.Fatalf("status = %#v", status)
	}
	_, wantSupported := bootstrapUVAssetForHost()
	if status["supported"] != wantSupported {
		t.Fatalf("supported = %#v, want %v", status["supported"], wantSupported)
	}
}

func TestPythonBootstrapOffersRepairForBrokenInstalledLauncher(t *testing.T) {
	data := t.TempDir()
	python := managedtools.BootstrapPython(data)
	if err := os.MkdirAll(filepath.Dir(python), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(python, []byte("broken uv trampoline"), 0o700); err != nil {
		t.Fatal(err)
	}

	bootstrap := newPythonBootstrap(data, sidecar.New(sidecar.Config{}), func(string) bool { return false })
	status := bootstrap.Status()
	if status["state"] != "failed" || status["stage"] != "failed" {
		t.Fatalf("status = %#v", status)
	}
	if message, _ := status["message"].(string); !strings.Contains(message, "修复环境") {
		t.Fatalf("message = %q", message)
	}
}

func TestFileMatchesRequiresSizeAndSHA256(t *testing.T) {
	path := filepath.Join(t.TempDir(), "asset.zip")
	contents := []byte("pinned bootstrap asset")
	if err := os.WriteFile(path, contents, 0o600); err != nil {
		t.Fatal(err)
	}
	digest := fmt.Sprintf("%x", sha256.Sum256(contents))
	if !fileMatches(path, int64(len(contents)), digest) {
		t.Fatal("matching file was rejected")
	}
	if fileMatches(path, int64(len(contents)+1), digest) || fileMatches(path, int64(len(contents)), "00") {
		t.Fatal("invalid size or digest was accepted")
	}
}

// The three platforms the launcher supports, and the two archive formats their
// uv builds come in. A typo in an asset name only surfaces at download time on
// the platform it belongs to, which is never the machine the test runs on.
func TestBootstrapUVAssetsCoverEverySupportedPlatform(t *testing.T) {
	for _, platform := range []string{"windows/amd64", "darwin/arm64", "darwin/amd64"} {
		asset, ok := bootstrapUVAssets[platform]
		if !ok {
			t.Fatalf("%s has no uv asset", platform)
		}
		if asset.Tar != strings.HasSuffix(asset.Name, ".tar.gz") {
			t.Errorf("%s: Tar = %v for asset %q", platform, asset.Tar, asset.Name)
		}
		if !asset.Tar && !strings.HasSuffix(asset.Name, ".zip") {
			t.Errorf("%s: asset %q is neither a tarball nor a zip", platform, asset.Name)
		}
		if asset.Size <= 0 || len(asset.SHA256) != 64 {
			t.Errorf("%s: asset is not pinned: %#v", platform, asset)
		}
		if want := bootstrapUVRelease + asset.Name; asset.URL() != want {
			t.Errorf("%s: URL = %q, want %q", platform, asset.URL(), want)
		}
	}
}

func TestBootstrapUVPinMatchesNonokaToolManifest(t *testing.T) {
	manifestPath := filepath.Join("..", "..", "..", "src", "nonoka_x", "resources", "runtime-manifest.windows-x64.json")
	contents, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		Resources []struct {
			ID    string `json:"id"`
			Asset struct {
				URL    string `json:"url"`
				Size   int64  `json:"size"`
				SHA256 string `json:"sha256"`
			} `json:"asset"`
		} `json:"resources"`
	}
	if err := json.Unmarshal(contents, &manifest); err != nil {
		t.Fatal(err)
	}
	windows := bootstrapUVAssets["windows/amd64"]
	for _, resource := range manifest.Resources {
		if resource.ID == "uv" {
			if resource.Asset.URL != windows.URL() || resource.Asset.Size != windows.Size || resource.Asset.SHA256 != windows.SHA256 {
				t.Fatalf("bootstrap uv pin drifted from the tool manifest: %#v", resource.Asset)
			}
			return
		}
	}
	t.Fatal("the tool manifest has no uv resource")
}

// The macOS uv download is a tarball whose executable sits one directory deep,
// beside a uvx of the same shape. Taking the member by base name is what keeps
// the two apart, and the mode written here is what makes the result runnable --
// the archive's own mode is not carried over.
func TestExtractNamedTarGzFileTakesTheNamedMember(t *testing.T) {
	archive := filepath.Join(t.TempDir(), "uv-aarch64-apple-darwin.tar.gz")
	members := []struct {
		name     string
		contents string
	}{
		{"uv-aarch64-apple-darwin/uvx", "wrong member"},
		{"uv-aarch64-apple-darwin/uv", "uv binary"},
	}
	buffer := &bytes.Buffer{}
	compressor := gzip.NewWriter(buffer)
	writer := tar.NewWriter(compressor)
	for _, member := range members {
		if err := writer.WriteHeader(&tar.Header{
			Name:     member.name,
			Typeflag: tar.TypeReg,
			Mode:     0o644,
			Size:     int64(len(member.contents)),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write([]byte(member.contents)); err != nil {
			t.Fatal(err)
		}
	}
	if err := errors.Join(writer.Close(), compressor.Close()); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(archive, buffer.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	destination := filepath.Join(t.TempDir(), "tools", "uv")
	if err := extractNamedArchiveFile(archive, true, "uv", destination); err != nil {
		t.Fatal(err)
	}
	extracted, err := os.ReadFile(destination)
	if err != nil {
		t.Fatal(err)
	}
	if string(extracted) != "uv binary" {
		t.Fatalf("extracted %q", extracted)
	}
	info, err := os.Stat(destination)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o100 == 0 {
		t.Fatalf("extracted uv is not executable: %v", info.Mode())
	}
}

func TestExtractNamedTarGzFileReportsAMissingMember(t *testing.T) {
	archive := filepath.Join(t.TempDir(), "empty.tar.gz")
	buffer := &bytes.Buffer{}
	compressor := gzip.NewWriter(buffer)
	writer := tar.NewWriter(compressor)
	if err := errors.Join(writer.Close(), compressor.Close()); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(archive, buffer.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := extractNamedArchiveFile(archive, true, "uv", filepath.Join(t.TempDir(), "uv")); err == nil {
		t.Fatal("a tarball without the member was accepted")
	}
}

func TestUVSourcesKeepTheOfficialBuildOnEveryRungButTheMirror(t *testing.T) {
	asset := bootstrapUVAssets["windows/amd64"]
	downloads := t.TempDir()
	proxy := "http://127.0.0.1:7890"

	sources := asset.sources([]bootstrapAttempt{{Mirror: true}, {Proxy: proxy}, {}}, downloads)
	official := asset.archive(downloads)
	viaProxy := official
	viaProxy.Proxy = proxy
	wheel := bootstrapSource{
		bootstrapAttempt: bootstrapAttempt{Mirror: true},
		URL:              bootstrapPyPIMirror + "/packages/" + asset.Wheel.Path,
		Size:             asset.Wheel.Size, SHA256: asset.Wheel.SHA256,
		Path: filepath.Join(downloads, "uv-"+bootstrapUVVersion+"-py3-none-win_amd64.whl"),
	}
	if want := []bootstrapSource{wheel, viaProxy, official}; !slices.Equal(sources, want) {
		t.Fatalf("sources = %#v", sources)
	}
	if official.URL != asset.URL() || official.Path != filepath.Join(downloads, bootstrapUVVersion+"-"+asset.Name) {
		t.Fatalf("official = %#v", official)
	}
}

// Every platform's wheel must be this uv version, or the mirror rung would
// install a different uv from the official one.
func TestUVWheelsArePinnedToTheSameVersion(t *testing.T) {
	for platform, asset := range bootstrapUVAssets {
		name := filepath.Base(asset.Wheel.Path)
		if !strings.HasPrefix(name, "uv-"+bootstrapUVVersion+"-py3-none-") || !strings.HasSuffix(name, ".whl") {
			t.Errorf("%s: wheel %q is not uv %s", platform, name, bootstrapUVVersion)
		}
		if asset.Wheel.Size <= 0 || len(asset.Wheel.SHA256) != 64 {
			t.Errorf("%s: wheel is not pinned: %#v", platform, asset.Wheel)
		}
	}
}

func TestUVUnpacksFromAWheel(t *testing.T) {
	archive := filepath.Join(t.TempDir(), "uv.whl")
	buffer := &bytes.Buffer{}
	writer := zip.NewWriter(buffer)
	for name, body := range map[string]string{
		"uv-" + bootstrapUVVersion + ".data/scripts/uvx": "uvx",
		"uv-" + bootstrapUVVersion + ".data/scripts/uv":  "uv binary",
		"uv/__init__.py": "",
	} {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(archive, buffer.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	destination := filepath.Join(t.TempDir(), "uv")
	if err := extractNamedArchiveFile(archive, false, "uv", destination); err != nil {
		t.Fatal(err)
	}
	if written, err := os.ReadFile(destination); err != nil || string(written) != "uv binary" {
		t.Fatalf("written=%q err=%v", written, err)
	}
}

func TestDownloadedAlreadyFindsAnyRungsFile(t *testing.T) {
	downloads := t.TempDir()
	payload := []byte("wheel")
	digest := sha256.Sum256(payload)
	wheel := bootstrapSource{bootstrapAttempt: bootstrapAttempt{Mirror: true}, Size: int64(len(payload)), SHA256: hex.EncodeToString(digest[:]), Path: filepath.Join(downloads, "uv.whl")}
	official := bootstrapSource{Size: 3, SHA256: "missing", Path: filepath.Join(downloads, "uv.zip")}
	if _, found := downloadedAlready([]bootstrapSource{official, wheel}); found {
		t.Fatal("nothing has been downloaded yet")
	}
	if err := os.WriteFile(wheel.Path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	if got, found := downloadedAlready([]bootstrapSource{official, wheel}); !found || got != wheel {
		t.Fatalf("got %#v found=%v", got, found)
	}
}

func TestDownloadAbandonsACrawlingSourceForTheNext(t *testing.T) {
	shrinkBootstrapWindows(t, 100*time.Millisecond)
	payload := []byte("uv archive payload")
	digest := sha256.Sum256(payload)
	fast := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write(payload)
	}))
	defer fast.Close()

	data := t.TempDir()
	bootstrap := NewPythonBootstrap(data, sidecar.New(sidecar.Config{}))
	destination := filepath.Join(data, "uv.zip")
	file := bootstrapSource{Size: int64(len(payload)), SHA256: hex.EncodeToString(digest[:]), Path: destination}
	slow, quick := file, file
	slow.URL, quick.URL = dripServer(t).URL, fast.URL

	if used, err := bootstrap.downloadWithFallback([]bootstrapSource{slow, quick}); err != nil || used != quick {
		t.Fatalf("the second source should have been used: %#v %v", used, err)
	}
	written, err := os.ReadFile(destination)
	if err != nil || !bytes.Equal(written, payload) {
		t.Fatalf("written=%q err=%v", written, err)
	}
}

func TestDownloadAbandonsASourceThatStopsSending(t *testing.T) {
	shrinkBootstrapWindows(t, 100*time.Millisecond)
	silent := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		_, _ = writer.Write([]byte("x"))
		writer.(http.Flusher).Flush()
		<-request.Context().Done()
	}))
	defer silent.Close()

	data := t.TempDir()
	bootstrap := NewPythonBootstrap(data, sidecar.New(sidecar.Config{}))
	err := bootstrap.downloadSingle(bootstrapSource{URL: silent.URL, Size: 100, SHA256: "digest", Path: filepath.Join(data, "uv.zip")}, "message", true)
	if !errors.Is(err, errBootstrapTooSlow) {
		t.Fatalf("a stalled body should be too slow, got %v", err)
	}
}

func TestDownloadWithFallbackFailsWithManualInstructions(t *testing.T) {
	data := t.TempDir()
	bootstrap := NewPythonBootstrap(data, sidecar.New(sidecar.Config{}))
	destination := filepath.Join(data, "uv.zip")

	// Invalid candidate URLs that cannot be connected to
	sources := []bootstrapSource{
		{bootstrapAttempt: bootstrapAttempt{Mirror: true}, URL: "http://127.0.0.1:54321/nonexistent.whl", Size: 100, SHA256: "dummy-digest", Path: filepath.Join(data, "uv.whl")},
		{URL: "http://127.0.0.1:54321/nonexistent1.zip", Size: 100, SHA256: "dummy-digest", Path: destination},
		{URL: "http://127.0.0.1:54321/nonexistent2.zip", Size: 100, SHA256: "dummy-digest", Path: destination},
	}

	_, err := bootstrap.downloadWithFallback(sources)
	if err == nil {
		t.Fatal("expected error, got nil")
	}

	errMsg := err.Error()
	if !strings.Contains(errMsg, bootstrapUnreachableMessage) {
		t.Errorf("expected the advice to turn a proxy on, got: %s", errMsg)
	}
	if !strings.Contains(errMsg, "手动下载") {
		t.Errorf("expected manual download guidance in error message, got: %s", errMsg)
	}
	if !strings.Contains(errMsg, destination) {
		t.Errorf("expected destination path in error message, got: %s", errMsg)
	}
	if !strings.Contains(errMsg, bootstrap.uv.URL()) {
		t.Errorf("expected official download link in error message, got: %s", errMsg)
	}
}

func TestBootstrapCommandKeepsOutputAndExitStatus(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses /bin/sh")
	}
	output, err := runBootstrapCommand("/bin/sh", os.Environ(), "-c", "echo out; echo err >&2; exit 3")
	if err == nil {
		t.Fatal("a failing command reported success")
	}
	if text := string(output); !strings.Contains(text, "out") || !strings.Contains(text, "err") {
		t.Fatalf("output = %q", text)
	}
	if _, err := runBootstrapCommand(filepath.Join(t.TempDir(), "missing"), nil); err == nil {
		t.Fatal("a missing executable reported success")
	}
}
