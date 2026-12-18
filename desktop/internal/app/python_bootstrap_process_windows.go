//go:build windows

package app

import (
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func configureBootstrapProcess(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x08000000, HideWindow: true}
}

// bootstrapJob holds every uv this app starts. Windows does not end a child
// when its parent exits, so a uv left waiting on a dead route would outlive
// the app and keep the launcher's files locked: the next start could then
// neither replace tools\uv.exe nor clear launcher.staging. The job is set to
// kill whatever it holds once its last handle closes, and the only handle is
// this process's, which Windows closes however the app ends, a crash included.
var bootstrapJob = sync.OnceValue(func() windows.Handle {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		log.Printf("python bootstrap: no job object: %v", err)
		return 0
	}
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		log.Printf("python bootstrap: job object limits: %v", err)
		_ = windows.CloseHandle(job)
		return 0
	}
	return job
})

// attachBootstrapProcess puts a started uv in bootstrapJob. What uv starts
// after this joins the job with it. Best-effort: without the job the install
// still runs, as it did before there was one.
func attachBootstrapProcess(process *os.Process) {
	job := bootstrapJob()
	if job == 0 || process == nil {
		return
	}
	handle, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(process.Pid))
	if err != nil {
		log.Printf("python bootstrap: open uv for its job: %v", err)
		return
	}
	defer windows.CloseHandle(handle)
	if err := windows.AssignProcessToJobObject(job, handle); err != nil {
		log.Printf("python bootstrap: put uv in its job: %v", err)
	}
}

// stopStaleBootstrapProcesses ends what still runs from directories this
// install is about to clear: a uv, or a staging interpreter, that a version of
// the app before bootstrapJob left behind. Only those directories: the live
// launcher's interpreter, which runs the sidecar, is never in them.
func stopStaleBootstrapProcesses(directories ...string) {
	var prefixes []string
	for _, directory := range directories {
		if absolute, err := filepath.Abs(directory); err == nil {
			prefixes = append(prefixes, strings.ToLower(filepath.Clean(absolute))+`\`)
		}
	}
	if len(prefixes) == 0 {
		return
	}
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return
	}
	defer windows.CloseHandle(snapshot)
	self := uint32(os.Getpid())
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if entry.ProcessID == self || entry.ProcessID == 0 {
			continue
		}
		stopProcessUnder(entry.ProcessID, prefixes)
	}
}

func stopProcessUnder(pid uint32, prefixes []string) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return
	}
	defer windows.CloseHandle(handle)
	buffer := make([]uint16, windows.MAX_LONG_PATH)
	size := uint32(len(buffer))
	if windows.QueryFullProcessImageName(handle, 0, &buffer[0], &size) != nil {
		return
	}
	image := strings.ToLower(filepath.Clean(windows.UTF16ToString(buffer[:size])))
	for _, prefix := range prefixes {
		if strings.HasPrefix(image, prefix) {
			log.Printf("python bootstrap: ending leftover %s (pid %d)", image, pid)
			if windows.TerminateProcess(handle, 1) == nil {
				// The files stay locked until the process is really gone.
				_, _ = windows.WaitForSingleObject(handle, 5000)
			}
			return
		}
	}
}
