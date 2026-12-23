package main

import (
	"encoding/binary"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
)

// The small part of gRPC that a guest service needs: calls of one message each way, over HTTP/2.
// A message goes in a frame: a byte that says whether it is compressed, its length in 4 bytes, and
// the message. The outcome follows in the trailers.

type method func(request []byte) (answer []byte, err error)

const (
	grpcOK              = 0
	grpcInvalidArgument = 3
	grpcUnimplemented   = 12
	grpcInternal        = 13
	maxMessage          = 1 << 20
)

func grpcHandler(methods map[string]method) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
		finish := func(code int, message string) {
			w.Header().Set("Grpc-Status", strconv.Itoa(code))
			w.Header().Set("Grpc-Message", url.PathEscape(message))
		}
		do, known := methods[r.URL.Path]
		if !known {
			finish(grpcUnimplemented, "no such method: "+r.URL.Path)
			return
		}
		request, err := readFrame(r.Body)
		if err != nil {
			finish(grpcInvalidArgument, err.Error())
			return
		}
		answer, err := do(request)
		if err != nil {
			log.Printf("%s: %v", r.URL.Path, err)
			finish(grpcInternal, err.Error())
			return
		}
		// Sent off at once, or Go adds a Content-Length to a short answer, which Virtax does not get past:
		// vx then reports "error reading a body from connection".
		w.(http.Flusher).Flush()
		w.Write(frame(answer))
		finish(grpcOK, "")
	})
}

func readFrame(r io.Reader) ([]byte, error) {
	var head [5]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return nil, errors.New("the request has no message")
	}
	if head[0] != 0 {
		return nil, errors.New("compressed messages are not supported")
	}
	length := binary.BigEndian.Uint32(head[1:])
	if length > maxMessage {
		return nil, errors.New("the message is too long")
	}
	message := make([]byte, length)
	if _, err := io.ReadFull(r, message); err != nil {
		return nil, errors.New("the message is cut off")
	}
	return message, nil
}

func frame(message []byte) []byte {
	return append(binary.BigEndian.AppendUint32([]byte{0}, uint32(len(message))), message...)
}

// The messages have one field each, number 1, so their encoding is written out here.

func boolField(v bool) []byte {
	if !v {
		return nil // the default is left out
	}
	return []byte{1<<3 | 0, 1}
}

func stringField(s string) []byte {
	return append(binary.AppendUvarint([]byte{1<<3 | 2}, uint64(len(s))), s...)
}

// enumField reads field 1 as a number; it is 0 when left out.
func enumField(message []byte) (uint64, error) {
	if len(message) == 0 {
		return 0, nil
	}
	v, n := binary.Uvarint(message[1:])
	if message[0] != 1<<3|0 || n <= 0 {
		return 0, errors.New("not a message with one number")
	}
	return v, nil
}
