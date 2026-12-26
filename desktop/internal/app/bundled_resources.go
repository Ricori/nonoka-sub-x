package app

import (
	"archive/zip"
	"bytes"
	"cmp"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/Ricori/nonoka-x/desktop/internal/hotpatch"
)

const bundledResourcePrefix = "bundled/nonoka_x"

// How many extracted version directories survive a launch, the running one
// included. One spare keeps a self-update rollback (and a second build run
// against the same data directory) from paying a full re-extraction, while
// still bounding what is otherwise an unbounded pile of ~170 MB copies.
const retainedResourceVersions = 2

// The build task stages resources.zip and STAGED.json here before compiling.
// The tracked placeholder keeps source-only Go tests valid.
//
//go:embed all:bundled/nonoka_x
var bundledResources embed.FS

// stagedResource is one entry of STAGED.json, written by build/tools/stage.
// Only fields needed by startup checks are decoded. Large Python resources use
// path and size checks; the small executable Automation runtime also uses its
// manifest hash so a replaced interpreter cannot run saved scripts.
type stagedResource struct {
	Path       string `json:"path"`
	SHA256     string `json:"sha256"`
	Size       int64  `json:"size"`
	Executable bool   `json:"executable,omitempty"`
}

// activePatch is the hot patch this process runs on, set once at startup.
var activePatch *hotpatch.Active

func ensureBundledResources(dataDirectory string) (string, error) {
	if activePatch != nil {
		root, err := extractBundledResources(activePatch.Resources(), "nonoka_x", dataDirectory)
		if err == nil && root != "" {
			return root, nil
		}
		log.Printf("hot patch %d resources: %v", activePatch.Patch, err)
		activePatch.Fail()
	}
	return extractBundledResources(bundledResources, bundledResourcePrefix, dataDirectory)
}

func extractBundledResources(source fs.FS, prefix, dataDirectory string) (string, error) {
	manifestPath := prefix + "/STAGED.json"
	manifest, err := fs.ReadFile(source, manifestPath)
	if errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("read embedded resource manifest: %w", err)
	}
	staged, err := parseStagedManifest(manifest)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(manifest)
	version := hex.EncodeToString(digest[:8])
	base := filepath.Join(dataDirectory, "app-resources")
	root := filepath.Join(base, version, "nonoka_x")
	installedManifest := filepath.Join(root, "STAGED.json")
	// A matching manifest is not proof the tree beneath it survived: antivirus
	// quarantine, a cleanup tool, or an interrupted profile sync can take the
	// Python sources and leave the small JSON behind. Without this check the
	// damage is permanent — every later launch trusts the manifest, and the
	// runtime page repeats "sidecar script is unavailable" forever.
	if existing, readErr := os.ReadFile(installedManifest); readErr == nil && bytes.Equal(existing, manifest) {
		if stagedResourcesPresent(root, staged) {
			pruneResourceVersions(base, version)
			return root, nil
		}
	}
	// Staging plus a rename keeps the live root either whole or absent. Writing
	// into it directly leaves a half-tree behind whenever extraction is
	// interrupted, and the manifest that vouches for it is written last.
	staging := root + ".staging"
	if err := os.RemoveAll(staging); err != nil {
		return "", fmt.Errorf("replace embedded resources: %w", err)
	}
	if err := os.MkdirAll(staging, 0o700); err != nil {
		return "", fmt.Errorf("create embedded resource directory: %w", err)
	}
	executablePaths := make(map[string]struct{})
	for _, entry := range staged {
		if entry.Executable {
			executablePaths[entry.Path] = struct{}{}
		}
	}
	if err := unpackResources(source, prefix+"/resources.zip", staging, executablePaths); err != nil {
		return "", fmt.Errorf("extract embedded resources: %w", err)
	}
	if err := os.WriteFile(filepath.Join(staging, "STAGED.json"), manifest, 0o600); err != nil {
		return "", fmt.Errorf("commit embedded resources: %w", err)
	}
	// Rename onto an existing directory fails on Windows, so the damaged tree
	// goes first. A failure between the two leaves nothing to trust and the
	// next launch extracts again, which is the recoverable side to fail on.
	if err := removeAllWithRetry(root); err != nil {
		return "", fmt.Errorf("replace embedded resources: %w", err)
	}
	if err := renamePathWithRetry(staging, root); err != nil {
		return "", fmt.Errorf("commit embedded resources: %w", err)
	}
	pruneResourceVersions(base, version)
	return root, nil
}

// unpackResources writes every file of the embedded archive under destination.
func unpackResources(source fs.FS, archivePath, destination string, executablePaths map[string]struct{}) error {
	compressed, err := fs.ReadFile(source, archivePath)
	if err != nil {
		return err
	}
	archive, err := zip.NewReader(bytes.NewReader(compressed), int64(len(compressed)))
	if err != nil {
		return err
	}
	for _, file := range archive.File {
		rel, err := filepath.Localize(file.Name)
		if err != nil {
			return fmt.Errorf("invalid embedded resource path %q", file.Name)
		}
		if file.FileInfo().IsDir() {
			if err := os.MkdirAll(filepath.Join(destination, rel), 0o700); err != nil {
				return fmt.Errorf("%s: %w", file.Name, err)
			}
			continue
		}
		if !file.Mode().IsRegular() {
			return fmt.Errorf("unsupported embedded resource entry %q", file.Name)
		}
		mode := fs.FileMode(0o600)
		if _, executable := executablePaths[file.Name]; executable {
			mode = 0o700
		}
		if err := unpackResource(file, filepath.Join(destination, rel), mode); err != nil {
			return fmt.Errorf("%s: %w", file.Name, err)
		}
	}
	return nil
}

func unpackResource(file *zip.File, destination string, mode fs.FileMode) error {
	input, err := file.Open()
	if err != nil {
		return err
	}
	defer input.Close()
	contents, err := io.ReadAll(input)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o700); err != nil {
		return err
	}
	return os.WriteFile(destination, contents, mode)
}

func parseStagedManifest(manifest []byte) ([]stagedResource, error) {
	var decoded struct {
		Files []stagedResource `json:"files"`
	}
	if err := json.Unmarshal(manifest, &decoded); err != nil {
		return nil, fmt.Errorf("parse embedded resource manifest: %w", err)
	}
	return decoded.Files, nil
}

// stagedResourcesPresent reports whether every staged file is still on disk at
// its recorded size. Size is the cheap half of the manifest: it catches
// truncation and removal, the two ways an extracted tree is observed to rot,
// for one stat per file.
func stagedResourcesPresent(root string, staged []stagedResource) bool {
	for _, entry := range staged {
		rel, err := filepath.Localize(entry.Path)
		if err != nil {
			return false
		}
		info, err := os.Stat(filepath.Join(root, rel))
		if err != nil || info.IsDir() || info.Size() != entry.Size {
			return false
		}
		if entry.Executable && runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
			return false
		}
		// The complete staged sidecar source tree is large, so its manifest
		// hashes stay out of the startup path. The small executable automation
		// runtime is security-sensitive and must be checked before any Lua runs.
		if strings.HasPrefix(entry.Path, "automation-runtime/") {
			contents, readErr := os.ReadFile(filepath.Join(root, filepath.FromSlash(entry.Path)))
			if readErr != nil {
				return false
			}
			digest := sha256.Sum256(contents)
			if hex.EncodeToString(digest[:]) != entry.SHA256 {
				return false
			}
		}
	}
	return true
}

// pruneResourceVersions keeps the running version and the most recent spares,
// deleting the rest. Best effort: a directory another Nonoka X process still runs
// from refuses to go on Windows, and skipping it is preferable to failing a
// launch over disk hygiene.
func pruneResourceVersions(base, keep string) {
	entries, err := os.ReadDir(base)
	if err != nil {
		return
	}
	type candidate struct {
		name    string
		modTime int64
	}
	stale := make([]candidate, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == keep {
			continue
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			continue
		}
		stale = append(stale, candidate{name: entry.Name(), modTime: info.ModTime().UnixNano()})
	}
	slices.SortFunc(stale, func(a, b candidate) int { return cmp.Compare(b.modTime, a.modTime) })
	for index, entry := range stale {
		if index < retainedResourceVersions-1 {
			continue
		}
		_ = os.RemoveAll(filepath.Join(base, entry.name))
	}
}
