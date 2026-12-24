FROM golang:1.27 AS build
WORKDIR /src
COPY go.mod *.go ./
RUN CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w' -o /rhod-helper .

# Only the program: it is static, and runs on the files of the machine it is put in.
FROM scratch
COPY --from=build /rhod-helper /rhod-helper
ENTRYPOINT ["/rhod-helper"]
