package library

// Writing many subtitle files, into one folder the user picked once or beside
// each video. A name that is taken becomes "name (2)"; an existing file is never replaced.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Past a thousand copies of one name it is a loop, not a user's choice.
const maxSubtitleNameAttempts = 1000

// PickSubtitleFolder asks for an output folder; a cancelled dialog returns "".
func (s *Service) PickSubtitleFolder() (string, error) {
	app, window := s.dialogWindow()
	if app == nil || window == nil {
		return "", errors.New("application window is not ready")
	}
	picked, err := app.Dialog.OpenFile().
		SetTitle("选择字幕保存位置").
		AttachToWindow(window).
		CanChooseDirectories(true).
		CanChooseFiles(false).
		CanCreateDirectories(true).
		PromptForSingleSelection()
	if dialogCancelled(err) {
		err = nil
	}
	return strings.TrimSpace(picked), err
}

// SaveSubtitleToFolder writes one subtitle file into a picked folder and returns
// its path.
func (s *Service) SaveSubtitleToFolder(folder, name, content string) (string, error) {
	if strings.TrimSpace(content) == "" {
		return "", errors.New("subtitle content is empty")
	}
	if len(content) > 64<<20 {
		return "", errors.New("subtitle content exceeds 64 MB")
	}
	if extension := strings.ToLower(filepath.Ext(name)); extension != ".ass" && extension != ".srt" {
		return "", errors.New("subtitle file must be .ass or .srt")
	}
	if info, err := os.Stat(folder); !filepath.IsAbs(folder) || err != nil || !info.IsDir() {
		return "", errors.New("the output folder no longer exists; choose it again")
	}
	return WriteNewSubtitle(folder, name, []byte(content))
}

// SaveSubtitleBesideMedia writes one subtitle file into the folder of the
// entry's own video and returns its path.
func (s *Service) SaveSubtitleBesideMedia(id, name, content string) (string, error) {
	folder := s.sourceDirectory(id)
	if folder == "" {
		return "", errors.New("找不到视频所在的文件夹")
	}
	return s.SaveSubtitleToFolder(folder, name, content)
}

// WriteNewSubtitle creates name in folder, or the first free "name (n)" beside
// it. O_EXCL keeps two saves of one title from landing on the same file.
func WriteNewSubtitle(folder, name string, content []byte) (string, error) {
	name = safeSubtitleName(name)
	extension := filepath.Ext(name)
	stem := strings.TrimSuffix(name, extension)
	for attempt := 1; attempt <= maxSubtitleNameAttempts; attempt++ {
		candidate := name
		if attempt > 1 {
			candidate = fmt.Sprintf("%s (%d)%s", stem, attempt, extension)
		}
		path := filepath.Join(folder, candidate)
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		_, writeErr := file.Write(content)
		closeErr := file.Close()
		if writeErr != nil || closeErr != nil {
			_ = os.Remove(path)
			return "", errors.Join(writeErr, closeErr)
		}
		return path, nil
	}
	return "", fmt.Errorf("too many files named %s in the output folder", name)
}

// safeSubtitleName replaces what a media title may carry but Windows refuses in
// a file name, and caps its length.
func safeSubtitleName(name string) string {
	extension := filepath.Ext(name)
	stem := strings.Map(func(r rune) rune {
		if r < 0x20 || strings.ContainsRune(`<>:"/\|?*`, r) {
			return '_'
		}
		return r
	}, strings.TrimSuffix(name, extension))
	if runes := []rune(stem); len(runes) > 200 {
		stem = string(runes[:200])
	}
	stem = strings.TrimRight(strings.TrimSpace(stem), ". ")
	if stem == "" {
		stem = "subtitle"
	}
	if reservedWindowsName(stem) {
		stem = "_" + stem
	}
	return stem + strings.ToLower(extension)
}

func reservedWindowsName(stem string) bool {
	base := strings.ToUpper(stem)
	if index := strings.IndexByte(base, '.'); index >= 0 {
		base = base[:index]
	}
	switch base {
	case "CON", "PRN", "AUX", "NUL":
		return true
	}
	if len(base) == 4 && (strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT")) {
		return base[3] >= '1' && base[3] <= '9'
	}
	return false
}
