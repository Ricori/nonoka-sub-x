package automation

import _ "embed"

//go:embed worker/sandbox.lua
var sandboxWorker []byte
