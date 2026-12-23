// The helper runs inside a recorded machine, as a Virtax guest service. When a copy of the machine
// starts from a save, Virtax tells it so, and it freezes the app and gives the copy a machine id of
// its own before the app gets far. The app then waits until rewind says to go on or to stay frozen.
package main

import (
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// How long a copy that nobody claims stays frozen. Such a copy was not made by rewind.
const holdLimit = 10 * time.Second

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: rewind-helper SOCKET   (Virtax's init gives the socket)")
		os.Exit(2)
	}
	socket := os.Args[len(os.Args)-1]
	h := &helper{procs: processes{proc: "/proc", signal: syscall.Kill}, limit: holdLimit}

	os.Remove(socket) // left by an earlier run
	listener, err := net.Listen("unix", socket)
	if err != nil {
		log.Fatal(err)
	}
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-stop
		h.resume() // never leave the app frozen with nobody to wake it
		os.Exit(0)
	}()
	log.Fatal(newServer(h).Serve(listener))
}

func newServer(h *helper) *http.Server {
	protocols := new(http.Protocols)
	protocols.SetUnencryptedHTTP2(true) // gRPC on a local socket has no TLS
	return &http.Server{Handler: grpcHandler(h.methods()), Protocols: protocols}
}
