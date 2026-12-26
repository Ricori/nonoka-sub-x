package automation

import (
	"context"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

const runtimeProbeTimeout = 10 * time.Second

const runtimeProbeScript = `
assert(_VERSION == "Lua 5.1", "unexpected Lua language version")
assert(jit and jit.version:match("^LuaJIT 2%.1"), "LuaJIT 2.1 is required")
assert(type(table.pack) == "function" and type(table.unpack) == "function", "Lua 5.2 table compatibility is required")
goto automation_compat_ok
error("Lua 5.2 goto syntax is unavailable")
::automation_compat_ok::
local packed = table.pack(7, 9)
assert(packed.n == 2 and table.unpack(packed) == 7, "Lua 5.2 table behavior is unavailable")
local ffi = require("ffi")
ffi.cdef[[typedef struct { int value; } automation_runtime_probe;]]
assert(ffi.new("automation_runtime_probe[1]")[0].value == 0, "LuaJIT FFI is unavailable")
print("luajit-automation-profile-ok")
`

// CheckRuntime probes a verified interpreter before opening the Aeg editor.
func CheckRuntime(executable string) error { return verifyRuntime(executable) }

func verifyRuntime(executable string) error {
	ctx, cancel := context.WithTimeout(context.Background(), runtimeProbeTimeout)
	defer cancel()
	command := exec.Command(executable, "-E", "-e", runtimeProbeScript)
	configureAutomationProcess(command)
	stdout := newOutputBuffer(4096)
	stderr := newOutputBuffer(4096)
	command.Stdout = stdout
	command.Stderr = stderr
	if err := runAutomationProcess(ctx, command); err != nil {
		return fmt.Errorf("LuaJIT failed its observable 3.4.2 compatibility probe: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	if !strings.Contains(stdout.String(), "luajit-automation-profile-ok") {
		return fmt.Errorf("LuaJIT probe did not confirm the required Automation profile: %q", stdout.String())
	}
	return nil
}
