package hotpatch

import (
	"os"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/storage"
)

// A scanner holding a fresh file blocks renames and removals for a while. This
// all runs in the background, so the budget is generous (~30 s).
var (
	retryAttempts = 11
	retryBackoff  = 500 * time.Millisecond
)

func retryFile(operation func() error) error {
	var err error
	for attempt := range retryAttempts {
		if err = operation(); err == nil || !storage.RetryableFileError(err) {
			return err
		}
		if attempt+1 < retryAttempts {
			time.Sleep(time.Duration(attempt+1) * retryBackoff)
		}
	}
	return err
}

var (
	rename    = os.Rename
	removeAll = os.RemoveAll
)

func renameWithRetry(source, destination string) error {
	return retryFile(func() error { return rename(source, destination) })
}

func removeAllWithRetry(path string) error {
	return retryFile(func() error { return removeAll(path) })
}

func openWithRetry(path string) (*os.File, error) {
	var file *os.File
	err := retryFile(func() error {
		var openErr error
		file, openErr = os.Open(path)
		return openErr
	})
	return file, err
}

func openFileWithRetry(path string, flag int) (*os.File, error) {
	var file *os.File
	err := retryFile(func() error {
		var openErr error
		file, openErr = os.OpenFile(path, flag, 0o644)
		return openErr
	})
	return file, err
}
