package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

const oldID = "11111111111111111111111111111111"

// pretend is a /proc with the helper (pid 7), init (1), and the app: 20 and 21, which has ended.
func pretend(t *testing.T) (processes, func(pid int) string) {
	proc := t.TempDir()
	add := func(name, ns, state string) {
		os.MkdirAll(filepath.Join(proc, name, "ns"), 0o755)
		os.Symlink("pid:["+ns+"]", filepath.Join(proc, name, "ns/pid"))
		os.WriteFile(filepath.Join(proc, name, "stat"), []byte("20 (a) name) "+state+" 1 1"), 0o644)
	}
	add("self", "100", "R")
	add("1", "100", "S")
	add("7", "100", "R")
	add("20", "200", "S")
	add("21", "200", "Z")
	os.MkdirAll(filepath.Join(proc, "3"), 0o755) // a kernel thread: no namespace to read
	os.MkdirAll(filepath.Join(proc, "20/root/etc"), 0o755)
	os.WriteFile(filepath.Join(proc, "20/root/etc/machine-id"), []byte(oldID+"\n"), 0o644)

	p := processes{proc: proc, signal: func(pid int, s syscall.Signal) error {
		state := map[syscall.Signal]string{syscall.SIGSTOP: "T", syscall.SIGCONT: "S"}[s]
		if pid != 20 && pid != 21 {
			t.Errorf("signal %v sent to process %d, which is not the app's", s, pid)
		}
		return os.WriteFile(filepath.Join(proc, strconv.Itoa(pid), "stat"), []byte("20 (a) name) "+state+" 1 1"), 0o644)
	}}
	return p, p.state
}

// serve runs the helper on a socket as init does, and returns a gRPC call.
func serve(t *testing.T, h *helper) func(method string, request []byte) (answer []byte, code, message string) {
	socket := filepath.Join(t.TempDir(), "helper.sock")
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := newServer(h)
	go server.Serve(l)
	t.Cleanup(func() { server.Close() })
	protocols := new(http.Protocols)
	protocols.SetUnencryptedHTTP2(true)
	client := http.Client{Transport: &http.Transport{Protocols: protocols, DialContext: func(context.Context, string, string) (net.Conn, error) {
		return net.Dial("unix", socket)
	}}}
	return func(method string, request []byte) ([]byte, string, string) {
		r, err := client.Post("http://helper"+method, "application/grpc", bytes.NewReader(frame(request)))
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		body, _ := io.ReadAll(r.Body)
		if r.StatusCode != 200 || r.Header.Get("Content-Type") != "application/grpc" || r.ProtoMajor != 2 {
			t.Errorf("%s: %s %v", method, r.Status, r.Header)
		}
		if len(body) > 0 {
			if r.ContentLength != -1 {
				t.Errorf("%s: the answer has a Content-Length, %d", method, r.ContentLength)
			}
			body, err = readFrame(bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
		}
		return body, r.Trailer.Get("Grpc-Status"), r.Trailer.Get("Grpc-Message")
	}
}

func parse(t *testing.T, answer []byte) (s status) {
	if len(answer) < 2 || answer[0] != 0x0a {
		t.Fatalf("not a string field: %q", answer)
	}
	_, text, _ := strings.Cut(string(answer), "{")
	if err := json.Unmarshal([]byte("{"+text), &s); err != nil {
		t.Fatal(err)
	}
	return s
}

var started = []byte{0x08, hookAfterStartFromPoint}

func TestCopyIsFrozenWithANewIDUntilResume(t *testing.T) {
	p, state := pretend(t)
	call := serve(t, &helper{procs: p, limit: time.Hour})

	if answer, code, _ := call("/virtax.init.Guest/Configure", []byte{0x0a, 2, '{', '}'}); code != "0" || !bytes.Equal(answer, []byte{8, 1}) {
		t.Errorf("Configure: %v %s", answer, code)
	}
	// Before a copy starts, nothing can freeze the machine.
	for _, m := range []string{"Status", "Hold", "Resume"} {
		if a, _, _ := call("/rewind.Helper/"+m, nil); parse(t, a) != (status{}) || state(20) != "S" {
			t.Errorf("%s in the original: %s, app %s", m, a, state(20))
		}
	}
	for _, other := range [][]byte{nil, {8, 2}} { // before-capture and after-wake
		call("/virtax.init.Guest/Hook", other)
		if state(20) != "S" {
			t.Errorf("hook %v froze the app", other)
		}
	}

	if answer, code, _ := call("/virtax.init.Guest/Hook", started); code != "0" || !bytes.Equal(answer, []byte{8, 1}) {
		t.Errorf("Hook: %v %s", answer, code)
	}
	a, _, _ := call("/rewind.Helper/Status", nil)
	s := parse(t, a)
	file, _ := os.ReadFile(filepath.Join(p.proc, "20/root/etc/machine-id"))
	if !s.Copy || !s.Frozen || s.Problem != "" || state(20) != "T" || state(21) != "Z" {
		t.Errorf("after the start: %+v, app %s", s, state(20))
	}
	if !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(s.MachineID) || string(file) != s.MachineID+"\n" || s.MachineID == oldID {
		t.Errorf("machine id %q, in the file %q", s.MachineID, file)
	}
	if a, _, _ := call("/rewind.Helper/Resume", nil); parse(t, a).Frozen || state(20) != "S" {
		t.Errorf("after Resume: %s, app %s", a, state(20))
	}
}

func TestTimeLimitAndHold(t *testing.T) {
	p, state := pretend(t)
	h := &helper{procs: p, limit: 50 * time.Millisecond}
	h.started()
	time.Sleep(200 * time.Millisecond)
	if s := h.status(); s.Frozen || state(20) != "S" {
		t.Errorf("nobody claimed the copy, but it is still frozen: %+v", s)
	}
	if s := h.hold(); !s.Frozen || state(20) != "T" { // late, but it still holds
		t.Errorf("after a late Hold: %+v", s)
	}
	h.started()
	h.hold()
	time.Sleep(200 * time.Millisecond)
	if s := h.status(); !s.Frozen || state(20) != "T" {
		t.Errorf("Hold did not last: %+v", s)
	}
}

func TestProblemsAreReported(t *testing.T) {
	p, _ := pretend(t)
	p.signal = func(int, syscall.Signal) error { return nil } // as for process 1 from inside its namespace
	os.RemoveAll(filepath.Join(p.proc, "20/root/etc"))
	h := &helper{procs: p, limit: time.Hour}
	h.started()
	if s := h.status(); s.Frozen || s.MachineID != "" || !strings.Contains(s.Problem, "did not stop") || !strings.Contains(s.Problem, "machine id") {
		t.Errorf("%+v", s)
	}
	empty := processes{proc: t.TempDir()}
	if err := empty.freeze(); err != errNoApp {
		t.Error(err)
	}
}

func TestBadCalls(t *testing.T) {
	p, _ := pretend(t)
	call := serve(t, &helper{procs: p, limit: time.Hour})
	if _, code, message := call("/rewind.Helper/Nope", nil); code != "12" || !strings.Contains(message, "Nope") {
		t.Errorf("unknown method: %s %s", code, message)
	}
	if _, code, _ := call("/virtax.init.Guest/Hook", []byte{0xff}); code != "13" {
		t.Errorf("nonsense: %s", code)
	}
	if _, err := readFrame(bytes.NewReader([]byte{0, 0xff, 0xff, 0xff, 0xff})); err == nil {
		t.Error("a huge length was accepted")
	}
}

// The real thing: a program that is process 1 of its own pid namespace, frozen from outside.
func TestFreezesProcess1OfAnotherNamespace(t *testing.T) {
	app := exec.Command("unshare", "--user", "--map-root-user", "--pid", "--fork", "--kill-child", "sleep", "60")
	if err := app.Start(); err != nil {
		t.Skip(err)
	}
	defer func() { app.Process.Kill(); app.Wait() }()
	real := processes{proc: "/proc", signal: syscall.Kill}
	children := filepath.Join("/proc", strconv.Itoa(app.Process.Pid), "task", strconv.Itoa(app.Process.Pid), "children")
	pid := 0
	for range 100 {
		text, _ := os.ReadFile(children)
		pid, _ = strconv.Atoi(strings.TrimSpace(string(text)))
		// Without root it may be there for a moment and then fail, before it is sleep.
		if name, _ := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "comm")); string(name) == "sleep\n" {
			break
		}
		pid = 0
		time.Sleep(10 * time.Millisecond)
	}
	own, _ := os.Readlink("/proc/self/ns/pid")
	theirs, err := os.Readlink(filepath.Join("/proc", strconv.Itoa(pid), "ns/pid"))
	if pid == 0 || err != nil || own == theirs {
		t.Skip("this computer does not let the test make a pid namespace")
	}
	// Only this one: other programs on this computer may have namespaces of their own.
	real.signal = func(p int, s syscall.Signal) error {
		if p != pid {
			return nil
		}
		return syscall.Kill(p, s)
	}
	found := false
	for _, p := range real.app() {
		found = found || p == pid
	}
	if !found {
		t.Fatal("the program was not seen as the app")
	}
	real.signal(pid, syscall.SIGSTOP)
	time.Sleep(50 * time.Millisecond)
	if s := real.state(pid); s != "T" {
		t.Errorf("state %s after SIGSTOP", s)
	}
	real.resume()
	time.Sleep(50 * time.Millisecond)
	if s := real.state(pid); s != "S" {
		t.Errorf("state %s after resume", s)
	}
}
