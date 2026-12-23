#!/usr/bin/env bash
# Pack Node with the system libraries it needs (busybox has too few) into
# .cache/node.tgz, for the tinybank machine. Skipped if already there.
set -euo pipefail
. "$(dirname "$0")/node-dist.sh"
[ -s "$CACHE/node.tgz" ] && exit 0
fetch_node
cd "$CACHE"
rm -rf root; mkdir -p root/opt/node root/usr/local/bin
tar -xJf "$NODE_NAME.tar.xz" -C root/opt/node --strip-components=2 "$NODE_NAME/bin/node"
ldd root/opt/node/node | grep -oE '/[^ ]+' | sort -u | xargs -I{} cp -L {} root/opt/node/
cat > root/usr/local/bin/node <<'W'
#!/bin/sh
exec /opt/node/ld-linux-x86-64.so.2 --library-path /opt/node /opt/node/node "$@"
W
chmod 755 root/usr/local/bin/node
tar -czf node.tgz.tmp --owner=0 --group=0 -C root opt usr
sync node.tgz.tmp; mv node.tgz.tmp node.tgz; rm -rf root
