//go:build !windows

package app

// instance is a no-op here: LaunchServices already reuses a running macOS app.
type instance struct{}

func claimInstance(string) (*instance, bool) { return &instance{}, true }

func (*instance) listen(func()) {}

func (*instance) release() {}
