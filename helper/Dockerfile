FROM golang:1.27 AS build
WORKDIR /src
COPY go.mod *.go ./
RUN CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w' -o /rewind-helper .

# Only the program: it is static, and runs on the files of the machine it is put in.
FROM scratch
COPY --from=build /rewind-helper /rewind-helper
ENTRYPOINT ["/rewind-helper"]
