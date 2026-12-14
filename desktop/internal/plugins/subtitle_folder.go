package plugins

// An output folder for batch subtitle exports. `subtitle.save` asks the user
// where every single file goes, which is the right default and the wrong one
// for a plugin that turns twenty videos into twenty files. Here the user picks
// a folder once, through the host's own folder dialog, and the plugin may then
// write subtitle files into that folder and nowhere else: it names a file,
// never a directory, and an existing file is never replaced.
//
// The choice is the host's record, kept next to the plugin's other host-owned
// files rather than in its state, so a plugin cannot point it somewhere the
// user did not pick.

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/Ricori/nonoka-x/desktop/internal/library"
)

const subtitleFolderFile = "subtitle-folder.json"

type subtitleFolderRecord struct {
	Path string `json:"path"`
}

// ChooseSubtitleFolder opens the folder picker and remembers the pick as this
// plugin's output folder. A cancelled dialog keeps the previous choice and
// returns an empty string.
func (s *Service) ChooseSubtitleFolder(pluginID string) (string, error) {
	if err := s.requirePermission(pluginID, "subtitle.export"); err != nil {
		return "", err
	}
	s.mu.RLock()
	app, home := s.app, s.home
	s.mu.RUnlock()
	if app == nil || home == nil {
		return "", errors.New("application window is not ready")
	}
	picked, err := app.Dialog.OpenFile().
		SetTitle("选择字幕保存位置").
		AttachToWindow(home).
		CanChooseDirectories(true).
		CanChooseFiles(false).
		CanCreateDirectories(true).
		PromptForSingleSelection()
	if err != nil && !dialogCancelled(err) {
		return "", err
	}
	if strings.TrimSpace(picked) == "" {
		return "", nil
	}
	return s.rememberSubtitleFolder(pluginID, picked)
}

// SubtitleFolder is the remembered output folder, or an empty string when none
// was chosen or the folder has since gone away.
func (s *Service) SubtitleFolder(pluginID string) (string, error) {
	if err := s.requirePermission(pluginID, "subtitle.export"); err != nil {
		return "", err
	}
	folder, err := s.subtitleFolder(pluginID)
	if err != nil || folder == "" {
		return "", err
	}
	if info, statErr := os.Stat(folder); statErr != nil || !info.IsDir() {
		return "", nil
	}
	return folder, nil
}

// SaveSubtitleToFolder writes plugin-built subtitle text into the remembered
// folder. The name is reduced to a safe bare file name, and a name already
// taken becomes "name (2).srt" rather than overwriting what is there.
func (s *Service) SaveSubtitleToFolder(pluginID, fileName, content string) (string, error) {
	if err := s.requirePermission(pluginID, "subtitle.export"); err != nil {
		return "", err
	}
	if strings.TrimSpace(content) == "" {
		return "", errors.New("subtitle content is empty")
	}
	if len(content) > maxSubtitleBytes {
		return "", errors.New("subtitle content exceeds 16 MB")
	}
	folder, err := s.subtitleFolder(pluginID)
	if err != nil {
		return "", err
	}
	if folder == "" {
		return "", errors.New("no output folder has been chosen")
	}
	if info, statErr := os.Stat(folder); statErr != nil || !info.IsDir() {
		return "", errors.New("the output folder no longer exists; choose it again")
	}
	return library.WriteNewSubtitle(folder, subtitleFileName(fileName), []byte(content))
}

func (s *Service) rememberSubtitleFolder(pluginID, picked string) (string, error) {
	folder, err := filepath.Abs(picked)
	if err != nil {
		return "", err
	}
	if info, statErr := os.Stat(folder); statErr != nil || !info.IsDir() {
		return "", errors.New("the chosen folder is not a directory")
	}
	path, err := s.pluginDataPath(pluginID, subtitleFolderFile)
	if err != nil {
		return "", err
	}
	if err := writeJSONAtomic(path, subtitleFolderRecord{Path: folder}); err != nil {
		return "", err
	}
	return folder, nil
}

func (s *Service) subtitleFolder(pluginID string) (string, error) {
	path, err := s.pluginDataPath(pluginID, subtitleFolderFile)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var record subtitleFolderRecord
	if err := json.Unmarshal(data, &record); err != nil {
		// A damaged record means "not chosen", not a plugin that can never
		// export again: the next pick rewrites it.
		return "", nil
	}
	if !filepath.IsAbs(record.Path) {
		return "", nil
	}
	return filepath.Clean(record.Path), nil
}
