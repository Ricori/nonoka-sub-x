package automation

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

type scriptBundle struct {
	id            string
	entryPath     string
	entryRelative string
	files         map[string][]byte
}

func readScriptBundle(path string) (*scriptBundle, error) {
	if !strings.EqualFold(filepath.Ext(path), ".lua") {
		return nil, errors.New("Automation accepts explicit .lua scripts only; NNK .nonoka-plugin packages are separate")
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("resolve Automation script: %w", err)
	}
	entryPath, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return nil, fmt.Errorf("resolve Automation script: %w", err)
	}
	for parent := entryPath; ; parent = filepath.Dir(parent) {
		if strings.EqualFold(filepath.Ext(parent), ".nonoka-plugin") {
			return nil, errors.New("NNK .nonoka-plugin packages are separate from Lua Automation")
		}
		if filepath.Dir(parent) == parent {
			break
		}
	}
	info, err := os.Stat(entryPath)
	if err != nil {
		return nil, fmt.Errorf("inspect Automation script: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("Automation script must be a regular .lua file")
	}
	root, err := filepath.EvalSymlinks(filepath.Dir(entryPath))
	if err != nil {
		return nil, fmt.Errorf("resolve Automation script directory: %w", err)
	}
	entryRelative, err := filepath.Rel(root, entryPath)
	if err != nil || entryRelative == ".." || strings.HasPrefix(entryRelative, ".."+string(os.PathSeparator)) {
		return nil, errors.New("Automation script must be inside its script directory")
	}
	entryRelative = filepath.ToSlash(entryRelative)
	files := make(map[string][]byte)
	totalBytes := 0
	err = filepath.WalkDir(root, func(current string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if current == root {
			return nil
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.IsDir() {
			if strings.EqualFold(filepath.Ext(entry.Name()), ".nonoka-plugin") {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() || !strings.EqualFold(filepath.Ext(entry.Name()), ".lua") {
			return nil
		}
		relative, relErr := filepath.Rel(root, current)
		if relErr != nil {
			return relErr
		}
		if depth := strings.Count(relative, string(os.PathSeparator)); depth > 31 {
			return fmt.Errorf("Automation script bundle exceeds the directory depth limit: %s", relative)
		}
		contents, readErr := os.ReadFile(current)
		if readErr != nil {
			return readErr
		}
		if len(contents) > maxScriptSourceBytes {
			return fmt.Errorf("Automation Lua file exceeds %d bytes: %s", maxScriptSourceBytes, relative)
		}
		if len(contents) >= 4 && string(contents[:4]) == "\x1bLua" {
			return fmt.Errorf("Automation accepts Lua source, not bytecode: %s", relative)
		}
		totalBytes += len(contents)
		if totalBytes > maxScriptBundleBytes {
			return fmt.Errorf("Automation script bundle exceeds %d bytes", maxScriptBundleBytes)
		}
		if len(files) >= maxScriptFiles {
			return fmt.Errorf("Automation script bundle exceeds %d Lua files", maxScriptFiles)
		}
		files[filepath.ToSlash(relative)] = contents
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("read Automation script bundle: %w", err)
	}
	if _, ok := files[entryRelative]; !ok {
		return nil, errors.New("Automation script entry was not included in its script bundle")
	}
	paths := make([]string, 0, len(files))
	for relative := range files {
		paths = append(paths, relative)
	}
	sort.Strings(paths)
	hash := sha256.New()
	for _, relative := range paths {
		_, _ = hash.Write([]byte(relative))
		_, _ = hash.Write([]byte{0})
		_, _ = hash.Write(files[relative])
		_, _ = hash.Write([]byte{0})
	}
	bundleHash := hex.EncodeToString(hash.Sum(nil))
	pathIdentity := filepath.Clean(entryPath)
	if runtime.GOOS == "windows" {
		pathIdentity = strings.ToLower(pathIdentity)
	}
	identityHash := sha256.Sum256([]byte(pathIdentity + "\n" + entryRelative + "\n" + bundleHash))
	return &scriptBundle{
		id:            hex.EncodeToString(identityHash[:]),
		entryPath:     entryPath,
		entryRelative: entryRelative,
		files:         files,
	}, nil
}

func (bundle *scriptBundle) writeTo(root string) error {
	for relative, contents := range bundle.files {
		destination := filepath.Join(root, filepath.FromSlash(relative))
		if err := os.MkdirAll(filepath.Dir(destination), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(destination, contents, 0o600); err != nil {
			return err
		}
	}
	return nil
}

func copyLuaTree(sourceRoot, destinationRoot string) error {
	return filepath.WalkDir(sourceRoot, func(source string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if source == sourceRoot {
			return nil
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.IsDir() || !entry.Type().IsRegular() || !strings.EqualFold(filepath.Ext(entry.Name()), ".lua") {
			return nil
		}
		relative, err := filepath.Rel(sourceRoot, source)
		if err != nil {
			return err
		}
		contents, err := os.ReadFile(source)
		if err != nil {
			return err
		}
		destination := filepath.Join(destinationRoot, relative)
		if err := os.MkdirAll(filepath.Dir(destination), 0o700); err != nil {
			return err
		}
		return os.WriteFile(destination, contents, 0o600)
	})
}
