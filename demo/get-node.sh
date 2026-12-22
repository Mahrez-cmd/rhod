#!/usr/bin/env bash
# Fetch Node from nodejs.org, check it, and pack it with the system libraries it
# needs (busybox has too few) into demo/.cache/node.tar. Skipped if already there.
set -euo pipefail
VERSION=v22.22.1
SHASUMS_URL=https://nodejs.org/dist/$VERSION
NAME=node-$VERSION-linux-x64
CACHE="$(cd "$(dirname "$0")" && pwd)/.cache"
[ -f "$CACHE/node.tar" ] && exit 0
mkdir -p "$CACHE"; cd "$CACHE"
# IPv4 only (-4): IPv6 is broken on this laptop. -C - carries on a broken download.
curl -4 -fsS --retry 3 --max-time 60 -o SHASUMS256.txt "$SHASUMS_URL/SHASUMS256.txt"
curl -4 -fsS --retry 3 --max-time 300 -C - -o "$NAME.tar.xz" "$SHASUMS_URL/$NAME.tar.xz"
grep " $NAME.tar.xz\$" SHASUMS256.txt | sha256sum -c - || { rm -f "$NAME.tar.xz"; exit 1; }

rm -rf root; mkdir -p root/opt/node root/usr/local/bin
tar -xJf "$NAME.tar.xz" -C root/opt/node --strip-components=2 "$NAME/bin/node"
ldd root/opt/node/node | grep -oE '/[^ ]+' | sort -u | xargs -I{} cp -L {} root/opt/node/
cat > root/usr/local/bin/node <<'W'
#!/bin/sh
exec /opt/node/ld-linux-x86-64.so.2 --library-path /opt/node /opt/node/node "$@"
W
chmod 755 root/usr/local/bin/node
tar -cf node.tar.tmp --owner=0 --group=0 -C root opt usr
mv node.tar.tmp node.tar; rm -rf root
