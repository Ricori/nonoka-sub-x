package automation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type registeredScriptMessage struct {
	Type     string `json:"type"`
	Metadata struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		Author      string `json:"author"`
		Version     string `json:"version"`
	} `json:"metadata"`
	Macros []MacroInfo `json:"macros"`
}

// LoadScript explicitly evaluates a script's registration block in a fresh,
// restricted Lua state. It never runs a registered macro.
func (s *Service) LoadScript(path string, autoload bool) (ScriptInfo, error) {
	bundle, err := readScriptBundle(path)
	if err != nil {
		return ScriptInfo{}, err
	}
	info := scriptInfo(bundle)
	info.Autoload = autoload
	s.mu.Lock()
	if current, exists := s.scripts[scriptPathKey(info.Path)]; exists && current.Autoload {
		info.Autoload = true
	}
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_, runID, trusted, err := s.registerRun(bundle, "", cancel)
	if err != nil {
		return ScriptInfo{}, err
	}
	defer s.finishRun(bundle.id, runID)
	info.Trusted = trusted
	result, runErr := s.runBundleMode(ctx, bundle, info.Trusted, "inspect")
	if runErr != nil {
		info.Reason = runErr.Error()
		s.mu.Lock()
		info.Trusted = s.trust.contains(bundle.id)
		s.scripts[scriptPathKey(info.Path)] = info
		s.mu.Unlock()
		return info, nil
	}
	registration, err := parseRegisteredScript(result.Stdout, s.protocolPrefix())
	if err != nil {
		info.Reason = err.Error()
		s.mu.Lock()
		info.Trusted = s.trust.contains(bundle.id)
		s.scripts[scriptPathKey(info.Path)] = info
		s.mu.Unlock()
		return info, nil
	}
	info.Name = registration.Metadata.Name
	info.Description = registration.Metadata.Description
	info.Author = registration.Metadata.Author
	info.Version = registration.Metadata.Version
	info.Macros = registration.Macros
	for index := range info.Macros {
		info.Macros[index].Enabled = !info.Macros[index].HasValidation
	}
	info.Loaded = true
	s.mu.Lock()
	info.Trusted = s.trust.contains(bundle.id)
	s.scripts[scriptPathKey(info.Path)] = info
	s.mu.Unlock()
	return info, nil
}

// AutomationDirectories returns the user-owned autoload and include paths,
// creating them during service construction so scripts can rely on defaults.
func (s *Service) AutomationDirectories() map[string]string {
	return map[string]string{
		"autoload": filepath.Join(s.dataDirectory, "automation", "autoload"),
		"include":  filepath.Join(s.dataDirectory, "automation", "include"),
	}
}

// RescanAutoload discovers bundled and user-owned Lua files. Each file is
// inspected in its own sandboxed Lua state and failures remain visible as
// script rows with a reason.
func (s *Service) RescanAutoload(reloadAll bool) []ScriptInfo {
	if s.ensureResources != nil {
		if err := s.ensureResources(); err != nil {
			return []ScriptInfo{{Name: "Aeg", Reason: err.Error()}}
		}
	}
	directories := []string{}
	if s.bundledAutoload != "" {
		directories = append(directories, s.bundledAutoload)
	}
	directories = append(directories, filepath.Join(s.dataDirectory, "automation", "autoload"))
	paths := make(map[string]struct{})
	for _, directory := range directories {
		entries, err := os.ReadDir(directory)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return []ScriptInfo{{Name: "autoload", Path: directory, Reason: err.Error()}}
		}
		for _, entry := range entries {
			if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || !strings.EqualFold(filepath.Ext(entry.Name()), ".lua") {
				continue
			}
			path := filepath.Join(directory, entry.Name())
			paths[scriptPathKey(path)] = struct{}{}
			if current, exists := s.scriptAtPath(path); exists && current.Loaded && !reloadAll {
				continue
			}
			if _, loadErr := s.LoadScript(path, true); loadErr != nil {
				s.storeScriptFailure(path, true, loadErr)
			}
		}
	}
	s.mu.Lock()
	for path, info := range s.scripts {
		if !info.Autoload {
			continue
		}
		if _, present := paths[scriptPathKey(path)]; !present {
			delete(s.scripts, path)
		}
	}
	s.mu.Unlock()
	return s.ScriptSnapshot()
}

// ReloadScript reruns only the registration phase; it never invokes a macro.
func (s *Service) ReloadScript(path string) (ScriptInfo, error) {
	autoload := false
	if current, exists := s.scriptAtPath(path); exists {
		autoload = current.Autoload
	}
	return s.LoadScript(path, autoload)
}

// ReloadAll re-registers manual scripts and rescans/reloads every autoload script.
func (s *Service) ReloadAll() []ScriptInfo {
	current := s.ScriptSnapshot()
	for _, script := range current {
		if script.Autoload {
			continue
		}
		if _, err := s.LoadScript(script.Path, script.Autoload); err != nil {
			s.storeScriptFailure(script.Path, script.Autoload, err)
		}
	}
	autoload := s.RescanAutoload(true)
	if len(autoload) == 1 && !autoload[0].Loaded && (autoload[0].Name == "autoload" || autoload[0].Name == "Aeg") && autoload[0].Reason != "" {
		return append(s.ScriptSnapshot(), autoload...)
	}
	return autoload
}

// UnloadScript removes a script's macro registrations from the manager.
func (s *Service) UnloadScript(path string) bool {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := scriptPathKey(absolute)
	if _, exists := s.scripts[key]; !exists {
		return false
	}
	delete(s.scripts, key)
	return true
}

func (s *Service) scriptAtPath(path string) (ScriptInfo, bool) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return ScriptInfo{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	info, exists := s.scripts[scriptPathKey(absolute)]
	return info, exists
}

func (s *Service) storeScriptFailure(path string, autoload bool, loadErr error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		absolute = path
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	info := ScriptInfo{Path: absolute, Name: filepath.Base(absolute), Autoload: autoload, Reason: loadErr.Error()}
	key := scriptPathKey(absolute)
	if current, exists := s.scripts[key]; exists {
		info.ID = current.ID
		info.Trusted = current.Trusted
	}
	s.scripts[key] = info
}

// ScriptSnapshot returns the currently loaded local and autoload script rows.
func (s *Service) ScriptSnapshot() []ScriptInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	result := make([]ScriptInfo, 0, len(s.scripts))
	for _, script := range s.scripts {
		result = append(result, script)
	}
	sort.Slice(result, func(left, right int) bool {
		if result[left].Autoload != result[right].Autoload {
			return !result[left].Autoload
		}
		return strings.ToLower(result[left].Path) < strings.ToLower(result[right].Path)
	})
	return result
}

func parseRegisteredScript(stdout, protocolPrefix string) (registeredScriptMessage, error) {
	for _, line := range strings.Split(stdout, "\n") {
		if !strings.HasPrefix(line, protocolPrefix) {
			continue
		}
		var message registeredScriptMessage
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, protocolPrefix)), &message); err != nil {
			return registeredScriptMessage{}, fmt.Errorf("read Automation script registration: %w", err)
		}
		if message.Type != "registered" {
			return registeredScriptMessage{}, errors.New("Automation script did not return its registration metadata")
		}
		return message, nil
	}
	return registeredScriptMessage{}, errors.New("Automation script completed without registering metadata")
}

func (s *Service) protocolPrefix() string { return "NNK_AUTOMATION:" + s.protocolToken + ":" }
