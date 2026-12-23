package main

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// processes finds, stops and continues the app's processes. They are the ones in another pid
// namespace than the helper's own. The app is process 1 of its namespace, and Linux ignores a SIGSTOP
// sent to such a process from inside its namespace, but not one from outside.
type processes struct {
	proc   string // /proc, or a pretend one in tests
	signal func(pid int, signal syscall.Signal) error
}

var errNoApp = errors.New("the app's processes cannot be seen from here, so they cannot be frozen")

func (p processes) app() []int {
	own, err := os.Readlink(filepath.Join(p.proc, "self/ns/pid"))
	if err != nil {
		return nil
	}
	entries, _ := os.ReadDir(p.proc)
	var pids []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		// No link: a kernel thread, or a process that has just ended.
		if ns, err := os.Readlink(filepath.Join(p.proc, e.Name(), "ns/pid")); err == nil && ns != own {
			pids = append(pids, pid)
		}
	}
	return pids
}

// root is the app's view of the file system, or the helper's own when the app cannot be seen.
func (p processes) root() string {
	if pids := p.app(); len(pids) > 0 {
		return filepath.Join(p.proc, strconv.Itoa(pids[0]), "root")
	}
	return "/"
}

// state is the letter of /proc/PID/stat: T is stopped, Z has ended. Empty when it is gone.
func (p processes) state(pid int) string {
	stat, _ := os.ReadFile(filepath.Join(p.proc, strconv.Itoa(pid), "stat"))
	// The name before it is in brackets and may hold anything, brackets and spaces included.
	_, after, _ := cutLast(string(stat), ") ")
	letter, _, _ := strings.Cut(after, " ")
	return letter
}

func cutLast(s, sep string) (before, after string, found bool) {
	if i := strings.LastIndex(s, sep); i >= 0 {
		return s[:i], s[i+len(sep):], true
	}
	return s, "", false
}

// freeze stops every process of the app and checks that they have stopped. It looks again until it
// finds none running, as a process can start another just before it is stopped.
func (p processes) freeze() error {
	if len(p.app()) == 0 {
		return errNoApp
	}
	for range 200 {
		running := 0
		for _, pid := range p.app() {
			if s := p.state(pid); s == "T" || s == "Z" || s == "X" || s == "" {
				continue
			}
			running++
			p.signal(pid, syscall.SIGSTOP)
		}
		if running == 0 {
			return nil
		}
		time.Sleep(time.Millisecond)
	}
	p.resume() // half frozen is worse than running
	return errors.New("the app did not stop when told to")
}

func (p processes) resume() {
	for _, pid := range p.app() {
		p.signal(pid, syscall.SIGCONT)
	}
}
