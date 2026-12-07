package plugins

import (
	"os"
	"time"

	"github.com/Ricori/nonoka-x/desktop/internal/storage"
)

const (
	publishAttempts = 10
	publishBackoff  = 50 * time.Millisecond
)

// publishDirectory renames a staged package into place. Windows refuses while
// anything still holds a freshly written file, so it waits that out (about 2 s).
func publishDirectory(staging, destination string) error {
	var err error
	for attempt := range publishAttempts {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt) * publishBackoff)
		}
		if err = os.Rename(staging, destination); err == nil || !storage.RetryableFileError(err) {
			return err
		}
	}
	return err
}
