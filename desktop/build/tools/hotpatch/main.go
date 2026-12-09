// Command hotpatch packs a built renderer and the staged sidecar resources into
// a hot patch archive, with the FILES.json the client checks it against.
package main

import (
	"archive/zip"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type entry struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
}

func main() {
	frontend := flag.String("frontend", "frontend/dist", "built renderer")
	resources := flag.String("resources", "internal/app/bundled/nonoka_x", "staged sidecar resources")
	output := flag.String("output", "", "archive to write")
	flag.Parse()
	if *output == "" {
		fmt.Fprintln(os.Stderr, "usage: hotpatch -output <zip>")
		os.Exit(2)
	}
	if err := pack(*frontend, *resources, *output); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func pack(frontend, resources, output string) error {
	sources := map[string]string{}
	if err := collect(frontend, "frontend", sources, nil); err != nil {
		return err
	}
	// Only the two files the client extracts from; the placeholder stays out.
	if err := collect(resources, "nonoka_x", sources, map[string]bool{"STAGED.json": true, "resources.zip": true}); err != nil {
		return err
	}
	for _, required := range []string{"frontend/index.html", "nonoka_x/STAGED.json", "nonoka_x/resources.zip"} {
		if _, ok := sources[required]; !ok {
			return fmt.Errorf("%s is missing: build the renderer and stage the resources first", required)
		}
	}
	names := make([]string, 0, len(sources))
	for name := range sources {
		names = append(names, name)
	}
	sort.Strings(names)
	file, err := os.Create(output)
	if err != nil {
		return err
	}
	defer file.Close()
	archive := zip.NewWriter(file)
	listing := make([]entry, 0, len(names))
	for _, name := range names {
		contents, err := os.ReadFile(sources[name])
		if err != nil {
			return err
		}
		writer, err := archive.CreateHeader(&zip.FileHeader{Name: name, Method: method(name)})
		if err != nil {
			return err
		}
		if _, err := writer.Write(contents); err != nil {
			return err
		}
		listing = append(listing, entry{Path: name, Size: int64(len(contents))})
	}
	manifest, err := json.MarshalIndent(map[string]any{"files": listing}, "", "  ")
	if err != nil {
		return err
	}
	writer, err := archive.CreateHeader(&zip.FileHeader{Name: "FILES.json", Method: zip.Deflate})
	if err != nil {
		return err
	}
	if _, err := writer.Write(manifest); err != nil {
		return err
	}
	if err := archive.Close(); err != nil {
		return err
	}
	return file.Close()
}

// method stores files that are compressed already and deflates the rest.
func method(name string) uint16 {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".zip", ".woff2", ".woff", ".png", ".jpg", ".jpeg", ".webp", ".gz", ".br":
		return zip.Store
	}
	return zip.Deflate
}

// collect maps archive names under prefix to files under root (only those in only, when given).
func collect(root, prefix string, sources map[string]string, only map[string]bool) error {
	return filepath.WalkDir(root, func(path string, item fs.DirEntry, err error) error {
		if err != nil || item.IsDir() {
			return err
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		relative = filepath.ToSlash(relative)
		if relative == ".gitkeep" || (only != nil && !only[relative]) {
			return nil
		}
		sources[prefix+"/"+relative] = path
		return nil
	})
}
