package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Virtax's virtax.init.Hook.
const hookAfterStartFromPoint = 1

// What the helper answers to rewind, as JSON.
type status struct {
	Copy      bool   `json:"copy"`      // this machine was started from a save
	Frozen    bool   `json:"frozen"`    // the app is stopped
	MachineID string `json:"machineId"` // the new one; empty when it could not be changed
	TookMs    int64  `json:"tookMs"`    // from being told to frozen with a new id
	Problem   string `json:"problem,omitempty"`
}

type helper struct {
	procs processes
	limit time.Duration

	mu    sync.Mutex
	now   status
	timer *time.Timer
}

func (h *helper) methods() map[string]method {
	return map[string]method{
		"/virtax.init.Guest/Configure": func([]byte) ([]byte, error) { return boolField(true), nil }, // there is nothing to configure
		"/virtax.init.Guest/Hook": func(request []byte) ([]byte, error) {
			moment, err := enumField(request)
			if err != nil {
				return nil, err
			}
			if moment == hookAfterStartFromPoint {
				h.started()
			}
			return boolField(true), nil
		},
		"/rewind.Helper/Status": h.answer(h.status),
		"/rewind.Helper/Hold":   h.answer(h.hold),
		"/rewind.Helper/Resume": h.answer(h.resume),
	}
}

func (h *helper) answer(do func() status) method {
	return func([]byte) ([]byte, error) {
		text, err := json.Marshal(do())
		return stringField(string(text)), err
	}
}

// started is called once in every copy, as soon as it runs.
func (h *helper) started() {
	h.mu.Lock()
	defer h.mu.Unlock()
	began := time.Now()
	h.stopTimer() // a copy of a copy starts with the timer of the first
	h.now = status{Copy: true}

	frozen := h.procs.freeze()
	h.now.Frozen = frozen == nil
	id, renamed := newMachineID(h.procs.root())
	h.now.MachineID = id
	if err := errors.Join(frozen, renamed); err != nil {
		h.now.Problem = err.Error()
		log.Print(err)
	}
	h.now.TookMs = time.Since(began).Milliseconds()
	h.timer = time.AfterFunc(h.limit, func() {
		log.Printf("nobody asked for this copy in %s; letting the app run", h.limit)
		h.resume()
	})
}

func (h *helper) status() status {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.now
}

// hold keeps the app frozen until resume, however long that takes. Only in a copy: the original
// is never frozen.
func (h *helper) hold() status {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.now.Copy {
		return h.now
	}
	h.stopTimer()
	err := h.procs.freeze() // again, in case the time limit came first
	h.now.Frozen = err == nil
	if err != nil {
		h.now.Problem = err.Error()
	}
	return h.now
}

func (h *helper) resume() status {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.stopTimer()
	if h.now.Copy {
		h.procs.resume()
		h.now.Frozen = false
	}
	return h.now
}

func (h *helper) stopTimer() {
	if h.timer != nil {
		h.timer.Stop()
	}
}

// newMachineID replaces etc/machine-id under root. It is written whole and then moved into place.
func newMachineID(root string) (string, error) {
	random := make([]byte, 16)
	rand.Read(random)
	id := hex.EncodeToString(random)
	file := filepath.Join(root, "etc/machine-id")
	if err := os.WriteFile(file+".new", []byte(id+"\n"), 0o644); err != nil {
		return "", fmt.Errorf("could not change the machine id: %w", err)
	}
	if err := os.Rename(file+".new", file); err != nil {
		return "", fmt.Errorf("could not change the machine id: %w", err)
	}
	return id, nil
}
